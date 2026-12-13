// Hands a bill to open from another desk (the front office's "Bills" and "Open bill") to the
// billing counter, which takes it once when it opens. Per tab (sessionStorage), never shared.

export interface BillingFocus {
  admissionId?: string;
  uhid?: string;
}

const KEY = 'syncra.billingFocus';

export function openInBilling(focus: BillingFocus): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(focus));
  } catch {
    // storage blocked: the counter simply opens on its first tab
  }
}

export function takeBillingFocus(): BillingFocus | null {
  try {
    const value = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return value ? (JSON.parse(value) as BillingFocus) : null;
  } catch {
    return null;
  }
}
