import {
  Controller, Get, Post, Body, Param, UseGuards, Req, Headers, HttpCode, RawBodyRequest,
} from '@nestjs/common';
import { Request } from 'express';
import { PaymentService } from './payment.service';
import { CreateCheckoutDto } from './dto/create-checkout.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { User } from '../users/entities/user.entity';

@Controller('payment')
@UseGuards(JwtAuthGuard)
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  /** POST /api/v1/payment/checkout — returns the Stripe-hosted checkout URL */
  @Post('checkout')
  checkout(@CurrentUser() user: User, @Body() dto: CreateCheckoutDto) {
    return this.paymentService.createCheckoutSession(user.id, dto);
  }

  /** POST /api/v1/payment/checkout/:sessionId/confirm — activates the purchase after Stripe redirects back */
  @Post('checkout/:sessionId/confirm')
  confirm(@CurrentUser() user: User, @Param('sessionId') sessionId: string) {
    return this.paymentService.confirmCheckoutSession(user.id, sessionId);
  }

  /** POST /api/v1/payment/portal — Stripe billing portal (cards, invoices) */
  @Post('portal')
  portal(@CurrentUser() user: User) {
    return this.paymentService.createPortalSession(user.id);
  }

  /** GET /api/v1/payment/history — payment receipts for the current user */
  @Get('history')
  history(@CurrentUser() user: User) {
    return this.paymentService.getHistory(user.id);
  }
}

// Stripe calls this directly, so it is authenticated by the webhook signature, not a JWT.
@Controller('payment')
export class StripeWebhookController {
  constructor(private readonly paymentService: PaymentService) {}

  /** POST /api/v1/payment/webhook */
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') signature: string) {
    await this.paymentService.handleWebhook(req.rawBody, signature);
    return { received: true };
  }
}
