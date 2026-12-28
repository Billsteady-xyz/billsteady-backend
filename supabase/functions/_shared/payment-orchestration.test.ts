import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { handleConfirmedOnchainPayment, type OrchestrationDeps, type PaymentOrderRow } from "./payment-orchestration.ts";
import { OrderRaceError } from "./errors.ts";
import type { BillPaidEvent } from "./payment-event-indexer.ts";

function makeEvent(orderRef: Uint8Array): BillPaidEvent {
  return {
    payer: "GPAYER",
    billerId: "ikeja-electric",
    orderRef,
    amountStroops: 246000000n,
    token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  };
}

function quoteOrder(overrides: Partial<PaymentOrderRow> = {}): PaymentOrderRow {
  return {
    id: "order-1",
    status: "quote",
    userId: "user-1",
    billerId: "ikeja-electric",
    billerName: "Ikeja Electric",
    customerRef: "04521",
    amountKobo: 1850000,
    assetCode: "USDC",
    assetAmountStroops: 12_333_334n,
    onchainTxHash: null,
    ...overrides,
  };
}

Deno.test("handleConfirmedOnchainPayment: marks funded BEFORE calling VTpass, in that order, every time", async () => {
  const order = quoteOrder();
  const orderRef = crypto.getRandomValues(new Uint8Array(32));
  const callLog: string[] = [];

  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: async () => order,
    markOrderFunded: async (id, tx) => {
      callLog.push(`markOrderFunded(${id}, ${tx})`);
      order.status = "funded";
    },
    markOrderPaying: async (id) => {
      callLog.push(`markOrderPaying(${id})`);
      order.status = "paying";
    },
    payViaVtpass: async (o) => {
      callLog.push(`payViaVtpass(${o.id})`);
      return { providerRef: "vtpass-ref-1", receipt: { ok: true } };
    },
    markOrderPaid: async (id) => {
      callLog.push(`markOrderPaid(${id})`);
    },
    markOrderFailed: async () => {
      callLog.push("markOrderFailed");
    },
  };

  const result = await handleConfirmedOnchainPayment(makeEvent(orderRef), "tx-hash-abc", deps);

  assert(result.ok, `expected success, got: ${JSON.stringify(result)}`);
  assertEquals(callLog, [
    "markOrderFunded(order-1, tx-hash-abc)",
    "markOrderPaying(order-1)",
    "payViaVtpass(order-1)",
    "markOrderPaid(order-1)",
  ]);
  // The specific, load-bearing assertion: funded strictly precedes VTpass.
  assert(callLog.indexOf("markOrderFunded(order-1, tx-hash-abc)") < callLog.indexOf("payViaVtpass(order-1)"));
});

Deno.test("handleConfirmedOnchainPayment: no matching order means VTpass is never called", async () => {
  let vtpassCalled = false;
  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: async () => null,
    markOrderFunded: async () => {},
    markOrderPaying: async () => {},
    payViaVtpass: async () => {
      vtpassCalled = true;
      return { providerRef: "x", receipt: {} };
    },
    markOrderPaid: async () => {},
    markOrderFailed: async () => {},
  };

  const result = await handleConfirmedOnchainPayment(makeEvent(crypto.getRandomValues(new Uint8Array(32))), "tx", deps);
  assertEquals(result.ok, false);
  assertEquals(vtpassCalled, false);
});

Deno.test("handleConfirmedOnchainPayment: an already-funded order resumes settlement instead of staying stuck", async () => {
  // A crash between markOrderFunded and settlement leaves the row "funded".
  // A redelivered event (client retry / RPC re-poll) must resume from here -
  // the one rule is that once funds land, we settle or refund.
  const order = quoteOrder({ status: "funded", onchainTxHash: "tx" });
  let markFundedCalled = false;
  const callLog: string[] = [];

  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: async () => order,
    markOrderFunded: async () => {
      markFundedCalled = true;
    },
    markOrderPaying: async () => {
      callLog.push("markOrderPaying");
      order.status = "paying";
    },
    payViaVtpass: async () => {
      callLog.push("payViaVtpass");
      return { providerRef: "x", receipt: {} };
    },
    markOrderPaid: async () => {
      callLog.push("markOrderPaid");
    },
    markOrderFailed: async () => {},
  };

  const result = await handleConfirmedOnchainPayment(makeEvent(crypto.getRandomValues(new Uint8Array(32))), "tx", deps);
  assertEquals(result.ok, true);
  assertEquals(markFundedCalled, false, "resume must not re-run quote->funded (already funded)");
  assertEquals(callLog, ["markOrderPaying", "payViaVtpass", "markOrderPaid"]);
});

