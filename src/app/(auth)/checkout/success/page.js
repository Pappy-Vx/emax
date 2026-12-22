import { Suspense } from 'react';
import CheckoutSuccess from '@/components/auth/CheckoutSuccess';

export const metadata = {
  title: 'Payment Confirmed | eMax Errands & More',
  robots: { index: false, follow: false },
};

export default function Page() {
  return (
    <Suspense>
      <CheckoutSuccess />
    </Suspense>
  );
}
