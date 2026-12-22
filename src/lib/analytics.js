// Thin wrapper around GA4's gtag so a missing/blocked script never breaks the page.
export function track(event, params = {}) {
  if (typeof window === 'undefined' || typeof window.gtag !== 'function') return;
  window.gtag('event', event, params);
}

// Contact links are the main conversion path ("call or text, no app"), so each gets its own event.
export function contactEventFor(href) {
  if (!href) return null;
  if (href.startsWith('tel:')) return 'click_to_call';
  if (href.startsWith('sms:')) return 'click_to_text';
  if (href.startsWith('mailto:')) return 'click_email';
  if (/^https?:\/\/(wa\.me|api\.whatsapp\.com|web\.whatsapp\.com)\//i.test(href)) return 'click_whatsapp';
  return null;
}
