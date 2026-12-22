import {
  Injectable, BadRequestException, ForbiddenException, NotFoundException, Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, IsNull, In, Between } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Subscription, BillingCycle, SubscriptionStatus } from './entities/subscription.entity';
import { Payment, PaymentStatus } from '../payment/entities/payment.entity';
import { Errand } from '../errands/entities/errand.entity';
import { SwitchPlanDto } from './dto/switch-plan.dto';
import { PLAN_MAP } from '../common/constants/plans.constant';
import { UsersService } from '../users/users.service';
import { NOTIFY } from '../notifications/events/notification.events';
import { NotificationType } from '../notifications/entities/notification.entity';
import { StripeService } from '../stripe/stripe.service';
import Stripe = require('stripe');

@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(
    @InjectRepository(Subscription)
    private readonly subRepo: Repository<Subscription>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(Errand)
    private readonly errandRepo: Repository<Errand>,
    private readonly usersService: UsersService,
    private readonly events: EventEmitter2,
    private readonly stripeService: StripeService,
  ) {}

  // ── Create ──────────────────────────────────────────────────────

  async create(
    userId: string,
    planId: string,
    billingCycle: 'monthly' | 'yearly',
    amountCents: number,
    stripe?: { subscriptionId: string; periodStart: Date; periodEnd: Date },
  ): Promise<Subscription> {
    // Expire any existing live subscription
    await this.subRepo.update(
      { userId, status: In([SubscriptionStatus.ACTIVE, SubscriptionStatus.PAUSED, SubscriptionStatus.PAST_DUE]) },
      { status: SubscriptionStatus.EXPIRED },
    );

    const now   = new Date();
    const cycle = billingCycle === 'yearly' ? BillingCycle.YEARLY : BillingCycle.MONTHLY;

    const sub = this.subRepo.create({
      userId,
      planId,
      billingCycle: cycle,
      status:               SubscriptionStatus.ACTIVE,
      currentPeriodStart:   stripe?.periodStart ?? now,
      currentPeriodEnd:     stripe?.periodEnd ?? this.addPeriod(now, cycle),
      amountCents,
      autoRenew:            true,
      cancelAtPeriodEnd:    false,
      stripeSubscriptionId: stripe?.subscriptionId ?? null,
    });

    const saved = await this.subRepo.save(sub);
    const owner = await this.usersService.findById(userId).catch(() => null);
    this.logger.log(`[${owner?.email ?? userId}] subscription created: ${planId}/${billingCycle}${stripe ? ` (stripe ${stripe.subscriptionId})` : ''}`);
    return saved;
  }

  // ── Find active ─────────────────────────────────────────────────

  async findActive(userId: string): Promise<Subscription | null> {
    // Paused and past-due (card failed, Stripe retrying) are still live subscriptions.
    const sub = await this.subRepo.findOne({
      where: [
        { userId, status: SubscriptionStatus.ACTIVE },
        { userId, status: SubscriptionStatus.PAUSED },
        { userId, status: SubscriptionStatus.PAST_DUE },
      ],
      relations: ['user'],
      order: { createdAt: 'DESC' },
    });
    // Don't wait for the daily job: a pre-Stripe plan whose period is over ends the moment it's looked up.
    if (sub && this.isLapsedLegacy(sub)) {
      await this.endLegacySubscription(sub);
      return null;
    }
    return sub;
  }

  private isLapsedLegacy(sub: Subscription): boolean {
    return !sub.stripeSubscriptionId
      && sub.status === SubscriptionStatus.ACTIVE
      && sub.currentPeriodEnd.getTime() <= Date.now();
  }

  /** Pre-Stripe subscriptions have no card on file, so at period end they end instead of renewing for free. */
  private async endLegacySubscription(sub: Subscription): Promise<void> {
    const result = await this.subRepo.update(
      { id: sub.id, status: SubscriptionStatus.ACTIVE },
      { status: SubscriptionStatus.CANCELLED },
    );
    if (!result.affected) return; // already ended by a concurrent request or job
    await this.usersService.updatePlan(sub.userId, null);
    const user = sub.user ?? await this.usersService.findById(sub.userId);
    this.events.emit(NOTIFY.SUBSCRIPTION_CANCELLED, {
      userId:         sub.userId,
      recipientEmail: user.email,
      type:           NotificationType.SUBSCRIPTION_CANCELLED,
      title:          'Your plan has ended',
      body:           `Your ${PLAN_MAP.get(sub.planId)?.name ?? sub.planId} plan ended on ${this.fmtDate(sub.currentPeriodEnd)}. Choose a plan in your dashboard to keep booking errands.`,
      metadata:       { planId: sub.planId, actionUrl: this.dashboardUrl('/subscription'), actionLabel: 'Choose a plan' },
    });
    this.logger.log(`Ended pre-Stripe subscription ${sub.id} for ${user.email} (period ended ${sub.currentPeriodEnd.toISOString()})`);
  }

  private fmtDate(d: Date): string {
    return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Indiana/Indianapolis' });
  }

  private dashboardUrl(path = ''): string {
    return `${process.env.FRONTEND_URL ?? 'https://emaxerrands.com'}/dashboard${path}`;
  }

  findByStripeId(stripeSubscriptionId: string): Promise<Subscription | null> {
    return this.subRepo.findOne({ where: { stripeSubscriptionId }, relations: ['user'] });
  }

  // ── Stripe sync (webhooks) ──────────────────────────────────────

  /** Mirrors Stripe's view of a subscription (status, period, plan, cancel flag) onto our row. */
  async syncFromStripe(stripeSub: Stripe.Subscription): Promise<void> {
    const sub = await this.findByStripeId(stripeSub.id);
    if (!sub) return;

    if (stripeSub.status === 'canceled' || stripeSub.status === 'incomplete_expired') {
      if (sub.status === SubscriptionStatus.CANCELLED || sub.status === SubscriptionStatus.EXPIRED) return;
      await this.subRepo.update(sub.id, { status: SubscriptionStatus.CANCELLED });
      await this.usersService.updatePlan(sub.userId, null);
      this.events.emit(NOTIFY.SUBSCRIPTION_CANCELLED, {
        userId:         sub.userId,
        recipientEmail: sub.user.email,
        type:           NotificationType.SUBSCRIPTION_CANCELLED,
        title:          'Subscription ended',
        body:           `Your ${PLAN_MAP.get(sub.planId)?.name ?? sub.planId} plan has ended.`,
        metadata:       { planId: sub.planId },
      });
      return;
    }

    const { start, end } = StripeService.period(stripeSub);
    const { planId, cycle, amountCents } = StripeService.planFromSubscription(stripeSub);
    let status = SubscriptionStatus.ACTIVE;
    if (stripeSub.pause_collection) status = SubscriptionStatus.PAUSED;
    else if (stripeSub.status === 'past_due' || stripeSub.status === 'unpaid') status = SubscriptionStatus.PAST_DUE;

    const newPeriod = end.getTime() !== sub.currentPeriodEnd.getTime();
    await this.subRepo.update(sub.id, {
      status,
      currentPeriodStart: start,
      currentPeriodEnd:   end,
      cancelAtPeriodEnd:  stripeSub.cancel_at_period_end,
      autoRenew:          !stripeSub.cancel_at_period_end,
      ...(planId ? { planId, billingCycle: cycle === 'yearly' ? BillingCycle.YEARLY : BillingCycle.MONTHLY, amountCents } : {}),
      ...(status !== SubscriptionStatus.PAUSED ? { pausedAt: null, resumeAt: null } : {}),
      ...(newPeriod ? { renewalReminderSentAt: null } : {}),
    });
    if (planId && planId !== sub.planId) await this.usersService.updatePlan(sub.userId, planId);
  }

  /** Records a paid Stripe invoice once (keyed by invoice id) — renewals and plan changes. */
  async recordInvoicePayment(sub: Subscription, invoice: Stripe.Invoice, reason: 'renewal' | 'switch'): Promise<boolean> {
    if (await this.paymentRepo.findOneBy({ chargeId: invoice.id })) return false;
    const user = sub.user ?? await this.usersService.findById(sub.userId);
    await this.paymentRepo.save(this.paymentRepo.create({
      userId:        sub.userId,
      userName:      user.name,
      planId:        sub.planId,
      paymentMethod: 'stripe',
      amountCents:   invoice.amount_paid,
      chargeId:      invoice.id,
      status:        PaymentStatus.SUCCEEDED,
    }));
    if (reason === 'renewal') {
      const fresh = await this.subRepo.findOneByOrFail({ id: sub.id });
      this.events.emit(NOTIFY.SUBSCRIPTION_RENEWED, {
        userId:         sub.userId,
        recipientEmail: user.email,
        type:           NotificationType.SUBSCRIPTION_RENEWED,
        title:          `Subscription renewed — ${PLAN_MAP.get(fresh.planId)?.name ?? fresh.planId}`,
        body:           `Your ${fresh.billingCycle} plan has been renewed for $${(invoice.amount_paid / 100).toFixed(2)}. Next billing date: ${fresh.currentPeriodEnd.toDateString()}.`,
        metadata:       { planId: fresh.planId, newEnd: fresh.currentPeriodEnd, invoiceId: invoice.id },
      });
    }
    return true;
  }

  async findActiveOrThrow(userId: string): Promise<Subscription> {
    // Only an ACTIVE subscription can be paused/cancelled/etc. — paused cannot be paused again.
    const sub = await this.subRepo.findOne({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      order: { createdAt: 'DESC' },
    });
    if (!sub) throw new NotFoundException('No active subscription found.');
    return sub;
  }

  // ── Preview switch (returns proration without committing) ───────

  private validateSwitch(current: Subscription, dto: SwitchPlanDto) {
    const newPlan  = PLAN_MAP.get(dto.planId);
    const currPlan = PLAN_MAP.get(current.planId);
    if (!newPlan || !currPlan) throw new BadRequestException('Invalid plan.');

    const newCycle = dto.billingCycle === 'yearly' ? BillingCycle.YEARLY : BillingCycle.MONTHLY;
    const rankDown  = newPlan.rank < currPlan.rank;
    const cycleDown =
      newPlan.rank === currPlan.rank &&
      current.billingCycle === BillingCycle.YEARLY &&
      newCycle === BillingCycle.MONTHLY;

    if (rankDown || cycleDown) {
      throw new ForbiddenException(
        JSON.stringify({
          code:    'DOWNGRADE_NOT_ALLOWED',
          message: 'Switching to a lower plan is not allowed. Please contact support if you need a refund.',
        }),
      );
    }
    if (current.planId === dto.planId && current.billingCycle === newCycle) {
      throw new BadRequestException('You are already on this plan.');
    }
    return { newPlan, currPlan, newCycle };
  }

  private async stripeSwitchParams(current: Subscription, dto: SwitchPlanDto) {
    const stripe = this.stripeService.stripe;
    const stripeSub = await stripe.subscriptions.retrieve(current.stripeSubscriptionId!);
    const price = await this.stripeService.ensurePrice(dto.planId, dto.billingCycle);
    return { stripe, stripeSub, items: [{ id: stripeSub.items.data[0].id, price: price.id }] };
  }

  async previewSwitch(userId: string, dto: SwitchPlanDto): Promise<{
    prorationCreditCents: number;
    chargedCents: number;
  }> {
    const current = await this.findActiveOrThrow(userId);
    this.validateSwitch(current, dto);
    const newAmountCents = this.stripeService.amountCents(dto.planId, dto.billingCycle);

    // Legacy subscription (no card on file): the new plan is bought in full through Stripe Checkout.
    if (!current.stripeSubscriptionId) return { prorationCreditCents: 0, chargedCents: newAmountCents };

    const prorationCreditCents = await this.calculateProration(current, userId);
    return { prorationCreditCents, chargedCents: Math.max(0, newAmountCents - prorationCreditCents) };
  }

  // ── Switch plan ─────────────────────────────────────────────────

  async switchPlan(userId: string, dto: SwitchPlanDto): Promise<{
    subscription: Subscription;
    prorationCreditCents: number;
    chargedCents: number;
  }> {
    const current = await this.findActiveOrThrow(userId);
    const { newPlan, currPlan } = this.validateSwitch(current, dto);
    if (!current.stripeSubscriptionId) {
      throw new BadRequestException('Please complete checkout to start your new plan.');
    }
    const user = await this.usersService.findById(userId);

    // Our credit rule (unused time, capped by unused errands) goes onto the customer's Stripe balance;
    // the new plan then starts today and Stripe charges its price minus that credit to the saved card.
    const prorationCreditCents = await this.calculateProration(current, userId);
    const { stripe, stripeSub, items } = await this.stripeSwitchParams(current, dto);
    const customer = typeof stripeSub.customer === 'string' ? stripeSub.customer : stripeSub.customer.id;
    if (prorationCreditCents > 0) {
      await stripe.customers.createBalanceTransaction(customer, {
        amount: -prorationCreditCents, currency: 'usd', description: `Unused ${currPlan.name} credit (plan switch)`,
      });
    }

    let updated: Stripe.Subscription;
    try {
      updated = await stripe.subscriptions.update(current.stripeSubscriptionId, {
        items,
        proration_behavior:  'none',
        billing_cycle_anchor: { type: 'now' },
        payment_behavior:    'error_if_incomplete',
        metadata:            { userId, planId: dto.planId, billingCycle: dto.billingCycle },
        expand:              ['latest_invoice'],
      });
    } catch (err) {
      if (prorationCreditCents > 0) {
        await stripe.customers.createBalanceTransaction(customer, {
          amount: prorationCreditCents, currency: 'usd', description: 'Reverse plan-switch credit (charge failed)',
        }).catch(() => undefined);
      }
      throw new BadRequestException((err as Error).message || 'Your card could not be charged for the plan change.');
    }

    await this.syncFromStripe(updated);
    await this.subRepo.update(current.id, { previousPlanId: current.planId });
    const subscription = await this.subRepo.findOneOrFail({ where: { id: current.id }, relations: ['user'] });

    const invoice = typeof updated.latest_invoice === 'object' ? updated.latest_invoice : null;
    const chargedCents = invoice?.amount_paid ?? 0;
    if (invoice && invoice.status === 'paid') await this.recordInvoicePayment(subscription, invoice, 'switch');

    this.events.emit(NOTIFY.PLAN_CHANGED, {
      userId,
      recipientEmail: user.email,
      type:           NotificationType.PLAN_CHANGED,
      title:          `Plan switched to ${newPlan.name} (${dto.billingCycle})`,
      body:           `You switched from ${currPlan.name} to ${newPlan.name}. A prorated credit of $${(prorationCreditCents / 100).toFixed(2)} was applied — you were charged $${(chargedCents / 100).toFixed(2)}.`,
      metadata:       { prevPlanId: current.planId, newPlanId: dto.planId, prorationCreditCents, chargedCents },
    });

    this.logger.log(`[${user.email}] plan switched: ${current.planId} → ${dto.planId}/${dto.billingCycle} (credit=$${(prorationCreditCents/100).toFixed(2)} charged=$${(chargedCents/100).toFixed(2)})`);
    return { subscription, prorationCreditCents, chargedCents };
  }

  /** Keep Stripe's "cancel at period end" flag in step with our cancel / auto-renew settings. */
  private async pushCancelFlag(sub: Subscription): Promise<void> {
    if (!sub.stripeSubscriptionId) return;
    await this.stripeService.stripe.subscriptions.update(sub.stripeSubscriptionId, {
      cancel_at_period_end: sub.cancelAtPeriodEnd || !sub.autoRenew,
    });
  }

  // ── Cancel at period end ────────────────────────────────────────

  async cancel(userId: string): Promise<Subscription> {
    const sub  = await this.findActiveOrThrow(userId);
    const user = await this.usersService.findById(userId);

    await this.pushCancelFlag({ ...sub, cancelAtPeriodEnd: true } as Subscription);
    await this.subRepo.update(sub.id, { cancelAtPeriodEnd: true });
    this.logger.log(`[${user.email}] subscription cancellation scheduled — ${sub.planId} ends ${sub.currentPeriodEnd.toDateString()}`);

    this.events.emit(NOTIFY.SUBSCRIPTION_CANCELLED, {
      userId,
      recipientEmail: user.email,
      type:           NotificationType.SUBSCRIPTION_CANCELLED,
      title:          'Subscription cancelled',
      body:           `Your ${PLAN_MAP.get(sub.planId)?.name ?? sub.planId} plan will remain active until ${sub.currentPeriodEnd.toDateString()}.`,
      metadata:       { planId: sub.planId, endsAt: sub.currentPeriodEnd },
    });

    return this.subRepo.findOneByOrFail({ id: sub.id });
  }

  // ── Pause / Resume ────────────────────────────────────────────────

  async pause(userId: string): Promise<Subscription> {
    const sub = await this.findActiveOrThrow(userId);
    const pausedAt = new Date();
    const resumeAt = new Date(pausedAt);
    resumeAt.setDate(resumeAt.getDate() + 30);
    if (sub.stripeSubscriptionId) {
      // Stripe skips (voids) any invoice during the pause and resumes billing on its own.
      await this.stripeService.stripe.subscriptions.update(sub.stripeSubscriptionId, {
        pause_collection: { behavior: 'void', resumes_at: Math.floor(resumeAt.getTime() / 1000) },
      });
    }
    await this.subRepo.update(sub.id, {
      status:   SubscriptionStatus.PAUSED,
      pausedAt,
      resumeAt,
    });
    const user = await this.usersService.findById(userId).catch(() => null);
    this.logger.log(`[${user?.email ?? userId}] subscription paused — auto-resumes ${resumeAt.toDateString()}`);
    return this.subRepo.findOneByOrFail({ id: sub.id });
  }

  async resume(userId: string): Promise<Subscription> {
    const sub = await this.subRepo.findOne({
      where: { userId, status: SubscriptionStatus.PAUSED },
      order: { createdAt: 'DESC' },
    });
    if (!sub) throw new NotFoundException('No paused subscription found.');

    let newEnd: Date;
    if (sub.stripeSubscriptionId) {
      // Stripe owns the billing period (paused invoices were voided, not charged).
      await this.stripeService.stripe.subscriptions.update(sub.stripeSubscriptionId, { pause_collection: '' });
      newEnd = sub.currentPeriodEnd;
    } else {
      // Extend the period by the time it spent paused so the customer doesn't lose any days
      const pausedMs = sub.pausedAt ? Date.now() - sub.pausedAt.getTime() : 0;
      newEnd = new Date(sub.currentPeriodEnd.getTime() + pausedMs);
    }

    await this.subRepo.update(sub.id, {
      status:           SubscriptionStatus.ACTIVE,
      pausedAt:         null,
      resumeAt:         null,
      currentPeriodEnd: newEnd,
    });
    const user = await this.usersService.findById(userId).catch(() => null);
    this.logger.log(`[${user?.email ?? userId}] subscription resumed — new period end ${newEnd.toDateString()}`);
    return this.subRepo.findOneByOrFail({ id: sub.id });
  }

  // ── Toggle auto-renew ────────────────────────────────────────────

  async toggleAutoRenew(userId: string, autoRenew: boolean): Promise<Subscription> {
    const sub  = await this.findActiveOrThrow(userId);
    const user = await this.usersService.findById(userId).catch(() => null);
    await this.pushCancelFlag({ ...sub, autoRenew } as Subscription);
    await this.subRepo.update(sub.id, { autoRenew });
    this.logger.log(`[${user?.email ?? userId}] auto-renew set to ${autoRenew} for ${sub.planId}`);
    return this.subRepo.findOneByOrFail({ id: sub.id });
  }

  // ── Auto-renewal (called by scheduler) ─────────────────────────

  private renewalsRunning = false;

  async processRenewals(): Promise<void> {
    // The scheduler, the cPanel cron endpoint and the startup catch-up can overlap — run one at a time.
    if (this.renewalsRunning) return;
    this.renewalsRunning = true;
    try {
      await this.runRenewals();
    } finally {
      this.renewalsRunning = false;
    }
  }

  private async runRenewals(): Promise<void> {
    const now = new Date();

    // Auto-resume any subscriptions whose 30-day pause has elapsed
    const paused = await this.subRepo.find({
      where: { status: SubscriptionStatus.PAUSED, resumeAt: LessThanOrEqual(now) },
      relations: ['user'],
    });
    for (const sub of paused) {
      await this.resume(sub.userId);
      this.logger.log(`Auto-resumed subscription ${sub.id} for ${sub.user?.email}`);
    }

    // End pre-Stripe plans whose period is over. Stripe plans renew themselves (webhooks update them).
    const lapsed = await this.subRepo.find({
      where: { status: SubscriptionStatus.ACTIVE, stripeSubscriptionId: IsNull(), currentPeriodEnd: LessThanOrEqual(now) },
      relations: ['user'],
    });
    for (const sub of lapsed) await this.endLegacySubscription(sub);

    // ── Reminders: once per cycle, only for periods that end in the next 3 days ──
    const in3days = new Date(now);
    in3days.setDate(in3days.getDate() + 3);
    const endingSoon = await this.subRepo.find({
      where: {
        status:                SubscriptionStatus.ACTIVE,
        currentPeriodEnd:      Between(now, in3days),
        renewalReminderSentAt: IsNull(),
      },
      relations: ['user'],
    });

    // Only a Stripe plan with auto-renew on actually renews; everything else is about to expire.
    const willRenew = (s: Subscription) => !!s.stripeSubscriptionId && s.autoRenew && !s.cancelAtPeriodEnd;

    for (const sub of endingSoon.filter((s) => !willRenew(s))) {
      const planName = PLAN_MAP.get(sub.planId)?.name ?? sub.planId;
      this.events.emit(NOTIFY.SUBSCRIPTION_EXPIRING_SOON, {
        userId:         sub.userId,
        recipientEmail: sub.user.email,
        type:           NotificationType.SUBSCRIPTION_EXPIRING_SOON,
        title:          `Your ${planName} plan ends on ${this.fmtDate(sub.currentPeriodEnd)}`,
        body:           `Your ${planName} plan ends on ${this.fmtDate(sub.currentPeriodEnd)}. To keep booking errands without a break, renew your plan from your dashboard — or pause it there if you need time off.`,
        metadata:       { planId: sub.planId, expiresAt: sub.currentPeriodEnd, actionUrl: this.dashboardUrl('/subscription'), actionLabel: 'Renew or manage plan' },
      });
      await this.subRepo.update(sub.id, { renewalReminderSentAt: new Date() });
      this.logger.log(`[${sub.user.email}] expiry reminder sent — ${planName} ends ${sub.currentPeriodEnd.toISOString()}`);
    }

    const renewingSoon = endingSoon.filter(willRenew);
    for (const sub of renewingSoon) {
      const plan         = PLAN_MAP.get(sub.planId);
      const planName     = plan?.name ?? sub.planId;
      const renewalPrice = sub.billingCycle === BillingCycle.YEARLY
        ? `$${plan?.yearlyPrice.toFixed(2) ?? '—'}/year`
        : `$${plan?.price.toFixed(2) ?? '—'}/month`;

      this.events.emit(NOTIFY.SUBSCRIPTION_RENEWAL_REMINDER, {
        userId:         sub.userId,
        recipientEmail: sub.user.email,
        type:           NotificationType.SUBSCRIPTION_RENEWAL_REMINDER,
        title:          `Your ${planName} plan renews in 3 days`,
        body:           `Just a heads-up — your eMax Errands &amp; More ${planName} subscription (${renewalPrice}) will automatically renew on ${sub.currentPeriodEnd.toDateString()}. If you'd like to cancel before the charge, visit your subscription settings.`,
        metadata:       { planId: sub.planId, renewsAt: sub.currentPeriodEnd, amountCents: sub.amountCents },
      });
      await this.subRepo.update(sub.id, { renewalReminderSentAt: new Date() });
      this.logger.log(`[${sub.user.email}] renewal reminder sent — ${planName} renews ${sub.currentPeriodEnd.toDateString()}`);
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────

  private addPeriod(from: Date, cycle: BillingCycle): Date {
    const d = new Date(from);
    if (cycle === BillingCycle.YEARLY) {
      d.setFullYear(d.getFullYear() + 1);
    } else {
      d.setMonth(d.getMonth() + 1);
    }
    return d;
  }

  private async calculateProration(sub: Subscription, userId: string): Promise<number> {
    const now         = new Date();
    const periodStart = sub.currentPeriodStart.getTime();
    const periodEnd   = sub.currentPeriodEnd.getTime();
    const totalMs     = periodEnd - periodStart;
    const remainingMs = Math.max(0, periodEnd - now.getTime());

    if (totalMs <= 0) return 0;

    const plan = PLAN_MAP.get(sub.planId);
    if (!plan) return 0;

    // Base credit on full published plan price (not the discounted amountCents).
    const fullPriceCents = sub.billingCycle === BillingCycle.YEARLY
      ? plan.yearlyPrice * 100
      : plan.price * 100;

    // ── Time fraction ────────────────────────────────────────────
    const timeFraction = remainingMs / totalMs;

    // ── Errand fraction: how many errands are still unused ───────
    // For yearly billing, count only the current calendar month so a user who
    // used their monthly allowance in January doesn't lose all proration credit
    // when upgrading in October. Monthly billing uses the full period start.
    const errandWindowStart = sub.billingCycle === BillingCycle.YEARLY
      ? new Date(now.getFullYear(), now.getMonth(), 1)
      : sub.currentPeriodStart;

    const errandsUsed = await this.errandRepo
      .createQueryBuilder('e')
      .where('e.userId = :userId',         { userId })
      .andWhere('e.status != :cancelled',  { cancelled: 'cancelled' })
      .andWhere('e.createdAt >= :start',   { start: errandWindowStart })
      .andWhere('e.isDeleted = :deleted',  { deleted: false })
      .getCount();

    const planErrands      = plan.errands;
    const errandsRemaining = Math.max(0, planErrands - errandsUsed);

    // Errand fraction: 0 when all used (→ no credit), 1 when none used (→ full time credit)
    const errandFraction = planErrands > 0 ? errandsRemaining / planErrands : timeFraction;

    // Credit = the lesser of the two fractions — a user who burned all errands
    // has consumed the full plan value regardless of how much time remains.
    const creditFraction = Math.min(timeFraction, errandFraction);

    return Math.round(creditFraction * fullPriceCents);
  }
}
