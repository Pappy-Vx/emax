import { IsIn, IsOptional, IsString } from 'class-validator';

export class CreateCheckoutDto {
  @IsString()
  @IsIn(['individual', 'family', 'business', 'single_errand'], { message: 'Invalid plan.' })
  planId: string;

  @IsOptional()
  @IsIn(['monthly', 'yearly'], { message: 'Billing cycle must be monthly or yearly.' })
  billingCycle?: 'monthly' | 'yearly';
}
