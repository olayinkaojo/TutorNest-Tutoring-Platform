/**
 * Conversion events for Google Analytics 4. The tag itself is loaded by
 * public/kfa-analytics.js (see index.html), which defines window.kfaTrack
 * and respects the visitor's analytics choice. These helpers never throw:
 * analytics must not be able to break a signup or a payment.
 */
type Params = Record<string, string | number | boolean | undefined | unknown[]>;

export function trackEvent(name: string, params: Params = {}): void {
  try {
    (window as any).kfaTrack?.(name, params);
  } catch {
    /* ignore */
  }
}

/** A new account was created (before email confirmation). */
export function trackSignUp(role: 'parent' | 'tutor' | 'student'): void {
  trackEvent('sign_up', { method: 'email', role });
}

/** Money actually captured and confirmed by our server. */
export function trackPurchase(p: {
  transactionId: string;
  value: number;
  itemId: string;
  itemName: string;
  category: 'lessons' | 'books';
  quantity?: number;
}): void {
  trackEvent('purchase', {
    transaction_id: p.transactionId,
    value: p.value,
    currency: 'NGN',
    items: [{
      item_id: p.itemId,
      item_name: p.itemName,
      item_category: p.category,
      price: p.value / (p.quantity || 1),
      quantity: p.quantity || 1,
    }],
  });
}
