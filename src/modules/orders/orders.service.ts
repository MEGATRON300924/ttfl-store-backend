import { prisma } from "@/lib/prisma";
import { env } from "@/config/env";
import { AppError } from "@/utils/app-error";
import { createTransactionSplit, initializeTransaction, verifyTransaction, refundTransaction } from "@/lib/paystack";
import { resolveCommissionRate, calculateCommission } from "@/lib/commissions";
import { validateCoupon, recordRedemption, getCouponProductIds, type CartLineForCoupon } from "@/modules/coupons/coupons.service";
import { getCheckoutDeals, reserveForOrder, consumeForOrder, releaseForOrder } from "@/modules/flash-deals/flash-deals.service";
import { sendEmail, orderConfirmationEmail, orderStatusUpdateEmail, vendorNewOrderEmail, adminNewOrderEmail, orderRefundedEmail } from "@/lib/email";
import { sendWhatsAppNotification, newOrderWhatsAppMessage } from "@/lib/whatsapp-notifications";
import { recordAudit } from "@/lib/audit";
import { recordPurchase, reversePurchase, reservePointsForOrder, finalizeReservedPoints, releaseReservedPoints, ensureRewardsReady } from "@/modules/rewards/rewards.service";
import { recordConversionEvent } from "@/modules/ads/ads.service";
import { resolveCheckoutAttribution, attachOrder } from "@/modules/affiliates/affiliates.service";
import { logger } from "@/lib/logger";
import { createNotification } from "@/modules/notifications/notifications.service";
import { getSettingNumber } from "@/modules/settings/settings.service";
import { resolveCheckoutUnitPrice } from "./variant-pricing";
import { getHours, hasConfiguredHours } from "@/modules/store-hours/store-hours.service";
import { isWithinConfiguredHours } from "@/modules/foods/foods-hours";
import { classifyPaystackStatus } from "@/lib/paystack-status";
import { loadOfferForCheckout, claimOffer, saveOfferCheckoutUrl, releaseOffer, type CheckoutOffer } from "@/modules/offers/offers.checkout";
import type { CheckoutInput } from "./orders.validators";
import type { Prisma, OrderStatus, Product } from "@prisma/client";

async function generateOrderNumber(): Promise<string> { const year = new Date().getFullYear(); let orderNumber: string; do { orderNumber = `TTFL-${year}-${Math.floor(100000 + Math.random() * 900000)}`; } while (await prisma.order.findUnique({ where: { orderNumber } })); return orderNumber; }

async function createOrderSplitCode(order: { orderNumber: string; totalAmount: unknown; vendorOrders: Array<{ vendorId: string; vendorEarnings: unknown }> }): Promise<string | undefined> { if (!order.vendorOrders.length) return undefined; const vendorIds = order.vendorOrders.map((item) => item.vendorId); const vendors = await prisma.vendorProfile.findMany({ where: { id: { in: vendorIds } }, select: { id: true, storeName: true, paystackSubaccountCode: true } }); const byVendorId = new Map(vendors.map((vendor) => [vendor.id, vendor])); const missing = order.vendorOrders.find((item) => !byVendorId.get(item.vendorId)?.paystackSubaccountCode); if (missing) { const vendor = byVendorId.get(missing.vendorId); logger.warn("Skipping Paystack split because a vendor payout account is not configured", { orderNumber: order.orderNumber, vendor: vendor?.storeName ?? missing.vendorId }); return undefined; } const totalKobo = Math.round(Number(order.totalAmount) * 100); if (!Number.isFinite(totalKobo) || totalKobo <= 0) return undefined; const shares = order.vendorOrders.map((item) => ({ subaccount: byVendorId.get(item.vendorId)!.paystackSubaccountCode!, share: Math.max(0, Math.round(Number(item.vendorEarnings) * 100)) })).filter((item) => item.share > 0); if (!shares.length) return undefined; const requestedShareTotal = shares.reduce((sum, item) => sum + item.share, 0); if (requestedShareTotal > totalKobo) { const scale = totalKobo / requestedShareTotal; for (const item of shares) item.share = Math.floor(item.share * scale); } const finalShares = shares.filter((item) => item.share > 0); if (!finalShares.length) return undefined; try { return await createTransactionSplit({ name: `TTFL ${order.orderNumber}`, type: "flat", bearerType: "account", subaccounts: finalShares }); } catch (error) { logger.warn("Paystack split creation failed; continuing checkout without split", { orderNumber: order.orderNumber, error }); return undefined; } }

