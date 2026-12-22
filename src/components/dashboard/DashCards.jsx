'use client';
import { useState } from 'react';
import Icons from '@/components/icons';
import { useDashCtx } from '@/lib/dash-context';
import { Card, CardTitle } from './DashUI';
import { api } from '@/lib/api';

// Cards are stored by Stripe, never on eMax servers; customers manage them in Stripe's billing portal.
export async function openBillingPortal(notify) {
  try {
    const { url } = await api.payment.portal();
    window.location.assign(url);
  } catch (err) {
    notify?.(err.message || 'Could not open billing settings.', 'error');
  }
}

export default function DashCards() {
  const { notify } = useDashCtx();
  const [opening, setOpening] = useState(false);

  const open = async () => {
    setOpening(true);
    await openBillingPortal(notify);
    setOpening(false);
  };

  return (
    <div className="max-w-2xl mx-auto space-y-5">
      <h1 className="font-display font-bold text-navy text-2xl">Payment Methods</h1>

      <Card>
        <CardTitle>Cards &amp; billing</CardTitle>
        <div className="flex items-start gap-4">
          <div className="grid place-items-center w-12 h-12 rounded-2xl bg-navy/5 text-navy flex-shrink-0">
            <Icons.CreditCard size={22} stroke={1.8} />
          </div>
          <div className="flex-1">
            <p className="text-sm text-navy/70 leading-relaxed">
              Your card details are stored securely by Stripe — eMax never sees or keeps your full card number.
              Update your card, download invoices and view billing history in your secure billing portal.
            </p>
            <button
              type="button" onClick={open} disabled={opening}
              className="mt-4 inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-gold text-navy text-sm font-semibold hover:bg-gold-deep transition disabled:opacity-60"
            >
              {opening ? 'Opening…' : 'Manage cards & invoices'}
              <Icons.Arrow size={15} stroke={2.2} />
            </button>
          </div>
        </div>
      </Card>

      <div className="flex items-start gap-3 px-4 py-3.5 rounded-2xl bg-navy/4 border border-navy/8">
        <Icons.Bell size={16} stroke={1.8} className="text-navy/40 flex-shrink-0 mt-0.5" />
        <p className="text-xs text-navy/55 leading-relaxed">
          We&apos;ll send you a friendly reminder a few days before your eMax Errands &amp; More subscription renews,
          giving you time to decide whether to continue or cancel before your next charge.
        </p>
      </div>
    </div>
  );
}
