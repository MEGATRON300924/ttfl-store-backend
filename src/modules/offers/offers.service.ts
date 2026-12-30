import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { AppError } from "@/utils/app-error";
import { logger } from "@/lib/logger";
import { getVendorProfileForUser } from "@/lib/vendor-access";
import { createNotification } from "@/modules/notifications/notifications.service";
import { getCheckoutDeals } from "@/modules/flash-deals/flash-deals.service";
import { resolveCheckoutUnitPrice } from "@/modules/orders/variant-pricing";
import { ensureOfferTables } from "./offers.schema";
import { MAX_OFFER_QUANTITY, OFFER_TTL_MS, OFFERS_PER_PRODUCT_PER_DAY, offerState, toKobo, type OfferStatus } from "./offers.rules";

const naira = (value: number) => `₦${value.toLocaleString("en-NG")}`;
const expiry = () => new Date(Date.now() + OFFER_TTL_MS);

// Offers carry prices only. There is deliberately no message field: free text would let either side
// pass on a phone number and take the sale off TTFL Store.

function notify(userId: string, title: string, body: string, url: string) {
  void createNotification(userId, { title, body, type: "OFFER", url }).catch((error) => logger.warn("Offer notification failed", { error }));
}

async function settingsFor(productId: string) {
  const rows = await prisma.$queryRawUnsafe<Array<{ enabled: boolean; minPrice: unknown }>>(
    `SELECT enabled, min_price AS "minPrice" FROM offer_settings WHERE product_id=$1`, productId,
  );
  return rows[0] ? { enabled: rows[0].enabled, minPrice: Number(rows[0].minPrice) } : null;
}

async function negotiableProduct(productId: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, deletedAt: null } });
  if (!product || product.status !== "ACTIVE" || product.comingSoon || product.sellingMethod !== "CHECKOUT") return null;
  const foods = await prisma.category.findUnique({ where: { slug: "foods" }, select: { id: true } });
  if (foods && product.categoryId === foods.id) return null;
  return product;
}

export async function productOfferStatus(productId: string) {
  await ensureOfferTables();
  const settings = await settingsFor(productId);
  if (!settings?.enabled || !(await negotiableProduct(productId))) return { enabled: false };
  const deals = await getCheckoutDeals([productId]);
  return { enabled: !deals.get(productId) };
}

