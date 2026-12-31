import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import {
  checkPaymentForOrder,
  type CheckableOrder,
  LATE_PAYMENT_GRACE_SECONDS,
  LATE_PAYMENT_REASON,
} from "./payment-check.ts";
import type { OnchainPayment } from "./payment-event-indexer.ts";

const EXPIRES = "2026-11-11T10:10:00.000Z";
const DEADLINE = Date.parse(EXPIRES) + LATE_PAYMENT_GRACE_SECONDS * 1000;

const ORDER: CheckableOrder = {
  orderRefHex: "11".repeat(32),
  onchainBillerId: "ikeja_electric",
  stellarAddress: "GPAYER",
  assetCode: "USDC",
  assetAmountStroops: 100n,
  expiresAt: EXPIRES,
};

function payment(overrides: Partial<OnchainPayment> = {}): OnchainPayment {
  return {
    payer: "GPAYER",
    billerId: "ikeja_electric",
    orderRef: new Uint8Array(32).fill(0x11),
    amountStroops: 100n,
    token: "CUSDC",
    txHash: "ab".repeat(32),
    ledgerClosedAt: new Date("2026-11-11T10:05:00.000Z"),
    ...overrides,
  };
}

Deno.test("checkPaymentForOrder: an exact or larger timely payment settles", () => {
  assertEquals(checkPaymentForOrder(ORDER, payment(), "CUSDC"), { outcome: "settle" });
  assertEquals(checkPaymentForOrder(ORDER, payment({ amountStroops: 101n }), "CUSDC"), { outcome: "settle" });
});

Deno.test("checkPaymentForOrder: each mismatch is rejected with its own code", () => {
  const cases: Array<[Partial<OnchainPayment>, string]> = [
    [{ orderRef: new Uint8Array(32).fill(0x22) }, "order_ref_mismatch"],
    [{ billerId: "mtn" }, "biller_mismatch"],
    [{ payer: "GOTHER" }, "payer_mismatch"],
    [{ token: "CWORTHLESS" }, "asset_mismatch"],
    [{ amountStroops: 99n }, "underpaid"],
  ];
  for (const [patch, code] of cases) {
    const result = checkPaymentForOrder(ORDER, payment(patch), "CUSDC");
    assertEquals(result.outcome === "reject" ? result.code : result.outcome, code as string);
  }
});

Deno.test("checkPaymentForOrder: the grace boundary is inclusive, one second later is a refund", () => {
  assertEquals(checkPaymentForOrder(ORDER, payment({ ledgerClosedAt: new Date(DEADLINE) }), "CUSDC").outcome, "settle");
  assertEquals(checkPaymentForOrder(ORDER, payment({ ledgerClosedAt: new Date(DEADLINE + 1000) }), "CUSDC"), {
    outcome: "refund",
    reason: LATE_PAYMENT_REASON,
  });
});

Deno.test("checkPaymentForOrder: a late AND underpaid payment is rejected, not turned into a refund", () => {
  const late = payment({ amountStroops: 1n, ledgerClosedAt: new Date(DEADLINE + 1000) });
  assertEquals(checkPaymentForOrder(ORDER, late, "CUSDC").outcome, "reject");
});

Deno.test("checkPaymentForOrder: an unreadable time throws instead of counting as on time", () => {
  assertThrows(() => checkPaymentForOrder(ORDER, payment({ ledgerClosedAt: new Date(NaN) }), "CUSDC"));
  assertThrows(() => checkPaymentForOrder({ ...ORDER, expiresAt: "nonsense" }, payment(), "CUSDC"));
});
