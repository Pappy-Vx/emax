import { Module } from '@nestjs/common';
import { CronController } from './cron.controller';
import { SubscriptionModule } from '../subscription/subscription.module';
import { ErrandsModule } from '../errands/errands.module';

@Module({
  imports:     [SubscriptionModule, ErrandsModule],
  controllers: [CronController],
})
export class CronModule {}
