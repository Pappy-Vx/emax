import { Injectable, BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Stripe = require('stripe');
import { CreateCheckoutDto } from './dto/create-checkout.dto';
import { Payment, PaymentStatus } from './entities/payment.entity';
import { PLAN_MAP } from '../common/constants/plans.constant';
import { UsersService } from '../users/users.service';
import { SubscriptionService } from '../subscription/subscription.service';
import { StripeService, BillingCycle } from '../stripe/stripe.service';
import { NOTIFY } from '../notifications/events/notification.events';
import { NotificationType } from '../notifications/entities/notification.entity';

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);
  // Webhook and success-page confirmation can arrive together; one process handles each session once.
  private readonly fulfilling = new Set<string>();

  constructor(
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    private readonly cfg: ConfigService,
    private readonly usersService: UsersService,
    private readonly subscriptionService: SubscriptionService,
    private readonly stripeService: StripeService,
    private readonly events: EventEmitter2,
  ) {}

  private get frontendUrl(): string {
    return this.cfg.get<string>('FRONTEND_URL') ?? 'https://emaxerrands.com';
  }

  // ── Checkout (Stripe-hosted page — card data never reaches this server) ──

  async createCheckoutSession(userId: string, dto: CreateCheckoutDto): Promise<{ url: string }> {
    const plan = PLAN_MAP.get(dto.planId);
    if (!plan) throw new BadRequestException(`Unknown plan: "${dto.planId}".`);
    const single = dto.planId === 'single_errand';
    const cycle: BillingCycle = dto.billingCycle ?? 'monthly';

    if (!single) {
      const active = await this.subscriptionService.findActive(userId);
      // A pre-Stripe subscription (no card on file) may be replaced by buying a plan here.
      if (active?.stripeSubscriptionId) {
        throw new BadRequestException(
          'You already have an active subscription. To change plans use the subscription upgrade flow.',
        );
      }
    }

    const user = await this.usersService.findById(userId);
    const customer = await this.stripeService.getOrCreateCustomer(user);
    const price = await this.stripeService.ensurePrice(dto.planId, cycle);
    const metadata = { userId, planId: dto.planId, billingCycle: single ? 'one_time' : cycle };
    const cancelQuery = single ? 'errand=single' : `planId=${dto.planId}&billingCycle=${cycle}`;

    const session = await this.stripeService.stripe.checkout.sessions.create({
      mode:                single ? 'payment' : 'subscription',
      customer,
      client_reference_id: userId,
      line_items:          [{ price: price.id, quantity: 1 }],
      metadata,
      ...(single
        ? { payment_intent_data: { metadata } }
        : { subscription_data: { metadata } }),
      success_url: `${this.frontendUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `${this.frontendUrl}/checkout?${cancelQuery}`,
    });
    if (!session.url) throw new BadRequestException('Could not start checkout. Please try again.');
    return { url: session.url };
  }

  /** Called by the success page so the plan is live even if the webhook is slow or not set up. */
  async confirmCheckoutSession(userId: string, sessionId: string) {
    const session = await this.stripeService.stripe.checkout.sessions.retrieve(sessionId);
    if (session.client_reference_id !== userId) throw new ForbiddenException();
    if (session.status !== 'complete' || session.payment_status !== 'paid') {
      throw new BadRequestException('Payment has not completed yet.');
    }
    await this.fulfillCheckoutSession(session);
    const planId = session.metadata?.planId ?? '';
    return {
      planId,
      planName:    PLAN_MAP.get(planId)?.name ?? planId,
      type:        session.mode === 'subscription' ? 'subscription' : 'single_errand',
      amountCents: session.amount_total ?? 0,
    };
  }

  private async fulfillCheckoutSession(session: Stripe.Checkout.Session): Promise<void> {
    if (this.fulfilling.has(session.id)) return;
    this.fulfilling.add(session.id);
    try {
      if (await this.paymentRepo.findOneBy({ chargeId: session.id })) return;

      const userId = session.metadata?.userId ?? session.client_reference_id;
      const planId = session.metadata?.planId;
      const plan   = planId ? PLAN_MAP.get(planId) : undefined;
      if (!userId || !planId || !plan) {
        this.logger.error(`Checkout ${session.id} is missing user/plan metadata — not fulfilled.`);
        return;
      }
      const user = await this.usersService.findById(userId);
      const amountCents = session.amount_total ?? 0;

      await this.paymentRepo.save(this.paymentRepo.create({
        userId,
        userName:      user.name,
        planId,
        paymentMethod: 'stripe',
        amountCents,
        chargeId:      session.id,
        status:        PaymentStatus.SUCCEEDED,
      }));

      if (session.mode === 'subscription' && session.subscription) {
        const stripeSubId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
        const stripeSub = await this.stripeService.stripe.subscriptions.retrieve(stripeSubId);
        const { start, end } = StripeService.period(stripeSub);
        const cycle: BillingCycle = session.metadata?.billingCycle === 'yearly' ? 'yearly' : 'monthly';

        await this.usersService.updatePlan(userId, planId);
        const sub = await this.subscriptionService.create(userId, planId, cycle, amountCents, {
          subscriptionId: stripeSubId, periodStart: start, periodEnd: end,
        });

        this.events.emit(NOTIFY.PLAN_ACTIVATED, {
          userId,
          recipientEmail: user.email,
          type:           NotificationType.PLAN_ACTIVATED,
          title:          `Welcome to your ${plan.name} plan`,
          body:           `Welcome to your ${plan.name} plan. You now have access to ${plan.errands} errands/month.`,
          metadata:       {
            planId,
            planName:    plan.name,
            errands:     plan.errands,
            amountCents,
            billingCycle: cycle,
            periodStart: sub.currentPeriodStart,
            periodEnd:   sub.currentPeriodEnd,
          },
        });
      }

      this.events.emit(NOTIFY.PAYMENT_SUCCEEDED, {
        userId,
        recipientEmail: user.email,
        type:           NotificationType.PAYMENT_SUCCEEDED,
        title:          planId === 'single_errand' ? 'Single errand payment confirmed' : `Payment confirmed — ${plan.name} plan`,
        body:           `$${(amountCents / 100).toFixed(2)} charged. Receipt reference: ${session.id}.`,
        metadata:       { planId, chargeId: session.id, amountCents, paymentMethod: 'stripe' },
      });
      this.logger.log(`[${user.email}] checkout fulfilled — ${planId} $${(amountCents / 100).toFixed(2)} (${session.id})`);
    } finally {
      this.fulfilling.delete(session.id);
    }
  }

  // ── Billing portal (update card, invoices, cancel) ──────────────

  async createPortalSession(userId: string): Promise<{ url: string }> {
    const user = await this.usersService.findById(userId);
    const customer = await this.stripeService.getOrCreateCustomer(user);
    const portal = await this.stripeService.stripe.billingPortal.sessions.create({
      customer,
      return_url: `${this.frontendUrl}/dashboard/subscription`,
    });
    return { url: portal.url };
  }

  // ── Webhooks ────────────────────────────────────────────────────

  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined): Promise<void> {
    const secret = this.cfg.get<string>('STRIPE_WEBHOOK_SECRET');
    if (!secret || !rawBody || !signature) throw new BadRequestException('Invalid webhook request.');

    let event: Stripe.Event;
    try {
      event = this.stripeService.stripe.webhooks.constructEvent(rawBody, signature, secret);
    } catch (err) {
      throw new BadRequestException(`Webhook signature verification failed: ${(err as Error).message}`);
    }

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = event.data.object;
        if (session.payment_status === 'paid') await this.fulfillCheckoutSession(session);
        break;
      }
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await this.subscriptionService.syncFromStripe(event.data.object);
        break;
      case 'invoice.paid': {
        const invoice = event.data.object;
        // The first invoice is recorded by checkout fulfilment; plan switches by switchPlan.
        if (invoice.billing_reason !== 'subscription_cycle' && invoice.billing_reason !== 'subscription_update') break;
        const stripeSubId = StripeService.invoiceSubscriptionId(invoice);
        if (!stripeSubId) break;
        const stripeSub = await this.stripeService.stripe.subscriptions.retrieve(stripeSubId);
        await this.subscriptionService.syncFromStripe(stripeSub);
        const sub = await this.subscriptionService.findByStripeId(stripeSubId);
        if (sub) {
          await this.subscriptionService.recordInvoicePayment(
            sub, invoice, invoice.billing_reason === 'subscription_cycle' ? 'renewal' : 'switch',
          );
        }
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const stripeSubId = StripeService.invoiceSubscriptionId(invoice);
        const sub = stripeSubId ? await this.subscriptionService.findByStripeId(stripeSubId) : null;
        if (!sub) break;
        this.events.emit(NOTIFY.PAYMENT_FAILED, {
          userId:         sub.userId,
          recipientEmail: sub.user.email,
          type:           NotificationType.PAYMENT_FAILED,
          title:          'We couldn’t charge your card',
          body:           `Your ${PLAN_MAP.get(sub.planId)?.name ?? sub.planId} plan payment of $${(invoice.amount_due / 100).toFixed(2)} didn’t go through. Please update your card in your subscription settings — we’ll retry automatically.`,
          metadata:       { planId: sub.planId, invoiceId: invoice.id },
        });
        break;
      }
      default:
        break;
    }
  }

  async getHistory(userId: string) {
    const rows = await this.paymentRepo.find({
      where: { userId, isDeleted: false },
      order: { createdAt: 'DESC' },
    });
    return rows.map((p) => ({
      id:            p.id,
      planId:        p.planId,
      paymentMethod: p.paymentMethod,
      amountCents:   p.amountCents,
      status:        p.status,
      createdAt:     p.createdAt,
    }));
  }
}