export async function checkout(customerId: string, customerEmail: string, input: CheckoutInput) {
  // An accepted price offer is paid on its own, at exactly the agreed item price: no coupon, reward
  // points or flash deal on top. Product, quantity and variation come from the stored offer.
  let offer: CheckoutOffer | undefined;
  if (input.offerId) {
    if (input.couponCode || input.rewardPoints) throw AppError.badRequest("Coupons and reward points cannot be added to a negotiated price", "OFFER_NO_DISCOUNTS");
    const loaded = await loadOfferForCheckout(input.offerId, customerId);
    if (loaded.resume) {
      const existing = await prisma.order.findUniqueOrThrow({ where: { id: loaded.resume.orderId }, include: { vendorOrders: { include: { items: true } } } });
      return { order: existing, checkoutUrl: loaded.resume.checkoutUrl };
    }
    offer = loaded.offer;
    input = { ...input, items: [{ productId: offer.productId, quantity: offer.quantity, ...(offer.variantKey ? { variantKey: offer.variantKey } : {}) }] };
  }
  const productIds = input.items.map((item) => item.productId);
  const products: Product[] = await prisma.product.findMany({ where: { id: { in: productIds }, deletedAt: null } });
  const byId = new Map(products.map((product) => [product.id, product]));
  const foodsCategory = await prisma.category.upsert({ where: { slug: "foods" }, update: { name: "Foods" }, create: { name: "Foods", slug: "foods", icon: "utensils" }, select: { id: true } });
  const foodProductIds = new Set(products.filter((product) => foodsCategory && product.categoryId === foodsCategory.id).map((product) => product.id));
  const hasFoodItems = foodProductIds.size > 0;
  if (hasFoodItems && foodProductIds.size !== products.length) {
    throw AppError.badRequest("TTFL Foods items must be checked out separately from other TTFL Store products.", "MIXED_FOOD_AND_STORE_CART");
  }
  const foodDeliveryMethod = input.foodsDeliveryMethod ?? "RESTAURANT";
  const foodDeliveryByVendor = new Map<string, { fee: number; method: string }>();
  const foodMinimumByVendor = new Map<string, number>();
  if (hasFoodItems) {
    if (!input.delivery.area) throw AppError.badRequest("Add your delivery area to check restaurant coverage.", "FOOD_DELIVERY_AREA_REQUIRED");
    for (const vendorId of new Set(products.map((product) => product.vendorId))) {
      const profile = await prisma.$queryRawUnsafe<any[]>(
        `SELECT restaurant_riders AS "restaurantRiders", ttfl_delivery AS "ttflDelivery",
          min_order_amount AS "minOrderAmount", accepts_orders AS "acceptsOrders", is_published AS "isPublished"
         FROM foods_restaurant_profiles WHERE vendor_id=$1 LIMIT 1`,
        vendorId,
      );
      if (!profile[0] || !profile[0].isPublished || !profile[0].acceptsOrders) {
        throw AppError.badRequest("A restaurant in your cart is not currently accepting orders.", "RESTAURANT_NOT_ACCEPTING_ORDERS");
      }
      const [businessHours, hoursConfigured] = await Promise.all([getHours(vendorId), hasConfiguredHours(vendorId)]);
      if (!isWithinConfiguredHours(businessHours, new Date(), hoursConfigured)) {
        throw AppError.badRequest("This restaurant is currently outside its opening hours.", "RESTAURANT_CLOSED");
      }
      if (foodDeliveryMethod === "RESTAURANT" && !profile[0].restaurantRiders) {
        throw AppError.badRequest("A restaurant in your cart does not offer its own delivery. Choose TTFL delivery if available.", "FOOD_DELIVERY_METHOD_UNAVAILABLE");
      }
      if (foodDeliveryMethod === "TTFL" && !profile[0].ttflDelivery) {
        throw AppError.badRequest("A restaurant in your cart has not enabled TTFL delivery.", "FOOD_DELIVERY_METHOD_UNAVAILABLE");
      }
      const areas = await prisma.$queryRawUnsafe<any[]>(
        `SELECT delivery_fee AS "deliveryFee", minimum_order AS "minimumOrder"
         FROM foods_delivery_areas
         WHERE vendor_id=$1 AND enabled=TRUE
           AND lower(state)=lower($2) AND lower(city)=lower($3) AND lower(area)=lower($4)
         LIMIT 1`,
        vendorId, input.delivery.state, input.delivery.city, input.delivery.area,
      );
      if (!areas[0]) {
        throw AppError.badRequest("This restaurant does not deliver to the selected area.", "FOOD_AREA_NOT_SERVICED");
      }
      const minimumOrder = Math.max(Number(profile[0].minOrderAmount) || 0, Number(areas[0].minimumOrder) || 0);
      foodMinimumByVendor.set(vendorId, minimumOrder);
      foodDeliveryByVendor.set(vendorId, { fee: Math.max(0, Number(areas[0].deliveryFee) || 0), method: foodDeliveryMethod });
    }
  }

  const deals = offer ? new Map<string, never>() : await getCheckoutDeals(productIds);
  const groups = new Map<string, { items: { product: Product; quantity: number; unitPrice: number; variantKey?: string; variantLabel?: string; variantOptions?: Record<string, string> }[] }>();

  for (const line of input.items) {
    const product = byId.get(line.productId);
    if (!product) throw AppError.badRequest(`Product ${line.productId} is no longer available`, "PRODUCT_UNAVAILABLE");
    if (product.status !== "ACTIVE" || product.comingSoon) throw AppError.badRequest(`"${product.name}" is not currently available`, "PRODUCT_UNAVAILABLE");
    if (product.sellingMethod !== "CHECKOUT") throw AppError.badRequest(`"${product.name}" is sold outside TTFL Store checkout — use the vendor's link/WhatsApp instead`, "WRONG_SELLING_METHOD");
    const deal = deals.get(product.id);
    if (product.stock < line.quantity) throw AppError.badRequest(`Not enough stock for "${product.name}"`, "INSUFFICIENT_STOCK");
    if (deal && deal.quantityCap !== null && deal.soldCount + deal.reservedCount + line.quantity > deal.quantityCap) throw AppError.badRequest(`The Flash Deal for "${product.name}" has reached its remaining quantity`, "FLASH_DEAL_CAP_REACHED");

    const resolved = resolveCheckoutUnitPrice(product, line.variantKey, offer ? offer.agreedPrice : deal?.salePrice);
    if (line.variantKey && !resolved.variant) throw AppError.badRequest(`The selected variation for "${product.name}" is no longer available`, "VARIANT_UNAVAILABLE");
    if (resolved.unitPrice === null || !Number.isFinite(resolved.unitPrice) || resolved.unitPrice < 0) throw AppError.badRequest(`The price for "${product.name}" is invalid`, "INVALID_PRODUCT_PRICE");

    const group = groups.get(product.vendorId) ?? { items: [] };
    group.items.push({ product, quantity: line.quantity, unitPrice: resolved.unitPrice, variantKey: resolved.variant?.key, variantLabel: resolved.variant?.label, variantOptions: resolved.variant?.options });
    groups.set(product.vendorId, group);
  }

  if (hasFoodItems) {
    for (const [vendorId, group] of groups) {
      const vendorSubtotal = group.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
      const minimumOrder = foodMinimumByVendor.get(vendorId) ?? 0;
      if (vendorSubtotal < minimumOrder) {
        throw AppError.badRequest(`The minimum order for one of your restaurants is ₦${minimumOrder.toLocaleString()}.`, "FOOD_MINIMUM_ORDER_NOT_MET");
      }
    }
  }
  let subtotalAmount = 0;
  const vendorOrderData: Prisma.VendorOrderCreateWithoutOrderInput[] = [];
  const vendorSubtotals = new Map<string, number>();
  const couponLines: CartLineForCoupon[] = [];
  for (const [vendorId, group] of groups) { const subtotal = group.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0); vendorSubtotals.set(vendorId, subtotal); subtotalAmount += subtotal; for (const item of group.items) couponLines.push({ vendorId, categoryId: item.product.categoryId, productId: item.product.id, lineTotal: item.unitPrice * item.quantity }); }

  let discountAmount = 0, couponId: string | null = null, couponCode: string | null = null, couponType: string | null = null, couponVendorId: string | null = null, couponCategoryId: string | null = null, couponProductIds: string[] = [], couponEligibleBase = 0;
  if (input.couponCode) { const result = await validateCoupon(input.couponCode, customerId, couponLines); discountAmount = result.discountAmount; couponId = result.coupon.id; couponCode = result.coupon.code; couponType = result.coupon.type; couponEligibleBase = result.eligibleBase; const coupon = await prisma.coupon.findUniqueOrThrow({ where: { id: couponId } }); couponVendorId = coupon.vendorId; couponCategoryId = coupon.categoryId; couponProductIds = await getCouponProductIds(coupon.id); }

  const rewardPointsRequested = Math.max(0, Math.floor(input.rewardPoints ?? 0));
  await ensureRewardsReady();
  const rewardMaxPercent = await (async()=>{ const rows=await prisma.$queryRawUnsafe<{value:string}[]>(`SELECT value FROM reward_settings WHERE key='maxOrderRedemptionPercent' LIMIT 1`); const value=Number(rows[0]?.value); return Number.isFinite(value)?Math.max(0,value):20; })();
  const rewardEligibleBase = Math.max(0, subtotalAmount - discountAmount);
  const rewardMaxByOrder = Math.floor(rewardEligibleBase * rewardMaxPercent / 100);
  const rewardPoints = Math.min(rewardPointsRequested, rewardMaxByOrder);
  const configuredDeliveryFee = Math.max(0, Number(await getSettingNumber("delivery_fee")) || 0);
  const vendorDeliveryFees = new Map<string, number>();
  if (hasFoodItems) {
    for (const [vendorId, delivery] of foodDeliveryByVendor) {
      vendorDeliveryFees.set(vendorId, Math.round(delivery.fee * 100) / 100);
    }
  }
  if (!hasFoodItems) for (const [vendorId, group] of groups) {
    const hasProductSpecificFee = group.items.some((item) => item.product.deliveryFee !== null && item.product.deliveryFee !== undefined);
    const vendorFee = hasProductSpecificFee
      ? group.items.reduce((sum, item) => sum + (item.product.deliveryFee == null ? 0 : Number(item.product.deliveryFee)) * item.quantity, 0)
      : configuredDeliveryFee;
    vendorDeliveryFees.set(vendorId, Math.round(Math.max(0, vendorFee) * 100) / 100);
  }
  const fullDeliveryAmount = Array.from(vendorDeliveryFees.values()).reduce((sum, fee) => sum + fee, 0);
  const shippingDiscountAmount = couponType === "FREE_SHIPPING" ? fullDeliveryAmount : 0;
  const deliveryAmount = Math.max(0, Math.round((fullDeliveryAmount - shippingDiscountAmount) * 100) / 100);
  const totalAmount = Math.max(0, Math.round((subtotalAmount - discountAmount - rewardPoints + deliveryAmount) * 100) / 100);
  for (const [vendorId, group] of groups) { const originalSubtotal = group.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0); if (!discountAmount || !couponEligibleBase) { vendorSubtotals.set(vendorId, originalSubtotal); continue; } const eligibleForVendor = couponLines.filter((line) => line.vendorId === vendorId).filter((line) => !couponVendorId || line.vendorId === couponVendorId).filter((line) => !couponCategoryId || line.categoryId === couponCategoryId).filter((line) => !couponProductIds.length || Boolean(line.productId && couponProductIds.includes(line.productId))).reduce((sum, line) => sum + line.lineTotal, 0); const allocation = couponVendorId || couponCategoryId ? discountAmount * (eligibleForVendor / couponEligibleBase) : discountAmount * (originalSubtotal / subtotalAmount); vendorSubtotals.set(vendorId, Math.max(0, Math.round((originalSubtotal - allocation) * 100) / 100)); }
  if (rewardPoints > 0 && rewardEligibleBase > 0) {
    for (const [vendorId, value] of vendorSubtotals) {
      const allocation = rewardPoints * (value / rewardEligibleBase);
      vendorSubtotals.set(vendorId, Math.max(0, Math.round((value - allocation) * 100) / 100));
    }
  }
  const calculatedVendorSubtotal = Array.from(vendorSubtotals.values()).reduce((sum, value) => sum + value, 0);
  const subtotalDrift = Math.round((Math.max(0, subtotalAmount - discountAmount - rewardPoints) - calculatedVendorSubtotal) * 100) / 100;
  if (groups.size && Math.abs(subtotalDrift) >= 0.01) { const firstVendorId = groups.keys().next().value as string; vendorSubtotals.set(firstVendorId, Math.max(0, Math.round(((vendorSubtotals.get(firstVendorId) ?? 0) + subtotalDrift) * 100) / 100)); }

  for (const [vendorId, group] of groups) {
    const subtotal = vendorSubtotals.get(vendorId)!;
    const rate = await resolveCommissionRate(vendorId);
    const { commissionAmount, vendorEarnings } = calculateCommission(subtotal, rate);
    vendorOrderData.push({ vendor: { connect: { id: vendorId } }, subtotal, commissionRate: rate, commissionAmount, vendorEarnings, deliveryFee: vendorDeliveryFees.get(vendorId) ?? 0, deliveryMethod: foodDeliveryByVendor.get(vendorId)?.method ?? undefined, items: { create: group.items.map((item) => { const specs = item.product.specifications && typeof item.product.specifications === "object" && !Array.isArray(item.product.specifications) ? item.product.specifications as Record<string, unknown> : {}; const isPreOrder = specs._productType === "pre-order"; const itemName = item.variantLabel ? `${item.product.name} — ${item.variantLabel}` : item.product.name; return { productId: item.product.id, productName: `${isPreOrder ? "[Pre-order] " : ""}${itemName}`, unitPrice: item.unitPrice, quantity: item.quantity, lineTotal: item.unitPrice * item.quantity, variantKey: item.variantKey, variantLabel: item.variantLabel, variantOptions: item.variantOptions as Prisma.InputJsonValue | undefined }; }) } });
  }

  const orderNumber = await generateOrderNumber();
  const paymentReference = `ttfl_${orderNumber}_${Date.now()}`;
  const order = await prisma.order.create({ data: { orderNumber, customerId, totalAmount, subtotalAmount, discountAmount: discountAmount + rewardPoints + shippingDiscountAmount, deliveryAmount, couponCode, paymentReference, deliveryName: input.delivery.name, deliveryPhone: input.delivery.phone, deliveryLine1: input.delivery.line1, deliveryLine2: input.delivery.line2, deliveryCity: input.delivery.city, deliveryState: input.delivery.state, deliveryPostcode: input.delivery.digitalPostcode, deliveryCountry: input.delivery.country, deliveryLatitude: input.delivery.latitude, deliveryLongitude: input.delivery.longitude, vendorOrders: { create: vendorOrderData } }, include: { vendorOrders: { include: { items: true } } } });
  if(input.affiliateCode&&input.affiliateSessionId){try{const attribution=await resolveCheckoutAttribution(input.affiliateCode,input.affiliateSessionId,customerId);if(attribution)await attachOrder(order.id,attribution.id,attribution.commissionRate);}catch(error){logger.warn("Affiliate attribution could not be attached during checkout",{orderId:order.id,error});}}
  try { await prisma.$transaction(async (tx) => { if (offer) await claimOffer(tx, offer, order.id); else await reserveForOrder(tx, order.id, order.vendorOrders.flatMap((vendorOrder) => vendorOrder.items.map((item) => ({ productId: item.productId, quantity: item.quantity })))); }); if(rewardPoints>0) await reservePointsForOrder(customerId,order.id,rewardPoints); } catch (error) { await releaseForOrder(order.id, "RELEASED"); await releaseReservedPoints(order.id); throw error; }
  if (couponId) await recordRedemption(couponId, customerId, order.id, discountAmount + shippingDiscountAmount);
  const splitCode = await createOrderSplitCode(order);
  let paystack;
  try { paystack = await initializeTransaction({ email: customerEmail, amountNaira: totalAmount, reference: paymentReference, callbackUrl: `${env.appUrl}/orders/${order.orderNumber}/confirm`, metadata: { orderId: order.id, orderNumber: order.orderNumber, ...(input.adCampaignId ? { adCampaignId: input.adCampaignId } : {}) }, splitCode }); } catch (error) { if (offer) await releaseOffer(offer.id, order.id); await releaseForOrder(order.id, "RELEASED"); await releaseReservedPoints(order.id); throw error; }
  if (offer) await saveOfferCheckoutUrl(offer.id, order.id, paystack.authorization_url);
  if (input.adCampaignId) void recordConversionEvent(input.adCampaignId, "PURCHASE", { stage: "CHECKOUT_START", orderId: order.id }).catch(() => undefined);
  void createNotification(customerId,{title:"Order placed",body:`Order ${order.orderNumber} is ready for payment.`,type:"ORDER",url:`/orders/${order.orderNumber}`}).catch(()=>undefined);
  return { order, checkoutUrl: paystack.authorization_url };
}

