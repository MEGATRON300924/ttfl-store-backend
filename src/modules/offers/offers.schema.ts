import { prisma } from "@/lib/prisma";

// Raw tables, created on first use (same approach as flash deals). The seller's lowest price lives
// here, not on `products`, so no public product query can ever return it.
let ready: Promise<void> | null = null;

export function ensureOfferTables() {
  ready ??= (async () => {
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS offer_settings (
      product_id TEXT PRIMARY KEY,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      min_price NUMERIC(12,2) NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS price_offers (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      vendor_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      variant_key TEXT,
      variant_label TEXT,
      quantity INTEGER NOT NULL,
      list_price NUMERIC(12,2) NOT NULL,
      offer_price NUMERIC(12,2) NOT NULL,
      seller_counter_price NUMERIC(12,2),
      buyer_counter_price NUMERIC(12,2),
      agreed_price NUMERIC(12,2),
      status TEXT NOT NULL,
      order_id TEXT,
      checkout_url TEXT,
      claimed_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS price_offers_customer_idx ON price_offers(customer_id, product_id, created_at)`);
    await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS price_offers_vendor_idx ON price_offers(vendor_id, created_at)`);
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}