export async function createOffer(customerId: string, input: { productId: string; price: number; quantity: number; variantKey?: string }) {
  await ensureOfferTables();
  const settings = await settingsFor(input.productId);
  const product = await negotiableProduct(input.productId);
  if (!product || !settings?.enabled) throw AppError.badRequest("This product is not open to offers", "OFFERS_NOT_AVAILABLE");
  if ((await getCheckoutDeals([product.id])).get(product.id)) throw AppError.badRequest("Offers are paused while this product is on a Flash Deal", "OFFERS_NOT_AVAILABLE");

  const vendor = await prisma.vendorProfile.findUnique({ where: { id: product.vendorId }, select: { userId: true } });
  if (!vendor) throw AppError.badRequest("This product is not open to offers", "OFFERS_NOT_AVAILABLE");
  if (vendor.userId === customerId) throw AppError.badRequest("You cannot make an offer on your own product", "OWN_PRODUCT");

  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > MAX_OFFER_QUANTITY) throw AppError.badRequest(`Quantity must be between 1 and ${MAX_OFFER_QUANTITY}`);
  if (product.stock < input.quantity) throw AppError.badRequest("There is not enough stock for that quantity", "INSUFFICIENT_STOCK");

  const resolved = resolveCheckoutUnitPrice(product, input.variantKey);
  if (resolved.unitPrice === null) throw AppError.badRequest("That variation is no longer available", "VARIANT_UNAVAILABLE");
  const listPrice = resolved.unitPrice;
  if (toKobo(input.price) >= toKobo(listPrice)) throw AppError.badRequest("Your offer must be lower than the listed price. You can buy at the listed price now.", "OFFER_TOO_HIGH");

  const declined = toKobo(input.price) < toKobo(settings.minPrice);
  const id = randomUUID();

  await prisma.$transaction(async (tx) => {
    // Serialise this buyer's offers on this product so the limits below cannot be raced.
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, `offer:${customerId}:${product.id}`);
    const counts = await tx.$queryRawUnsafe<Array<{ today: number; open: number }>>(
      `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS today,
         COUNT(*) FILTER (WHERE status IN ('PENDING','COUNTERED','ACCEPTED') AND expires_at>NOW()
           AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=price_offers.order_id AND COALESCE(to_jsonb(o)->>'paymentStatus',to_jsonb(o)->>'payment_status')='PAID'))::int AS open
       FROM price_offers WHERE customer_id=$1 AND product_id=$2`,
      customerId, product.id,
    );
    if (counts[0].open > 0) throw AppError.badRequest("You already have an open offer on this product", "OFFER_OPEN");
    if (counts[0].today >= OFFERS_PER_PRODUCT_PER_DAY) throw AppError.badRequest(`You can make ${OFFERS_PER_PRODUCT_PER_DAY} offers per product each day`, "OFFER_LIMIT");
    await tx.$executeRawUnsafe(
      `INSERT INTO price_offers (id, product_id, vendor_id, customer_id, variant_key, variant_label, quantity, list_price, offer_price, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::numeric,$9::numeric,$10,$11)`,
      id, product.id, product.vendorId, customerId, resolved.variant?.key ?? null, resolved.variant?.label ?? null,
      input.quantity, listPrice, input.price, declined ? "DECLINED" : "PENDING", expiry(),
    );
  });

  if (!declined) notify(vendor.userId, "New price offer", `${naira(input.price)} offered for ${product.name}.`, "/vendor/dashboard/offers");
  return { id, status: declined ? "DECLINED" : "PENDING" };
}

type ListRow = {
  id: string; productId: string; productName: string; productSlug: string; variantKey: string | null; variantLabel: string | null;
  quantity: number; deliveryFee: unknown; listPrice: unknown; offerPrice: unknown; sellerCounterPrice: unknown; buyerCounterPrice: unknown; agreedPrice: unknown;
  status: OfferStatus; orderId: string | null; orderPaymentStatus: string | null; expiresAt: Date; createdAt: Date;
};

const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));

async function listWhere(column: "customer_id" | "vendor_id", value: string) {
  const rows = await prisma.$queryRawUnsafe<ListRow[]>(
    `SELECT po.id, po.product_id AS "productId", p.name AS "productName", p.slug AS "productSlug", p."deliveryFee" AS "deliveryFee",
       po.variant_key AS "variantKey", po.variant_label AS "variantLabel", po.quantity,
       po.list_price AS "listPrice", po.offer_price AS "offerPrice", po.seller_counter_price AS "sellerCounterPrice",
       po.buyer_counter_price AS "buyerCounterPrice", po.agreed_price AS "agreedPrice", po.status,
       po.order_id AS "orderId", o."paymentStatus"::text AS "orderPaymentStatus", po.expires_at AS "expiresAt", po.created_at AS "createdAt"
     FROM price_offers po
     JOIN products p ON p.id=po.product_id
     LEFT JOIN orders o ON o.id=po.order_id
     WHERE po.${column}=$1 ORDER BY po.updated_at DESC LIMIT 100`,
    value,
  );
  return rows.map(({ orderId, orderPaymentStatus, ...row }) => ({
    ...row,
    deliveryFee: num(row.deliveryFee), listPrice: Number(row.listPrice), offerPrice: Number(row.offerPrice), sellerCounterPrice: num(row.sellerCounterPrice),
    buyerCounterPrice: num(row.buyerCounterPrice), agreedPrice: num(row.agreedPrice),
    state: offerState({ status: row.status, expiresAt: new Date(row.expiresAt), orderId, orderPaymentStatus }),
  }));
}

export async function listMine(customerId: string) {
  await ensureOfferTables();
  return listWhere("customer_id", customerId);
}

