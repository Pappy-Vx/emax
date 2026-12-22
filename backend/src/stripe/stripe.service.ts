import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import Stripe = require('stripe');
import { User } from '../users/entities/user.entity';
import { PLAN_MAP } from '../common/constants/plans.constant';

export type BillingCycle = 'monthly' | 'yearly';

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private client: Stripe.Stripe | null = null;

  constructor(
    private readonly cfg: ConfigService,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
  ) {}

  get stripe(): Stripe.Stripe {
    if (!this.client) {
      const key = this.cfg.get<string>('STRIPE_SECRET_KEY');
      if (!key) throw new ServiceUnavailableException('Payments are not configured.');
      this.client = Stripe(key);
    }
    return this.client;
  }

  /** Price amount in cents for a plan + cycle, from the single source of truth (PLAN_MAP). */
  amountCents(planId: string, cycle: BillingCycle): number {
    const plan = PLAN_MAP.get(planId);
    if (!plan) throw new Error(`Unknown plan "${planId}"`);
    return Math.round((planId !== 'single_errand' && cycle === 'yearly' ? plan.yearlyPrice : plan.price) * 100);
  }

  /**
   * Finds or creates the Stripe Price for a plan. The amount is part of the lookup key,
   * so changing a price in PLAN_MAP automatically creates a new Stripe Price.
   */
  async ensurePrice(planId: string, cycle: BillingCycle): Promise<Stripe.Price> {
    const plan = PLAN_MAP.get(planId);
    if (!plan) throw new Error(`Unknown plan "${planId}"`);
    const oneTime = planId === 'single_errand';
    const cents = this.amountCents(planId, cycle);
    const lookupKey = oneTime ? `emax_${planId}_${cents}` : `emax_${planId}_${cycle}_${cents}`;

    const existing = await this.stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 });
    if (existing.data[0]) return existing.data[0];

    this.logger.log(`Creating Stripe price ${lookupKey}`);
    return this.stripe.prices.create({
      currency:    'usd',
      unit_amount: cents,
      lookup_key:  lookupKey,
      metadata:    { planId, billingCycle: oneTime ? 'one_time' : cycle },
      product_data: { name: oneTime ? 'eMax Single Errand' : `eMax ${plan.name} Plan`, metadata: { planId } },
      ...(oneTime ? {} : { recurring: { interval: cycle === 'yearly' ? 'year' : 'month' } }),
    });
  }

  async getOrCreateCustomer(user: User): Promise<string> {
    if (user.stripeCustomerId) return user.stripeCustomerId;
    const customer = await this.stripe.customers.create({
      email:    user.email,
      name:     user.name,
      phone:    user.phone ?? undefined,
      metadata: { userId: user.id },
    });
    await this.userRepo.update(user.id, { stripeCustomerId: customer.id });
    return customer.id;
  }

  /** In current Stripe API versions the billing period lives on the subscription item. */
  static period(sub: Stripe.Subscription): { start: Date; end: Date } {
    const item = sub.items.data[0];
    return { start: new Date(item.current_period_start * 1000), end: new Date(item.current_period_end * 1000) };
  }

  static planFromSubscription(sub: Stripe.Subscription): { planId: string | null; cycle: BillingCycle; amountCents: number } {
    const price = sub.items.data[0]?.price;
    return {
      planId:      price?.metadata?.planId ?? sub.metadata?.planId ?? null,
      cycle:       price?.recurring?.interval === 'year' ? 'yearly' : 'monthly',
      amountCents: price?.unit_amount ?? 0,
    };
  }

  static invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
    const ref = invoice.parent?.subscription_details?.subscription;
    if (!ref) return null;
    return typeof ref === 'string' ? ref : ref.id;
  }
}
