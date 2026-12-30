import { prisma } from "@/lib/prisma";
import { verifyTransaction } from "@/lib/paystack";
import { AppError } from "@/utils/app-error";
import type { Prisma } from "@prisma/client";
import { ensureOfferTables } from "./offers.schema";

export type CheckoutOffer = {
  id: string;
  productId: string;
  variantKey: string | null;
  quantity: number;
  agreedPrice: number;
  previousOrderId: string | null;
};

type Row = {
  id: string; productId: string; variantKey: string | null; quantity: number; agreedPrice: unknown;
  status: string; orderId: string | null; checkoutUrl: string | null; claimedAt: Date | null; expiresAt: Date;
};

const SETUP_GRACE_MS = 2 * 60 * 1000;

/**
 * Loads an accepted offer for payment. One agreed price buys once: if a payment was already started
 * and Paystack has not definitively failed it, the buyer is sent back to that same payment page
 * instead of getting a second order.
 */
export async function loadOfferForCheckout(offerId: string, customerId: string): Promise<
  { offer: CheckoutOffer; resume?: undefined } | { offer?: undefined; resume: { orderId: string; checkoutUrl: string } }
> {
  await ensureOfferTables();
  const rows = await prisma.$queryRawUnsafe<Row[]>(
    `SELECT id, product_id AS "productId", variant_key AS "variantKey", quantity, agreed_price AS "agreedPrice",
       status, order_id AS "orderId", checkout_url AS "checkoutUrl", claimed_at AS "claimedAt", expires_at AS "expiresAt"
     FROM price_offers WHERE id=$1 AND customer_id=$2`,
    offerId, customerId,
  );
  const row = rows[0];
  if (!row) throw AppError.notFound("Offer not found");
  if (row.status !== "ACCEPTED" || row.agreedPrice === null) throw AppError.badRequest("This offer has not been accepted", "OFFER_NOT_ACCEPTED");

  if (row.orderId) {
    const previous = await prisma.order.findUnique({ where: { id: row.orderId }, select: { id: true, paymentStatus: true, paymentReference: true } });
    if (previous?.paymentStatus === "PAID") throw AppError.badRequest("You have already paid for this offer", "OFFER_ALREADY_PAID");
    if (previous) {
      if (!row.checkoutUrl) {
        if (row.claimedAt && Date.now() - new Date(row.claimedAt).getTime() < SETUP_GRACE_MS) {
          throw AppError.badRequest("Your payment is still being set up. Try again in a moment.", "OFFER_PAYMENT_STARTING");
        }
      } else {
        let status = "unknown";
        try { status = String((await verifyTransaction(previous.paymentReference!)).status).toLowerCase(); } catch {}
        if (status === "success") throw AppError.badRequest("You have already paid for this offer. It is being confirmed.", "OFFER_ALREADY_PAID");
        if (status !== "failed" && status !== "reversed") return { resume: { orderId: previous.id, checkoutUrl: row.checkoutUrl } };
      }
    }
  }

  if (new Date(row.expiresAt) <= new Date()) throw AppError.badRequest("This offer has expired", "OFFER_EXPIRED");
  return {
    offer: { id: row.id, productId: row.productId, variantKey: row.variantKey, quantity: row.quantity, agreedPrice: Number(row.agreedPrice), previousOrderId: row.orderId },
  };
}

/** Atomically ties the offer to one new order. */
export async function claimOffer(tx: Prisma.TransactionClient, offer: CheckoutOffer, orderId: string) {
  const claimed = await tx.$executeRawUnsafe(
    `UPDATE price_offers SET order_id=$2, checkout_url=NULL, claimed_at=NOW(), updated_at=NOW()
     WHERE id=$1 AND status='ACCEPTED' AND expires_at>NOW() AND order_id IS NOT DISTINCT FROM $3`,
    offer.id, orderId, offer.previousOrderId,
  );
  if (claimed !== 1) throw AppError.badRequest("This offer is no longer available", "OFFER_UNAVAILABLE");
}

export async function saveOfferCheckoutUrl(offerId: string, orderId: string, checkoutUrl: string) {
  await prisma.$executeRawUnsafe(`UPDATE price_offers SET checkout_url=$3 WHERE id=$1 AND order_id=$2`, offerId, orderId, checkoutUrl);
}

export async function releaseOffer(offerId: string, orderId: string) {
  await prisma.$executeRawUnsafe(`UPDATE price_offers SET order_id=NULL, checkout_url=NULL, claimed_at=NULL WHERE id=$1 AND order_id=$2`, offerId, orderId);
}
