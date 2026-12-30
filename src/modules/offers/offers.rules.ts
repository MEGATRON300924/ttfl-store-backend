export const OFFER_TTL_MS = 24 * 60 * 60 * 1000;
export const OFFERS_PER_PRODUCT_PER_DAY = 3;
export const MAX_OFFER_QUANTITY = 10;

export type OfferStatus = "PENDING" | "COUNTERED" | "ACCEPTED" | "DECLINED" | "CANCELLED";
export type OfferState = OfferStatus | "EXPIRED" | "PAYMENT_STARTED" | "PAID";

export const toKobo = (naira: number) => Math.round(naira * 100);

/** What the buyer and seller should see, derived from the stored status, expiry and linked order. */
export function offerState(
  offer: { status: OfferStatus; expiresAt: Date; orderId: string | null; orderPaymentStatus?: string | null },
  now = new Date(),
): OfferState {
  if (offer.orderPaymentStatus === "PAID") return "PAID";
  if (offer.status === "ACCEPTED" && offer.orderId && offer.orderPaymentStatus === "PENDING") return "PAYMENT_STARTED";
  if (["PENDING", "COUNTERED", "ACCEPTED"].includes(offer.status) && offer.expiresAt <= now) return "EXPIRED";
  return offer.status;
}