Deno.test("handleConfirmedOnchainPayment: an order past funded never calls VTpass again", async () => {
  const order = quoteOrder({ status: "paid" });
  let vtpassCalled = false;
  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: async () => order,
    markOrderFunded: async () => {},
    markOrderPaying: async () => {},
    payViaVtpass: async () => {
      vtpassCalled = true;
      return { providerRef: "x", receipt: {} };
    },
    markOrderPaid: async () => {},
    markOrderFailed: async () => {},
  };

  const result = await handleConfirmedOnchainPayment(makeEvent(crypto.getRandomValues(new Uint8Array(32))), "tx", deps);
  assertEquals(result.ok, false);
  assertEquals(vtpassCalled, false, "a settled order must never be settled twice");
});

Deno.test("handleConfirmedOnchainPayment: a thrown VTpass error marks the order failed, not stuck in paying", async () => {
  const order = quoteOrder();
  let failedReason = "";
  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: async () => order,
    markOrderFunded: async () => {
      order.status = "funded";
    },
    markOrderPaying: async () => {
      order.status = "paying";
    },
    payViaVtpass: async () => {
      throw new Error("network timeout");
    },
    markOrderPaid: async () => {
      throw new Error("must not be called");
    },
    markOrderFailed: async (_id, reason) => {
      failedReason = reason;
    },
  };

  const result = await handleConfirmedOnchainPayment(makeEvent(crypto.getRandomValues(new Uint8Array(32))), "tx", deps);
  assertEquals(result.ok, false);
  assertEquals(failedReason, "network timeout");
});

Deno.test("handleConfirmedOnchainPayment: a VTpass failure marks the order failed, not paid", async () => {
  const order = quoteOrder();
  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: async () => order,
    markOrderFunded: async () => {
      order.status = "funded";
    },
    markOrderPaying: async () => {
      order.status = "paying";
    },
    payViaVtpass: async () => ({ error: "biller rejected the customer reference" }),
    markOrderPaid: async () => {
      throw new Error("must not be called on failure");
    },
    markOrderFailed: async (id, reason) => {
      assertEquals(id, order.id);
      assertEquals(reason, "biller rejected the customer reference");
    },
  };

  const result = await handleConfirmedOnchainPayment(makeEvent(crypto.getRandomValues(new Uint8Array(32))), "tx", deps);
  assertEquals(result.ok, false);
});

Deno.test("handleConfirmedOnchainPayment: an order funded by one payment is never moved by another", async () => {
  // Late payment B must not fail an order that timely payment A funded, and
  // a timely B must not settle an order whose recorded payment A was late.
  for (const onchainTxHash of ["tx-a", null]) {
    for (const refundReason of ["late", undefined]) {
      const touched: string[] = [];
      const touch = (name: string) => () => {
        touched.push(name);
        return Promise.resolve();
      };
      const deps: OrchestrationDeps = {
        getOrderByOrderRefHex: () => Promise.resolve(quoteOrder({ status: "funded", onchainTxHash })),
        markOrderFunded: touch("funded"),
        markOrderPaying: touch("paying"),
        payViaVtpass: () => {
          touched.push("biller");
          return Promise.resolve({ error: "x" });
        },
        markOrderPaid: touch("paid"),
        markOrderFailed: touch("failed"),
      };
      await assertRejects(
        () => handleConfirmedOnchainPayment(makeEvent(new Uint8Array(32)), "tx-b", deps, { refundReason }),
        OrderRaceError,
      );
      assertEquals(touched, []);
    }
  }
});
