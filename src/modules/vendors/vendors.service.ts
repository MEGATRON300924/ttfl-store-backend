import { hasActivePaidSubscription } from "@/modules/products/products.service";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { AppError } from "@/utils/app-error";
import { recordAudit } from "@/lib/audit";
import { sendEmail, vendorApprovedEmail, vendorRejectedEmail } from "@/lib/email";
import { vendorStoreApprovedWhatsAppMessage } from "@/lib/vendor-whatsapp-notifications";
import { logger } from "@/lib/logger";
import { getVendorProfileForUser } from "@/lib/vendor-access";
import { ensureStoreProfileTables, type StoreBadge } from "@/modules/store-profile/store-profile.service";
import { getPlanForTier } from "@/modules/vendor-plans/vendor-plans.service";
import { vendorPlanGiftedEmail } from "@/lib/email";
import { env } from "@/config/env";
import { ensureGiftedSubscriptionSchema } from "@/modules/subscriptions/gifted-subscription-schema";
import { cancelSubscription } from "@/modules/subscriptions/subscriptions.service";

function normalizeStoreSlug(value: string) { return value.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, ""); }
export async function getMyVendorProfile(userId: string) { await ensureStoreProfileTables(); return getVendorProfileForUser(userId); }
export async function updateMyVendorProfile(userId: string, data: { storeName: string; storeSlug: string; bio?: string | null; location?: string | null; whatsappNumber?: string | null }, ipAddress?: string) { const existing = await getVendorProfileForUser(userId); const storeSlug = normalizeStoreSlug(data.storeSlug); if (!storeSlug) throw AppError.badRequest("A valid store URL is required", "INVALID_STORE_SLUG"); const conflict = await prisma.vendorProfile.findFirst({ where: { storeSlug, NOT: { id: existing.id } }, select: { id: true } }); if (conflict) throw AppError.conflict("That store URL is already in use"); const profile = await prisma.vendorProfile.update({ where: { id: existing.id }, data: { storeName: data.storeName, storeSlug, bio: data.bio ?? null, location: data.location ?? null, whatsappNumber: data.whatsappNumber ?? null } }); await recordAudit({ actorId: userId, action: "VENDOR_PROFILE_UPDATED", targetType: "VendorProfile", targetId: profile.id, ipAddress, metadata: { fields: ["storeName", "storeSlug", "bio", "location", "whatsappNumber"] } }); return profile; }
async function ensureVendorBookingSettings() {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS vendor_booking_settings (
      id TEXT PRIMARY KEY,
      vendor_id TEXT NOT NULL UNIQUE REFERENCES vendor_profiles(id) ON DELETE CASCADE,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      booking_url TEXT,
      booking_label TEXT,
      whatsapp_number TEXT,
      phone_number TEXT,
      email TEXT,
      instructions TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function getPublicVendorBySlug(slug: string) { const profile = await prisma.vendorProfile.findUnique({ where: { storeSlug: slug }, select: { id: true, storeName: true, storeSlug: true, bio: true, location: true, whatsappNumber: true, logoUrl: true, bannerUrl: true, verified: true, status: true, createdAt: true, viewCount: true, _count: { select: { products: { where: { status: "ACTIVE", deletedAt: null } } } } } }); if (!profile || profile.status !== "APPROVED") throw AppError.notFound("Store not found"); await ensureStoreProfileTables(); const badgeRows = await prisma.$queryRawUnsafe<Array<{ badge: StoreBadge }>>(`SELECT badge FROM store_badges WHERE vendor_id = $1 ORDER BY created_at ASC`, profile.id); await ensureVendorBookingSettings(); const bookingRows = await prisma.$queryRawUnsafe<any[]>(`SELECT enabled, booking_url AS "bookingUrl", booking_label AS "bookingLabel", whatsapp_number AS "whatsappNumber", phone_number AS "phoneNumber", email, instructions FROM vendor_booking_settings WHERE vendor_id = $1 LIMIT 1`, profile.id); const updated = await prisma.vendorProfile.update({ where: { id: profile.id }, data: { viewCount: { increment: 1 } }, select: { viewCount: true } }); const booking = bookingRows[0] ?? { enabled: false, bookingUrl: null, bookingLabel: null, whatsappNumber: profile.whatsappNumber ?? null, phoneNumber: null, email: null, instructions: null }; const paid = await hasActivePaidSubscription(profile.id); return { ...profile, ...(paid ? {} : { whatsappNumber: null }), viewCount: updated.viewCount, badges: badgeRows.map((row) => row.badge), bookingSettings: paid ? booking : { ...booking, whatsappNumber: null, bookingUrl: null } }; }
export async function listPublicVendors(params: { page: number; limit: number; q?: string }) { await ensureStoreProfileTables(); const where = { status: "APPROVED" as const, ...(params.q ? { storeName: { contains: params.q, mode: "insensitive" as const } } : {}) }; const [items, total] = await prisma.$transaction([prisma.vendorProfile.findMany({ where, select: { id: true, storeName: true, storeSlug: true, bio: true, location: true, logoUrl: true, bannerUrl: true, verified: true, tier: true, createdAt: true, viewCount: true, _count: { select: { products: { where: { status: "ACTIVE", deletedAt: null } } } } }, orderBy: { createdAt: "desc" }, skip: (params.page - 1) * params.limit, take: params.limit }), prisma.vendorProfile.count({ where })]); const ids = items.map((item) => item.id); const badgeRows = ids.length ? await prisma.$queryRawUnsafe<Array<{ vendor_id: string; badge: StoreBadge }>>(`SELECT vendor_id, badge FROM store_badges WHERE vendor_id = ANY($1::text[]) ORDER BY created_at ASC`, ids) : []; const badgeMap = new Map<string, StoreBadge[]>(); for (const row of badgeRows) badgeMap.set(row.vendor_id, [...(badgeMap.get(row.vendor_id) ?? []), row.badge]); return { stores: items.map((item) => ({ ...item, name: item.storeName, slug: item.storeSlug, productCount: item._count.products, rating: 0, badges: badgeMap.get(item.id) ?? [] })), items, pagination: { page: params.page, limit: params.limit, total, totalPages: Math.max(1, Math.ceil(total / params.limit)) } }; }
export async function listVendorApplications(status?: "PENDING" | "APPROVED" | "REJECTED" | "SUSPENDED") { return prisma.vendorProfile.findMany({ where: status ? { status } : undefined, include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } }, orderBy: { appliedAt: "desc" } }); }
export async function approveVendor(vendorProfileId: string, adminId: string, ipAddress?: string) { await ensureStoreProfileTables(); const profile = await prisma.vendorProfile.update({ where: { id: vendorProfileId }, data: { status: "APPROVED", approvedAt: new Date() }, include: { user: true } }); await prisma.$executeRawUnsafe(`INSERT INTO store_badges (id, vendor_id, badge) VALUES ($1, $2, 'REGISTERED') ON CONFLICT (vendor_id, badge) DO NOTHING`, randomUUID(), profile.id); await recordAudit({ actorId: adminId, action: "VENDOR_APPROVED", targetType: "VendorProfile", targetId: profile.id, ipAddress }); void sendEmail({ to: profile.user.email, ...vendorApprovedEmail(profile.storeName) }); if (profile.user.phone) void vendorStoreApprovedWhatsAppMessage(profile.user.phone, profile.storeName).then((result) => { if (!result.delivered) logger.warn("Vendor store approval WhatsApp notification failed", { status: result.status, error: result.error, vendorProfileId: profile.id }); }).catch((error) => logger.warn("Vendor store approval WhatsApp notification threw", { error, vendorProfileId: profile.id })); return profile; }
export async function rejectVendor(vendorProfileId: string, adminId: string, reason: string, ipAddress?: string) { const profile = await prisma.vendorProfile.update({ where: { id: vendorProfileId }, data: { status: "REJECTED", rejectedAt: new Date(), rejectionReason: reason }, include: { user: true } }); await recordAudit({ actorId: adminId, action: "VENDOR_REJECTED", targetType: "VendorProfile", targetId: profile.id, metadata: { reason }, ipAddress }); void sendEmail({ to: profile.user.email, ...vendorRejectedEmail(profile.storeName, reason) }); return profile; }
export async function suspendVendor(vendorProfileId: string, adminId: string, ipAddress?: string) { const profile = await prisma.vendorProfile.update({ where: { id: vendorProfileId }, data: { status: "SUSPENDED" } }); await recordAudit({ actorId: adminId, action: "VENDOR_SUSPENDED", targetType: "VendorProfile", targetId: profile.id, ipAddress }); return profile; }
export async function changeVendorTier(vendorProfileId: string, tier: "FREE" | "PRO" | "BUSINESS" | "ENTERPRISE", adminId: string, ipAddress?: string) { const profile = await prisma.vendorProfile.update({ where: { id: vendorProfileId }, data: { tier } }); await recordAudit({ actorId: adminId, action: "VENDOR_TIER_CHANGED", targetType: "VendorProfile", targetId: profile.id, metadata: { newTier: tier }, ipAddress }); return profile; }
export async function setCommissionOverride(vendorProfileId: string, ratePercent: number | null, adminId: string, ipAddress?: string) { const profile = await prisma.vendorProfile.update({ where: { id: vendorProfileId }, data: { commissionRateOverride: ratePercent } }); await recordAudit({ actorId: adminId, action: "VENDOR_TIER_CHANGED", targetType: "VendorProfile", targetId: vendorProfileId, metadata: { commissionRateOverride: ratePercent }, ipAddress }); return profile; }

