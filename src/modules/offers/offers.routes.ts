import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "@/middleware/error-handler";
import { requireAuth, requireRole } from "@/middleware/auth";
import * as service from "./offers.service";

export const offersRouter = Router();

const price = z.number().finite().positive().max(100_000_000).refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "Use at most 2 decimal places");
const createSchema = z.object({ productId: z.string().uuid(), price, quantity: z.number().int().min(1).max(10).default(1), variantKey: z.string().min(1).max(500).optional() });
const respondSchema = z.object({ action: z.enum(["accept", "decline", "counter"]), price: price.optional() })
  .refine((value) => value.action !== "counter" || value.price !== undefined, "Enter a counter price");
const settingSchema = z.object({ enabled: z.boolean(), minPrice: price });

offersRouter.get("/product/:productId", asyncHandler(async (req, res) => res.json(await service.productOfferStatus(req.params.productId))));

const buyer = [requireAuth, requireRole("CUSTOMER")] as const;
offersRouter.get("/mine", ...buyer, asyncHandler(async (req, res) => res.json({ offers: await service.listMine(req.user!.sub) })));
offersRouter.post("/", ...buyer, asyncHandler(async (req, res) => res.status(201).json(await service.createOffer(req.user!.sub, createSchema.parse(req.body)))));
offersRouter.post("/:id/respond", ...buyer, asyncHandler(async (req, res) => { await service.buyerRespond(req.user!.sub, req.params.id, respondSchema.parse(req.body)); res.json({ ok: true }); }));
offersRouter.post("/:id/cancel", ...buyer, asyncHandler(async (req, res) => { await service.cancelOffer(req.user!.sub, req.params.id); res.json({ ok: true }); }));

const seller = [requireAuth, requireRole("VENDOR")] as const;
offersRouter.get("/vendor", ...seller, asyncHandler(async (req, res) => res.json({ offers: await service.listForVendor(req.user!.sub) })));
offersRouter.get("/vendor/products", ...seller, asyncHandler(async (req, res) => res.json({ products: await service.listVendorSettings(req.user!.sub) })));
offersRouter.put("/vendor/products/:productId", ...seller, asyncHandler(async (req, res) => { await service.saveVendorSetting(req.user!.sub, req.params.productId, settingSchema.parse(req.body)); res.json({ ok: true }); }));
offersRouter.post("/vendor/:id/respond", ...seller, asyncHandler(async (req, res) => { await service.sellerRespond(req.user!.sub, req.params.id, respondSchema.parse(req.body)); res.json({ ok: true }); }));