export async function verifyAndFinalizePayment(reference: string) {
  const order = await prisma.order.findUnique({ where: { paymentReference: reference }, include: { vendorOrders: { include: { items: true } } } });
  if (!order) throw AppError.notFound("Order not found for this payment reference");
  if (order.paymentStatus === "PAID") return order;
  const verification = await verifyTransaction(reference);
  const verificationState = classifyPaystackStatus(verification.status);
  if (verificationState === "PENDING") return order;
  if (verificationState === "FAILED") { await releaseForOrder(order.id, "FAILED"); await releaseReservedPoints(order.id); await prisma.$transaction([prisma.payment.upsert({ where: { reference }, create: { orderId: order.id, reference, amount: order.totalAmount, status: "FAILED", gatewayResponse: verification as unknown as Prisma.InputJsonValue }, update: { status: "FAILED", gatewayResponse: verification as unknown as Prisma.InputJsonValue } }), prisma.order.update({ where: { id: order.id }, data: { paymentStatus: "FAILED" } })]); throw AppError.badRequest("Payment was not successful", "PAYMENT_FAILED"); }
  if (verification.currency !== "NGN") { await releaseReservedPoints(order.id); throw AppError.badRequest("Payment currency does not match this order", "CURRENCY_MISMATCH"); }
  const requestedAmountKobo = verification.requested_amount ?? verification.amount;
  const requestedAmountNaira = requestedAmountKobo / 100;
  if (Math.round(requestedAmountNaira * 100) !== Math.round(Number(order.totalAmount) * 100)) { await releaseReservedPoints(order.id); throw AppError.badRequest("Payment amount does not match order total", "AMOUNT_MISMATCH"); }
  let alreadyFinalized = false;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${reference}))`;
    const current = await tx.order.findUnique({ where: { id: order.id }, select: { paymentStatus: true } });
    if (current?.paymentStatus === "PAID") { alreadyFinalized = true; return; }
    await tx.payment.upsert({ where: { reference }, create: { orderId: order.id, reference, amount: requestedAmountNaira, status: "PAID", channel: verification.channel, gatewayResponse: verification as unknown as Prisma.InputJsonValue }, update: { status: "PAID", amount: requestedAmountNaira, channel: verification.channel, gatewayResponse: verification as unknown as Prisma.InputJsonValue } });
    await tx.order.update({ where: { id: order.id }, data: { paymentStatus: "PAID", paidAt: new Date() } });
    await tx.vendorOrder.updateMany({ where: { orderId: order.id }, data: { status: "PROCESSING" } });
    for (const vendorOrder of order.vendorOrders) for (const item of vendorOrder.items) { const updated = await tx.product.updateMany({ where: { id: item.productId, stock: { gte: item.quantity } }, data: { stock: { decrement: item.quantity } } }); if (updated.count !== 1) throw AppError.badRequest(`Not enough stock for "${item.productName}"`, "INSUFFICIENT_STOCK"); }
    await consumeForOrder(tx, order.id);
    for (const item of order.vendorOrders.flatMap((vendorOrder) => vendorOrder.items)) await tx.$executeRawUnsafe(`UPDATE flash_deals fd SET sold_count=(SELECT COALESCE(SUM(oi.quantity),0)::int FROM order_items oi JOIN vendor_orders vo ON vo.id=oi.vendor_order_id JOIN orders o ON o.id=vo.order_id WHERE oi."productId"=fd.product_id AND COALESCE(to_jsonb(o)->>'paymentStatus',to_jsonb(o)->>'payment_status')='PAID') WHERE fd.product_id=$1 AND fd.active=true`, item.productId);
  });
  if (alreadyFinalized) return prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { vendorOrders: { include: { items: true } } } });
  const metadata = (verification as any)?.metadata;
  const adCampaignId = typeof metadata?.adCampaignId === "string" ? metadata.adCampaignId : undefined;
  if (adCampaignId) void recordConversionEvent(adCampaignId, "PURCHASE", { orderId: order.id, orderNumber: order.orderNumber, amount: Number(order.totalAmount), stage: "PAID" }).catch(() => undefined);
  await finalizeReservedPoints(order.id);
  const customer = await prisma.user.findUnique({ where: { id: order.customerId } });
  if (customer) { void sendEmail({ to: customer.email, ...orderConfirmationEmail(order.orderNumber) }); void recordPurchase(customer.id, order.id, Number(order.totalAmount)).catch(() => undefined); void createNotification(customer.id,{title:"Payment confirmed",body:`Your payment for ${order.orderNumber} was confirmed.`,type:"ORDER",url:`/orders/${order.orderNumber}`}).catch(()=>undefined); }
  for (const vendorOrder of order.vendorOrders) { const vendor = await prisma.vendorProfile.findUnique({ where: { id: vendorOrder.vendorId }, include: { user: true } }); if (vendor) { void sendEmail({ to: vendor.user.email, ...vendorNewOrderEmail(order.orderNumber, vendorOrder.items.length) }); void createNotification(vendor.user.id,{title:"New order",body:`You have a new order: ${order.orderNumber}.`,type:"VENDOR_ORDER",url:`/vendor/dashboard`}).catch(()=>undefined); } }
  if (env.adminNotificationEmail) void sendEmail({ to: env.adminNotificationEmail, ...adminNewOrderEmail(order.orderNumber, Number(order.totalAmount)) });
  if (env.whatsapp.adminNumber) void sendWhatsAppNotification({ to: env.whatsapp.adminNumber, message: newOrderWhatsAppMessage(order.orderNumber, Number(order.totalAmount)), event: "admin_new_order" });
  return prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { vendorOrders: { include: { items: true } } } });
}

export async function getMyOrders(customerId: string) { return prisma.order.findMany({ where: { customerId }, include: { vendorOrders: { include: { items: true } } }, orderBy: { createdAt: "desc" } }); }
export async function getOrderByNumber(orderNumber: string, requesterId: string, requesterRole: string) { const order = await prisma.order.findUnique({ where: { orderNumber }, include: { vendorOrders: { include: { items: true, vendor: true } } } }); if (!order) throw AppError.notFound("Order not found"); const isOwner = order.customerId === requesterId; const isVendorOnOrder = order.vendorOrders.some((vendorOrder) => vendorOrder.vendor.userId === requesterId); if (!isOwner && !isVendorOnOrder && requesterRole !== "ADMIN") throw AppError.forbidden("You don't have access to this order"); return order; }
export async function getMyVendorOrders(userId: string) { const vendor = await prisma.vendorProfile.findUniqueOrThrow({ where: { userId } }); return prisma.vendorOrder.findMany({ where: { vendorId: vendor.id }, include: { items: true, order: true }, orderBy: { createdAt: "desc" } }); }
const FORWARD_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = { PENDING: ["PROCESSING", "CANCELLED"], PROCESSING: ["SHIPPED", "CANCELLED"], SHIPPED: ["OUT_FOR_DELIVERY"], OUT_FOR_DELIVERY: ["DELIVERED"], DELIVERED: [], CANCELLED: [], REFUND_REQUESTED: ["REFUNDED"], REFUNDED: [], FAILED: [] };
function orderStatusNotificationTitle(status: OrderStatus) { return ({ PROCESSING: "Order processing", SHIPPED: "Order shipped", OUT_FOR_DELIVERY: "Order out for delivery", DELIVERED: "Order delivered", CANCELLED: "Order cancelled", PENDING: "Order pending", REFUND_REQUESTED: "Refund requested", REFUNDED: "Order refunded", FAILED: "Order payment failed" } as Record<OrderStatus,string>)[status] ?? "Order update"; }
function orderStatusNotificationBody(orderNumber: string, status: OrderStatus) { return ({ PROCESSING: `Order ${orderNumber} is now being processed.`, SHIPPED: `Order ${orderNumber} has shipped.`, OUT_FOR_DELIVERY: `Order ${orderNumber} is out for delivery.`, DELIVERED: `Order ${orderNumber} has been delivered.`, CANCELLED: `Order ${orderNumber} was cancelled.`, PENDING: `Order ${orderNumber} is pending.`, REFUND_REQUESTED: `A refund was requested for order ${orderNumber}.`, REFUNDED: `Order ${orderNumber} has been refunded.`, FAILED: `Payment for order ${orderNumber} failed.` } as Record<OrderStatus,string>)[status] ?? `Order ${orderNumber} was updated.`; }
export async function updateVendorOrderStatus(userId: string, vendorOrderId: string, nextStatus: OrderStatus) {
  const vendor = await prisma.vendorProfile.findUniqueOrThrow({ where: { userId } });
  const vendorOrder = await prisma.vendorOrder.findUnique({ where: { id: vendorOrderId } });
  if (!vendorOrder || vendorOrder.vendorId !== vendor.id) throw AppError.notFound("Order not found");
  if (!FORWARD_TRANSITIONS[vendorOrder.status].includes(nextStatus)) throw AppError.badRequest(`Can't move an order from ${vendorOrder.status} to ${nextStatus}`, "INVALID_STATUS_TRANSITION");
  const updated = await prisma.vendorOrder.update({ where: { id: vendorOrderId }, data: { status: nextStatus } });
  const order = await prisma.order.findUnique({ where: { id: vendorOrder.orderId }, select: { id: true, orderNumber: true, customerId: true } });
  if (order) {
    void createNotification(order.customerId, { title: orderStatusNotificationTitle(nextStatus), body: orderStatusNotificationBody(order.orderNumber, nextStatus), type: "ORDER", url: `/orders/${encodeURIComponent(order.orderNumber)}`, data: { type: `order.${nextStatus.toLowerCase()}`, orderNumber: order.orderNumber, status: nextStatus } }).catch((error) => logger.warn("Failed to create order status notification", { orderId: order.id, error }));
    const customer = await prisma.user.findUnique({ where: { id: order.customerId }, select: { email: true } });
    if (customer && ["PROCESSING", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"].includes(nextStatus)) void sendEmail({ to: customer.email, ...orderStatusUpdateEmail(order.orderNumber, nextStatus as "PROCESSING" | "SHIPPED" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED") }).catch((error) => logger.warn("Failed to send order status email", { orderId: order.id, status: nextStatus, error }));
  }
  return updated;
}

