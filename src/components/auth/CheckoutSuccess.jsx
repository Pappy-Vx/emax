'use client';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { setPlan } from '@/lib/auth';
import { track } from '@/lib/analytics';
import PaymentResultModal from '@/components/PaymentResultModal';

// Stripe sends the customer here after paying. Confirming with the API activates the
// purchase immediately, even before Stripe's webhook arrives.
export default function CheckoutSuccess() {
  const sessionId = useSearchParams().get('session_id');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!sessionId) { setError('Missing payment reference.'); return; }
    let cancelled = false;
    let attempts = 0;

    const confirm = () => {
      attempts += 1;
      api.payment.confirm(sessionId)
        .then((r) => {
          if (cancelled) return;
          if (r.type === 'subscription') setPlan(r.planId);
          track('purchase', {
            transaction_id: sessionId,
            currency: 'USD',
            value: r.amountCents / 100,
            items: [{ item_id: r.planId, item_name: r.planName, price: r.amountCents / 100, quantity: 1 }],
          });
          setResult(r);
        })
        .catch((e) => {
          if (cancelled) return;
          // Some payment methods take a few seconds to settle; retry briefly before giving up.
          if (attempts < 5 && /not completed/i.test(e.message)) setTimeout(confirm, 2000);
          else setError(e.message || 'We could not confirm your payment.');
        });
    };
    confirm();
    return () => { cancelled = true; };
  }, [sessionId]);

  if (error) {
    return (
      <PaymentResultModal
        type="failure"
        title="We couldn’t confirm your payment"
        message={`${error} If you were charged, your plan will activate automatically within a few minutes — or call (812) 565-9585.`}
        redirectMs={0}
        action={{ label: 'Go to dashboard', href: '/dashboard' }}
      />
    );
  }

  if (!result) {
    return (
      <div className="min-h-screen bg-cream flex items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-navy/50">
          <svg className="animate-spin w-8 h-8" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <span className="text-sm">Confirming your payment…</span>
        </div>
      </div>
    );
  }

  return (
    <PaymentResultModal
      type="success"
      title={result.type === 'subscription' ? 'You are all set!' : 'Errand unlocked!'}
      message={
        result.type === 'subscription'
          ? `Your ${result.planName} plan is active. Taking you to your dashboard…`
          : 'Your single errand has been paid. Heading to your dashboard to schedule it…'
      }
      redirectTo="/dashboard"
      redirectMs={3000}
    />
  );
}
