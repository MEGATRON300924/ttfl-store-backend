import test from "node:test";
import assert from "node:assert/strict";
import { offerState, toKobo } from "../src/modules/offers/offers.rules";

const now = new Date("2026-01-02T00:00:00Z");
const past = new Date("2026-01-01T00:00:00Z");
const future = new Date("2026-01-03T00:00:00Z");

test("open offers expire", () => {
  assert.equal(offerState({ status: "ACCEPTED", expiresAt: past, orderId: null }, now), "EXPIRED");
  assert.equal(offerState({ status: "PENDING", expiresAt: future, orderId: null }, now), "PENDING");
  assert.equal(offerState({ status: "DECLINED", expiresAt: past, orderId: null }, now), "DECLINED");
});

test("linked orders decide paid and payment started", () => {
  assert.equal(offerState({ status: "ACCEPTED", expiresAt: past, orderId: "o", orderPaymentStatus: "PAID" }, now), "PAID");
  assert.equal(offerState({ status: "ACCEPTED", expiresAt: past, orderId: "o", orderPaymentStatus: "PENDING" }, now), "PAYMENT_STARTED");
});

test("prices compare in kobo", () => {
  assert.equal(toKobo(8777.77), 877777);
});
