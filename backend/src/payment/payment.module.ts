import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PaymentService } from './payment.service';
import { PaymentController, StripeWebhookController } from './payment.controller';
import { Payment } from './entities/payment.entity';
import { UsersModule } from '../users/users.module';
import { SubscriptionModule } from '../subscription/subscription.module';
import { StripeModule } from '../stripe/stripe.module';

@Module({
  imports:     [TypeOrmModule.forFeature([Payment]), UsersModule, SubscriptionModule, StripeModule],
  providers:   [PaymentService],
  controllers: [PaymentController, StripeWebhookController],
})
export class PaymentModule {}
