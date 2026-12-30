import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  handleConfirmedOnchainPayment,
  type OrchestrationDeps,
  type PaymentOrderRow,
  resolvePayingOrder,
} from "./payment-orchestration.ts";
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
    payerPhone: "2348031234567",
    meterType: "prepaid",
    providerRequestId: null,
    ...overrides,
  };
}

Deno.test("handleConfirmedOnchainPayment: marks funded BEFORE calling VTpass, in that order, every time", async () => {
  const order = quoteOrder();
  const orderRef = crypto.getRandomValues(new Uint8Array(32));
  const callLog: string[] = [];

  const deps: OrchestrationDeps = {
    querySettlement: () => Promise.reject(new Error("must not be called")),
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
    querySettlement: () => Promise.reject(new Error("must not be called")),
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
    querySettlement: () => Promise.reject(new Error("must not be called")),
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
    querySettlement: () => Promise.reject(new Error("must not be called")),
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

/** An in-memory order whose transitions behave like the real store's. */
function tracked(order: PaymentOrderRow, overrides: Partial<OrchestrationDeps> = {}) {
  const log: string[] = [];
  const move = (from: string, to: PaymentOrderRow["status"]) => {
    if (order.status !== from) return Promise.reject(new OrderRaceError(order.id, to));
    order.status = to;
    log.push(to);
    return Promise.resolve();
  };
  const deps: OrchestrationDeps = {
    getOrderByOrderRefHex: () => Promise.resolve({ ...order }),
    markOrderFunded: () => move("quote", "funded"),
    markOrderPaying: (_id, requestId) => {
      order.providerRequestId = requestId;
      return move("funded", "paying");
    },
    payViaVtpass: () => Promise.reject(new Error("must not be called")),
    querySettlement: () => Promise.reject(new Error("must not be called")),
    markOrderPaid: () => move("paying", "paid"),
    markOrderFailed: () => move("paying", "failed"),
    ...overrides,
  };
  return { deps, log, order };
}
const anyEvent = () => makeEvent(crypto.getRandomValues(new Uint8Array(32)));

Deno.test("an unclear answer or a crash leaves the order in paying, never failed", async () => {
  for (
    const payViaVtpass of [
      () => Promise.resolve({ pending: "timeout" }),
      () => Promise.reject(new Error("network timeout")),
    ]
  ) {
    const w = tracked(quoteOrder(), { payViaVtpass });
    const result = await handleConfirmedOnchainPayment(anyEvent(), "tx", w.deps);
    assertEquals(w.log, ["funded", "paying"]);
    assert(!result.ok && result.pending && !result.recordedFailure);
  }
});

Deno.test("the purchase id is saved before the biller is called, and is the one it is called with", async () => {
  let paidWith: string | null = null;
  const w = tracked(quoteOrder(), {
    payViaVtpass: (o) => {
      assertEquals(w.order.status, "paying");
      assertEquals(o.providerRequestId, w.order.providerRequestId);
      paidWith = o.providerRequestId;
      return Promise.resolve({ providerRef: "p", receipt: {} });
    },
  });
  await handleConfirmedOnchainPayment(anyEvent(), "tx", w.deps);
  assert(paidWith);
  assertEquals(w.order.status, "paid");
});

Deno.test("resolvePayingOrder: records a clear answer, keeps waiting on an unclear one, never buys", async () => {
  const cases = [
    [{ providerRef: "p", receipt: {} }, "paid"],
    [{ error: "refused" }, "failed"],
    [{ pending: "still processing" }, "paying"],
  ] as const;
  for (const [answer, status] of cases) {
    const asked: Array<string | null> = [];
    const w = tracked(quoteOrder({ status: "paying", providerRequestId: "req-1" }), {
      querySettlement: (o) => {
        asked.push(o.providerRequestId);
        return Promise.resolve(answer);
      },
    });
    await resolvePayingOrder({ ...w.order }, w.deps);
    assertEquals([w.order.status, asked], [status, ["req-1"]]);
  }
});

Deno.test("resolvePayingOrder: does nothing without a purchase id, or once the order has moved on", async () => {
  for (const o of [quoteOrder({ status: "paying" }), quoteOrder({ status: "paid", providerRequestId: "r" })]) {
    const w = tracked(o);
    const result = await resolvePayingOrder({ ...o }, w.deps);
    assertEquals([result.ok, w.log], [false, []]);
  }
});

Deno.test("handleConfirmedOnchainPayment: a VTpass failure marks the order failed, not paid", async () => {
  const order = quoteOrder();
  const deps: OrchestrationDeps = {
    querySettlement: () => Promise.reject(new Error("must not be called")),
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
        querySettlement: () => Promise.reject(new Error("must not be called")),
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
