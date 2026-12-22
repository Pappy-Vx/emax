-- Stripe Checkout + Billing. Run once in phpMyAdmin > SQL.
ALTER TABLE `users`
  ADD COLUMN `stripeCustomerId` varchar(255) NULL;
