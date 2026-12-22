import {
  Controller, Post, Headers, HttpCode, Logger, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import { SubscriptionService } from '../subscription/subscription.service';
import { ErrandsService } from '../errands/errands.service';

/**
 * Shared hosting puts the app to sleep, so in-process @Cron jobs can't be relied on.
 * A cPanel Cron Job calls this hourly instead; both jobs are safe to run repeatedly.
 */
@Controller('internal/cron')
export class CronController {
  private readonly logger = new Logger(CronController.name);

  constructor(
    private readonly cfg: ConfigService,
    private readonly subscriptions: SubscriptionService,
    private readonly errands: ErrandsService,
  ) {}

  @Post('run')
  @HttpCode(200)
  async run(@Headers('x-cron-secret') provided: string | undefined) {
    const secret = this.cfg.get<string>('CRON_SECRET');
    if (!secret) throw new ServiceUnavailableException('CRON_SECRET is not configured.');
    const a = Buffer.from(provided ?? '');
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException();

    this.logger.log('External cron: running subscription renewals and queued-errand assignment');
    await this.subscriptions.processRenewals();
    await this.errands.processQueuedErrands(); // only assigns during business hours
    return { ok: true, ranAt: new Date().toISOString() };
  }
}