export async function refundOrder(orderId: string, adminId: string) { const order = await prisma.order.findUnique({ where: { id: orderId }, include: { vendorOrders: { include: { items: true } } } }); if (!order) throw AppError.notFound("Order not found"); if (order.paymentStatus !== "PAID") throw AppError.badRequest("Only paid orders can be refunded", "ORDER_NOT_PAID"); await refundTransaction(order.paymentReference, Number(order.totalAmount)); await prisma.$transaction(async (tx) => { await tx.order.update({ where: { id: order.id }, data: { paymentStatus: "REFUNDED" } }); await tx.vendorOrder.updateMany({ where: { orderId: order.id }, data: { status: "REFUNDED" } }); for (const vendorOrder of order.vendorOrders) for (const item of vendorOrder.items) await tx.product.update({ where: { id: item.productId }, data: { stock: { increment: item.quantity } } }); }); void reversePurchase(order.id).catch(() => undefined); const customer = await prisma.user.findUnique({ where: { id: order.customerId } }); if (customer) {
    void sendEmail({ to: customer.email, ...orderRefundedEmail(order.orderNumber) });
    void createNotification(order.customerId, { title: "Order refunded", body: `Order ${order.orderNumber} has been refunded.`, type: "ORDER", url: `/orders/${encodeURIComponent(order.orderNumber)}`, data: { type: "order.refunded", orderNumber: order.orderNumber, status: "REFUNDED" } }).catch((error) => logger.warn("Failed to create refund notification", { orderId: order.id, error }));
  } await recordAudit({ actorId: adminId, action: "ORDER_REFUNDED", targetType: "Order", targetId: order.id }); return prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { vendorOrders: { include: { items: true } } } }); }
export async function adminListOrders(page: number, limit: number, paymentStatus?: string) { const where = paymentStatus ? { paymentStatus: paymentStatus as never } : {}; const [items, total] = await prisma.$transaction([prisma.order.findMany({ where, include: { customer: { select: { firstName: true, lastName: true, email: true } }, vendorOrders: true }, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit }), prisma.order.count({ where })]); return { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } }; }
