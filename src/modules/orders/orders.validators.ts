import { z } from "zod";

export const checkoutSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().min(1).max(50),
        variantKey: z.string().trim().min(1).max(500).optional(),
      })
    )
    .min(1, "Cart is empty"),
  offerId: z.string().uuid().optional(),
  couponCode: z.string().min(1).max(30).optional(),
  rewardPoints: z.number().int().min(0).max(1_000_000).optional(),
  adCampaignId: z.string().uuid().optional(),
  affiliateCode: z.string().trim().min(3).max(50).optional(),
  affiliateSessionId: z.string().trim().min(8).max(120).optional(),
  foodsDeliveryMethod: z.enum(["RESTAURANT", "TTFL"]).optional(),
  delivery: z.object({
    name: z.string().min(2).max(120),
    phone: z.string().min(7).max(20),
    line1: z.string().min(3).max(200),
    line2: z.string().max(200).optional(),
    city: z.string().min(2).max(80),
    state: z.string().min(2).max(80),
    area: z.string().trim().min(2).max(120).optional(),
    digitalPostcode: z.string().trim().min(3).max(32).optional(),
    country: z.string().min(2).max(80).default("Nigeria"),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
  }).superRefine((delivery, ctx) => {
    if ((delivery.latitude == null) !== (delivery.longitude == null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Provide both delivery coordinates together.", path: ["latitude"] });
    }
  }),
});

export const updateVendorOrderStatusSchema = z.object({
  status: z.enum([
    "PROCESSING",
    "SHIPPED",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
    "CANCELLED",
  ]),
});

export type CheckoutInput = z.infer<typeof checkoutSchema>;
