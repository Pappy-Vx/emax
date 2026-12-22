import { Injectable, Logger, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, MoreThan } from 'typeorm';
import { OnEvent } from '@nestjs/event-emitter';
import {
  Notification,
  NotificationChannel,
  NotificationStatus,
} from './entities/notification.entity';
import { NotificationPayload, NOTIFY } from './events/notification.events';
import { MailService } from '../services/mail/mail.service';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly repo: Repository<Notification>,
    private readonly mailService: MailService,
  ) {}

  // ── Query ──────────────────────────────────────────────────────

  /** Returns a user's notifications from the last `days` days, newest first. */
  async findForUser(userId: string, days = 30): Promise<Notification[]> {
    const since = new Date();
    since.setDate(since.getDate() - days);
    return this.repo.find({
      where:  { userId, isDeleted: false, createdAt: MoreThan(since) },
      order:  { createdAt: 'DESC' },
      select: ['id', 'type', 'channel', 'status', 'title', 'body', 'metadata',
               'sentAt', 'readAt', 'createdAt'],
    });
  }

  async markRead(id: string, userId: string): Promise<Notification> {
    const notif = await this.repo.findOneBy({ id, isDeleted: false });
    if (!notif)              throw new NotFoundException('Notification not found.');
    if (notif.userId !== userId) throw new ForbiddenException();
    if (!notif.readAt) {
      notif.readAt = new Date();
      await this.repo.save(notif);
    }
    return notif;
  }

  // ── Core send ─────────────────────────────────────────────────

  async send(payload: NotificationPayload): Promise<Notification> {
    const channel = payload.channel ?? NotificationChannel.EMAIL;

    // Persist as PENDING first
    const record = await this.repo.save(
      this.repo.create({
        userId:         payload.userId,
        recipientEmail: payload.recipientEmail,
        type:           payload.type,
        channel,
        status:         NotificationStatus.PENDING,
        title:          payload.title,
        body:           payload.body,
        metadata:       payload.metadata ? JSON.stringify(payload.metadata) : null,
        sentAt:         null,
        failureReason:  null,
        readAt:         null,
      }),
    );

    // Attempt delivery
    try {
      if (channel === NotificationChannel.EMAIL) {
        const meta = payload.metadata ?? {};
        const trackUrl = typeof meta.trackUrl === 'string' ? meta.trackUrl : null;
        const ctaUrl = trackUrl ?? (typeof meta.actionUrl === 'string' ? meta.actionUrl : null);
        const ctaLabel = trackUrl ? 'Track your errand' : (typeof meta.actionLabel === 'string' ? meta.actionLabel : 'Open your dashboard');
        const cta = ctaUrl
          ? `<p style="margin:24px 0 0;"><a href="${ctaUrl}" style="display:inline-block;padding:12px 24px;background:#fdbd2a;color:#1c2a43;font-weight:700;text-decoration:none;border-radius:8px;">${ctaLabel}</a></p>`
          : '';
        await this.mailService.send({
          to:      payload.recipientEmail,
          subject: payload.title,
          html:    `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;color:#0d2137;">${payload.body}${cta}</div>`,
        });
      }
      // PUSH: swap this block for FCM / APNS when ready
      // SMS:  swap this block for Twilio / AWS SNS when ready

      record.status = NotificationStatus.SENT;
      record.sentAt = new Date();
      this.logger.log(`[${channel.toUpperCase()}] Sent "${payload.title}" → ${payload.recipientEmail}`);
    } catch (err) {
      record.status        = NotificationStatus.FAILED;
      record.failureReason = (err as Error).message;
      this.logger.warn(`[${channel.toUpperCase()}] Failed "${payload.title}" → ${payload.recipientEmail}: ${(err as Error).message}`);
    }

    return this.repo.save(record);
  }

  // ── Event listeners ───────────────────────────────────────────
  // Each @OnEvent maps to a NOTIFY constant.
  // To upgrade to Kafka/RabbitMQ: swap @OnEvent → @EventPattern
  // and register a @MessagePattern / @EventPattern consumer.

  @OnEvent(NOTIFY.WELCOME)
  handleWelcome(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.LOGIN_SUCCESS)
  handleLoginSuccess(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.OTP_SENT)
  handleOtpSent(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.PAYMENT_SUCCEEDED)
  handlePaymentSucceeded(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.PAYMENT_FAILED)
  handlePaymentFailed(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.PAYMENT_REFUNDED)
  handlePaymentRefunded(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.PLAN_ACTIVATED)
  async handlePlanActivated(p: NotificationPayload): Promise<void> {
    const meta = (p.metadata ?? {}) as Record<string, any>;
    if (!meta['periodEnd']) {
      await this.send(p);
      return;
    }

    const record = await this.repo.save(
      this.repo.create({
        userId:         p.userId,
        recipientEmail: p.recipientEmail,
        type:           p.type,
        channel:        NotificationChannel.EMAIL,
        status:         NotificationStatus.PENDING,
        title:          p.title,
        body:           p.body,
        metadata:       JSON.stringify(meta),
        sentAt:         null,
        failureReason:  null,
        readAt:         null,
      }),
    );

    const fmt = (d: Date) =>
      d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/Indiana/Indianapolis' });
    const billingCycle: 'monthly' | 'yearly' = meta['billingCycle'] === 'yearly' ? 'yearly' : 'monthly';
    const periodStart = new Date(meta['periodStart']);
    const periodEnd   = new Date(meta['periodEnd']);
    // Yearly plans reset the errand allowance each calendar month; monthly plans at period end.
    const resetsOn = billingCycle === 'yearly'
      ? new Date(periodStart.getFullYear(), periodStart.getMonth() + 1, 1)
      : periodEnd;
    const frontend = process.env.FRONTEND_URL ?? 'https://emaxerrands.com';

    try {
      await this.mailService.sendPlanWelcome(p.recipientEmail, {
        planName:      String(meta['planName'] ?? ''),
        errands:       Number(meta['errands'] ?? 0),
        priceFmt:      `$${(Number(meta['amountCents'] ?? 0) / 100).toFixed(2)}`,
        billingCycle,
        activatedOn:   fmt(periodStart),
        resetsOn:      fmt(resetsOn),
        nextBillingOn: fmt(periodEnd),
        dashboardUrl:  `${frontend}/dashboard`,
      });
      record.status = NotificationStatus.SENT;
      record.sentAt = new Date();
    } catch (err) {
      record.status        = NotificationStatus.FAILED;
      record.failureReason = (err as Error).message;
      this.logger.warn(`Plan welcome email failed → ${p.recipientEmail}: ${(err as Error).message}`);
    }
    await this.repo.save(record);
  }

  @OnEvent(NOTIFY.PLAN_CHANGED)
  handlePlanChanged(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.ERRAND_CREATED)
  handleErrandCreated(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.ERRAND_CONFIRMED)
  handleErrandConfirmed(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.ERRAND_PICKED_UP)
  handleErrandPickedUp(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.ERRAND_COMPLETED)
  handleErrandCompleted(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.ERRAND_CANCELLED)
  handleErrandCancelled(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.SUBSCRIPTION_RENEWED)
  handleSubscriptionRenewed(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.SUBSCRIPTION_CANCELLED)
  handleSubscriptionCancelled(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.SUBSCRIPTION_EXPIRING_SOON)
  handleSubscriptionExpiringSoon(p: NotificationPayload) { return this.send(p); }

  @OnEvent(NOTIFY.SUBSCRIPTION_RENEWAL_REMINDER)
  async handleSubscriptionRenewalReminder(p: NotificationPayload): Promise<void> {
    // Persist the in-app notification
    const record = await this.repo.save(
      this.repo.create({
        userId:         p.userId,
        recipientEmail: p.recipientEmail,
        type:           p.type,
        channel:        NotificationChannel.EMAIL,
        status:         NotificationStatus.PENDING,
        title:          p.title,
        body:           p.body,
        metadata:       p.metadata ? JSON.stringify(p.metadata) : null,
        sentAt:         null,
        failureReason:  null,
        readAt:         null,
      }),
    );

    // Use the rich branded email template instead of the plain wrapper
    const meta = (p.metadata ?? {}) as Record<string, any>;
    const amountCents = typeof meta['amountCents'] === 'number' ? meta['amountCents'] : 0;
    const renewsAt    = meta['renewsAt'] ? new Date(meta['renewsAt'] as string) : new Date();
    const planId      = (meta['planId'] as string) ?? '';

    const priceFmt    = `$${(amountCents / 100).toFixed(2)}`;
    const daysLeft    = Math.max(1, Math.ceil((renewsAt.getTime() - Date.now()) / 86_400_000));
    const renewalDate = renewsAt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const billingCycle = planId.includes('yearly') ? 'yearly' : 'monthly';

    try {
      await this.mailService.sendSubscriptionRenewalReminder(p.recipientEmail, {
        planName:     p.title.replace(/^Your /, '').replace(/ plan renews.*$/, ''),
        priceFmt,
        daysLeft,
        renewalDate,
        billingCycle,
      });
      record.status = NotificationStatus.SENT;
      record.sentAt = new Date();
    } catch (err) {
      record.status        = NotificationStatus.FAILED;
      record.failureReason = (err as Error).message;
      this.logger.warn(`Renewal reminder email failed → ${p.recipientEmail}: ${(err as Error).message}`);
    }
    await this.repo.save(record);
  }
}