export async function listForVendor(userId: string) {
  await ensureOfferTables();
  const vendor = await getVendorProfileForUser(userId);
  return listWhere("vendor_id", vendor.id);
}

type Action = { action: "accept" | "decline" | "counter"; price?: number };
type OpenRow = { id: string; productId: string; vendorId: string; customerId: string; listPrice: unknown; offerPrice: unknown; sellerCounterPrice: unknown; buyerCounterPrice: unknown };

const OPEN_COLUMNS = `id, product_id AS "productId", vendor_id AS "vendorId", customer_id AS "customerId", list_price AS "listPrice",
  offer_price AS "offerPrice", seller_counter_price AS "sellerCounterPrice", buyer_counter_price AS "buyerCounterPrice"`;

/** Moves an offer on only if it is still in the state the caller saw, so two replies cannot both win. */
async function transition(id: string, from: OfferStatus, set: { status: OfferStatus; agreedPrice?: number; sellerCounter?: number; buyerCounter?: number }) {
  const changed = await prisma.$executeRawUnsafe(
    `UPDATE price_offers SET status=$3, agreed_price=COALESCE($4::numeric, agreed_price),
       seller_counter_price=COALESCE($5::numeric, seller_counter_price), buyer_counter_price=COALESCE($6::numeric, buyer_counter_price),
       expires_at=$7, updated_at=NOW()
     WHERE id=$1 AND status=$2 AND expires_at>NOW()`,
    id, from, set.status, set.agreedPrice ?? null, set.sellerCounter ?? null, set.buyerCounter ?? null, expiry(),
  );
  if (changed !== 1) throw AppError.badRequest("This offer has expired or was already answered", "OFFER_UNAVAILABLE");
}

export async function sellerRespond(userId: string, offerId: string, input: Action) {
  await ensureOfferTables();
  const vendor = await getVendorProfileForUser(userId);
  const [offer] = await prisma.$queryRawUnsafe<OpenRow[]>(`SELECT ${OPEN_COLUMNS} FROM price_offers WHERE id=$1 AND vendor_id=$2`, offerId, vendor.id);
  if (!offer) throw AppError.notFound("Offer not found");
  const buyerPrice = Number(offer.buyerCounterPrice ?? offer.offerPrice);

  if (input.action === "accept") {
    await transition(offer.id, "PENDING", { status: "ACCEPTED", agreedPrice: buyerPrice });
    notify(offer.customerId, "Offer accepted", `Your ${naira(buyerPrice)} offer was accepted. Pay within 24 hours.`, "/offers");
  } else if (input.action === "decline") {
    await transition(offer.id, "PENDING", { status: "DECLINED" });
    notify(offer.customerId, "Offer declined", "The seller declined your offer.", "/offers");
  } else {
    if (offer.sellerCounterPrice !== null) throw AppError.badRequest("You have already made your counter-offer", "COUNTER_USED");
    const price = input.price ?? 0;
    if (toKobo(price) <= toKobo(buyerPrice) || toKobo(price) > toKobo(Number(offer.listPrice))) {
      throw AppError.badRequest("Your counter must be above the buyer's offer and no more than the listed price", "COUNTER_OUT_OF_RANGE");
    }
    await transition(offer.id, "PENDING", { status: "COUNTERED", sellerCounter: price });
    notify(offer.customerId, "Counter-offer", `The seller offered ${naira(price)}.`, "/offers");
  }
}

