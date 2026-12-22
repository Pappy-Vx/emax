import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SubscriptionService } from './subscription.service';

@Injectable()
export class SubscriptionScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(SubscriptionScheduler.name);

  constructor(private readonly subscriptionService: SubscriptionService) {}

  // On shared hosting the app sleeps when idle and misses its cron times, so catch up on every wake.
  onApplicationBootstrap() {
    setTimeout(() => {
      this.handleAutoRenewals().catch((err) => this.logger.error(`Startup renewal check failed: ${err.message}`));
    }, 15_000);
  }

  /** Runs every day at 6 AM — processes renewals and expiry warnings */
  @Cron(CronExpression.EVERY_DAY_AT_6AM)
  async handleAutoRenewals() {
    this.logger.log('Running subscription renewal check…');
    await this.subscriptionService.processRenewals();
    this.logger.log('Subscription renewal check complete.');
  }
}
