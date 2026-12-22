import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity';
import { StripeService } from './stripe.service';

@Module({
  imports:   [TypeOrmModule.forFeature([User])],
  providers: [StripeService],
  exports:   [StripeService],
})
export class StripeModule {}
