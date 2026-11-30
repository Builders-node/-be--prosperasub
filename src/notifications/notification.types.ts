export type AdminPaymentNotificationPayload = {
  provider: string;
  providerPaymentId: string;
  serviceName: string;
  clientName?: string | null;
  clientEmail?: string | null;
  clientPhone?: string | null;
  amountCents?: number | null;
  amountSats?: number | null;
  currency?: string | null;
  planName?: string | null;
  duration?: string | null;
  bookingId?: string | null;
  adminUrl?: string | null;
  selectedDateTime?: string | null;
  paymentStatus?: string | null;
  paidAt?: Date | string | null;
  /** Not persisted: how the renewal was paid (paypal, lightning, wallet, …). */
  paymentMethod?: string | null;
};

/**
 * Renewals are stored under this provider key, keyed by the
 * `subscription_renewals` row id, so each renewal is announced once and a
 * resend from the admin still renders as a renewal.
 */
export const RENEWAL_NOTIFICATION_PROVIDER = "renewal";

export function isRenewalNotification(input: Pick<AdminPaymentNotificationPayload, "provider">): boolean {
  return input.provider === RENEWAL_NOTIFICATION_PROVIDER;
}

export type NotificationSendResult = {
  sent: boolean;
  provider: string;
  id?: string;
  reason?: string;
};