/** Admin-granted plan: activates the selected plan without Paystack and can optionally make it lifetime. */
function addOneCalendarMonth(date: Date) { const next = new Date(date); const day = next.getDate(); next.setDate(1); next.setMonth(next.getMonth() + 1); const lastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate(); next.setDate(Math.min(day, lastDay)); return next; }

export async function grantVendorSubscription(vendorProfileId: string, tier: "FREE" | "PRO" | "BUSINESS" | "ENTERPRISE", lifetime: boolean, adminId: string, ipAddress?: string) {
  await ensureGiftedSubscriptionSchema();
  const existingSubscription = await prisma.vendorSubscription.findUnique({ where: { vendorId: vendorProfileId }, include: { plan: true } });
  if ((existingSubscription?.status === "ACTIVE" || existingSubscription?.status === "PAST_DUE") && !existingSubscription.isGifted && Number(existingSubscription.plan.price) > 0) {
    const owner = await prisma.vendorProfile.findUnique({ where: { id: vendorProfileId }, select: { user: { select: { email: true } } } });
    if (!owner?.user.email) throw AppError.badRequest("The vendor account has no email address for subscription management.", "VENDOR_EMAIL_REQUIRED");
    // Prevent a previous paid Paystack subscription from charging while a complimentary plan is active.
    await cancelSubscription(vendorProfileId, owner.user.email);
  }
  const plan = await getPlanForTier(tier);
  const now = new Date();
  const renewalDate = lifetime ? null : addOneCalendarMonth(now);
  await ensureStoreProfileTables();
  const result = await prisma.$transaction(async (tx) => {
    const profile = await tx.vendorProfile.update({ where: { id: vendorProfileId }, data: { tier, status: "APPROVED" } });
    const subscription = await tx.vendorSubscription.upsert({
      where: { vendorId: vendorProfileId },
      create: { vendorId: vendorProfileId, planId: plan.id, status: "ACTIVE", startDate: now, renewalDate, cancelledAt: null, isGifted: true },
      update: { planId: plan.id, status: "ACTIVE", startDate: now, renewalDate, cancelledAt: null, isGifted: !lifetime },
      include: { plan: true },
    });
    await tx.$executeRawUnsafe(`INSERT INTO store_badges (id, vendor_id, badge) VALUES ($1, $2, 'REGISTERED') ON CONFLICT (vendor_id, badge) DO NOTHING`, randomUUID(), vendorProfileId);
    if (tier === "ENTERPRISE") await tx.$executeRawUnsafe(`INSERT INTO store_badges (id, vendor_id, badge) VALUES ($1, $2, 'ENTERPRISE') ON CONFLICT (vendor_id, badge) DO NOTHING`, randomUUID(), vendorProfileId);
    return { profile, subscription };
  });
  await recordAudit({ actorId: adminId, action: "VENDOR_TIER_CHANGED", targetType: "VendorSubscription", targetId: result.subscription.id, ipAddress, metadata: { tier, lifetime, gifted: true, expiresAt: renewalDate, adminGranted: true, legallyVerified: false } });
  const recipient = await prisma.user.findUnique({ where: { id: result.profile.userId }, select: { email: true, firstName: true } });
  if (recipient?.email) {
    const features = Array.isArray(plan.features) ? plan.features.filter((item): item is string => typeof item === "string") : [];
    const duration = lifetime ? "lifetime" : "1 month";
    const confirmationUrl = `${env.appUrl.replace(/\/$/, "")}/vendor/dashboard/subscription/gift`;
    const notification = vendorPlanGiftedEmail(recipient.firstName, plan.name, duration, features, renewalDate, confirmationUrl);
    void sendEmail({ to: recipient.email, subject: notification.subject, html: notification.html, event: notification.event }).catch((error) => console.error("Failed to send gifted vendor plan email:", error));
  }
  return result;
}