export async function buyerRespond(customerId: string, offerId: string, input: Action) {
  await ensureOfferTables();
  const [offer] = await prisma.$queryRawUnsafe<OpenRow[]>(`SELECT ${OPEN_COLUMNS} FROM price_offers WHERE id=$1 AND customer_id=$2`, offerId, customerId);
  if (!offer) throw AppError.notFound("Offer not found");
  if (offer.sellerCounterPrice === null) throw AppError.badRequest("The seller has not countered this offer", "OFFER_UNAVAILABLE");
  const sellerPrice = Number(offer.sellerCounterPrice);
  const vendor = await prisma.vendorProfile.findUnique({ where: { id: offer.vendorId }, select: { userId: true } });
  const tellSeller = (title: string, body: string) => { if (vendor) notify(vendor.userId, title, body, "/vendor/dashboard/offers"); };

  if (input.action === "accept") {
    await transition(offer.id, "COUNTERED", { status: "ACCEPTED", agreedPrice: sellerPrice });
    tellSeller("Counter-offer accepted", `The buyer accepted ${naira(sellerPrice)}.`);
  } else if (input.action === "decline") {
    await transition(offer.id, "COUNTERED", { status: "DECLINED" });
  } else {
    if (offer.buyerCounterPrice !== null) throw AppError.badRequest("You have already made your counter-offer", "COUNTER_USED");
    const price = input.price ?? 0;
    if (toKobo(price) <= toKobo(Number(offer.offerPrice)) || toKobo(price) >= toKobo(sellerPrice)) {
      throw AppError.badRequest("Your counter must be between your offer and the seller's price", "COUNTER_OUT_OF_RANGE");
    }
    const settings = await settingsFor(offer.productId);
    const tooLow = Boolean(settings && toKobo(price) < toKobo(settings.minPrice));
    await transition(offer.id, "COUNTERED", { status: tooLow ? "DECLINED" : "PENDING", buyerCounter: price });
    if (!tooLow) tellSeller("New counter from buyer", `The buyer offered ${naira(price)}.`);
  }
}

export async function cancelOffer(customerId: string, offerId: string) {
  await ensureOfferTables();
  const changed = await prisma.$executeRawUnsafe(
    `UPDATE price_offers SET status='CANCELLED', updated_at=NOW() WHERE id=$1 AND customer_id=$2 AND status IN ('PENDING','COUNTERED') AND expires_at>NOW()`,
    offerId, customerId,
  );
  if (changed !== 1) throw AppError.badRequest("This offer can no longer be withdrawn", "OFFER_UNAVAILABLE");
}

export async function listVendorSettings(userId: string) {
  await ensureOfferTables();
  const vendor = await getVendorProfileForUser(userId);
  const rows = await prisma.$queryRawUnsafe<Array<{ productId: string; name: string; price: unknown; enabled: boolean | null; minPrice: unknown }>>(
    `SELECT p.id AS "productId", p.name, p.price, s.enabled, s.min_price AS "minPrice"
     FROM products p LEFT JOIN offer_settings s ON s.product_id=p.id
     WHERE p.vendor_id=$1 AND p."deletedAt" IS NULL AND p."sellingMethod"::text='CHECKOUT'
     ORDER BY p.name LIMIT 500`,
    vendor.id,
  );
  return rows.map((row) => ({ productId: row.productId, name: row.name, price: Number(row.price), enabled: Boolean(row.enabled), minPrice: num(row.minPrice) }));
}

export async function saveVendorSetting(userId: string, productId: string, input: { enabled: boolean; minPrice: number }) {
  await ensureOfferTables();
  const vendor = await getVendorProfileForUser(userId);
  const product = await prisma.product.findFirst({ where: { id: productId, vendorId: vendor.id, deletedAt: null } });
  if (!product) throw AppError.notFound("Product not found in your store");
  if (input.enabled && !(await negotiableProduct(productId))) throw AppError.badRequest("Offers need an active product sold through TTFL Store checkout (Foods are not supported)", "OFFERS_NOT_AVAILABLE");
  if (toKobo(input.minPrice) > toKobo(Number(product.price))) throw AppError.badRequest("Your lowest price cannot be above the listed price");
  await prisma.$executeRawUnsafe(
    `INSERT INTO offer_settings (product_id, enabled, min_price) VALUES ($1,$2,$3::numeric)
     ON CONFLICT (product_id) DO UPDATE SET enabled=$2, min_price=$3::numeric, updated_at=NOW()`,
    productId, input.enabled, input.minPrice,
  );
}
