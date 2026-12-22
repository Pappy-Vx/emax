'use client';
import { useEffect } from 'react';
import { track, contactEventFor } from '@/lib/analytics';

// One delegated listener covers every call/text/WhatsApp/email link on the site.
export default function AnalyticsEvents() {
  useEffect(() => {
    const onClick = (e) => {
      const link = e.target.closest?.('a[href]');
      if (!link) return;
      const event = contactEventFor(link.getAttribute('href'));
      if (!event) return;
      track(event, {
        link_url:  link.getAttribute('href'),
        link_text: (link.textContent || '').trim().slice(0, 80),
        page_path: window.location.pathname,
      });
    };
    document.addEventListener('click', onClick, { capture: true });
    return () => document.removeEventListener('click', onClick, { capture: true });
  }, []);
  return null;
}
