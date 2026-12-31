import { assert, assertEquals } from "jsr:@std/assert@1";
import type { PaymentOrder } from "./api-handler.ts";
import { OrderRaceError } from "./errors.ts";
import type { OnchainPayment } from "./payment-event-indexer.ts";
import type { SettlementResult } from "./payment-orchestration.ts";
import { LATE_PAYMENT_REASON } from "./payment-check.ts";
import { type PaymentFinding, reconcilePayments, type ReconcileDeps, type ScanGap } from "./reconcile.ts";
import { type BillPaidPage, OnchainVerificationError } from "./stellar-rpc.ts";

const PAYER = "GPAYER";
const NOW = new Date("2026-11-11T12:00:00.000Z");
const ref = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const tx = (n: number) => (0xa0 + n).toString(16).repeat(32);

function order(n: number, overrides: Partial<PaymentOrder> = {}): PaymentOrder {
  return {
    id: `order-${n}`,
    status: "quote",
    billerServiceId: "mtn",
    onchainBillerId: "mtn",
    billerName: "MTN airtime",
    customerRef: "0801",
    amountKobo: 100000,
    assetCode: "XLM",
    assetAmountStroops: 100n,
    rateNgnPerAsset: 300,
    orderRefHex: ref(n),
    stellarAddress: PAYER,
    onchainTxHash: null,
    providerRef: null,
    failureReason: null,
    payerPhone: "2348031234567",
    meterType: null,
    token: null,
    units: null,
    refundTxHashes: [],
    createdAt: "2026-11-11T10:00:00.000Z",
    expiresAt: "2026-11-11T10:10:00.000Z",
    ...overrides,
  };
}

function paid(n: number, txN = n, overrides: Partial<OnchainPayment> = {}): OnchainPayment {
  return {
    payer: PAYER,
    billerId: "mtn",
    orderRef: new Uint8Array(32).fill(n),
    amountStroops: 100n,
    token: "CXLM",
    txHash: tx(txN),
    ledgerClosedAt: new Date("2026-11-11T10:05:00.000Z"),
    ...overrides,
  };
}

interface World {
  orders: PaymentOrder[];
  /** One page holding these. For more than one page, use `pages`. */
  payments?: OnchainPayment[];
  pages?: Array<Partial<BillPaidPage> | Error>;
  onRpc?: Map<string, OnchainPayment | Error>;
  /** What the biller says about a purchase already made. */
  answers?: Map<string, SettlementResult>;
  stuck?: Array<{ id: string; updatedAt: string; onchainTxHash: string | null }>;
}

function world(w: World) {
  const billerCalls: string[] = [];
  const findings = new Map<string, PaymentFinding>();
  const gaps: ScanGap[] = [];
  const cursor = { saved: null as string | null, loads: 0 };
  const find = (id: string) => w.orders.find((o) => o.id === id)!;
  // Mirrors the real store: a conditional UPDATE that loses throws.
  const move = (id: string, from: string, to: PaymentOrder["status"], patch: Partial<PaymentOrder> = {}) => {
    const o = find(id);
    if (o.status !== from) return Promise.reject(new OrderRaceError(id, to));
    Object.assign(o, { status: to, ...patch });
    return Promise.resolve();
  };
  const deps: ReconcileDeps = {
    now: () => NOW,
    timeBudgetMs: 60_000,
    expectedTokenAddress: (asset) => (asset === "XLM" ? "CXLM" : "CUSDC"),
    loadCursor: () => {
      cursor.loads++;
      return Promise.resolve(cursor.saved);
    },
    saveCursor: (c) => {
      cursor.saved = c;
      return Promise.resolve();
    },
    // Pages are numbered from 1; a saved cursor "p2" resumes at page 3.
    async *scanPages(from) {
      const pages = w.pages ?? [{ payments: w.payments ?? [] }];
      for (let i = from ? Number(from.slice(1)) : 0; i < pages.length; i++) {
        const page = pages[i];
        if (page instanceof Error) throw page;
        yield {
          payments: [],
          malformed: null,
          resumeCursor: `p${i + 1}`,
          fromLedger: 1,
          tip: 2,
          atTip: i === pages.length - 1,
          missedLedgers: null,
          ...page,
        };
      }
    },
    getOrdersByRefs: (refs) =>
      Promise.resolve(w.orders.filter((o) => refs.includes(o.orderRefHex)).map((o) => ({ ...o }))),
    listFundedOrders: () => Promise.resolve(w.orders.filter((o) => o.status === "funded").map((o) => ({ ...o }))),
    recordFinding: (f) => {
      const key = `${f.orderId}/${f.txHash}/${f.kind}/${f.token}`;
      if (!findings.has(key)) findings.set(key, f);
      return Promise.resolve();
    },
    hasFinding: (orderId, hash) =>
      Promise.resolve([...findings.values()].some((f) => f.orderId === orderId && f.txHash === hash)),
    recordScanGap: (g) => {
      gaps.push(g);
      return Promise.resolve();
    },
    countOpenIssues: () =>
      Promise.resolve(gaps.length + findings.size + w.orders.filter((o) => o.status === "failed").length + (w.stuck?.length ?? 0)),
    listStuckPaying: () => Promise.resolve(w.stuck ?? []),
    listPayingOrders: () =>
      Promise.resolve(
        w.orders.filter((o) => o.status === "paying").map((o) => ({
          ...o,
          userId: "u",
          billerId: o.billerServiceId,
          providerRequestId: `req-${o.id}`,
        })),
      ),
    verifyOnchainPayment: (hash) => {
      const hit = w.onRpc?.get(hash);
      if (!hit) return Promise.reject(new OnchainVerificationError("transaction not found on-chain", "tx_not_found"));
      return hit instanceof Error ? Promise.reject(hit) : Promise.resolve(hit);
    },
    orchestration: {
      getOrderByOrderRefHex: (hex) => {
        const o = w.orders.find((x) => x.orderRefHex === hex);
        return Promise.resolve(o ? { ...o, userId: "u", billerId: o.billerServiceId, providerRequestId: `req-${o.id}` } : null);
      },
      markOrderFunded: (id, hash) => move(id, "quote", "funded", { onchainTxHash: hash }),
      markOrderPaying: (id) => move(id, "funded", "paying"),
      payViaVtpass: (o) => {
        billerCalls.push(o.id);
        return Promise.resolve({ providerRef: "p", receipt: {} });
      },
      querySettlement: (o) => Promise.resolve(w.answers?.get(o.id) ?? { pending: "no answer" }),
      markOrderPaid: (id) => move(id, "paying", "paid"),
      markOrderFailed: (id, reason) => move(id, "paying", "failed", { failureReason: reason }),
    },
  };
  return { deps, billerCalls, find, findings, cursor, gaps };
}

Deno.test("reconcile: a paid quote nobody confirmed is settled, with its tx hash recorded", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1)] });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "paid");
  assertEquals(w.find("order-1").onchainTxHash, tx(1));
  assertEquals(summary.settled, 1);
  assertEquals(summary.status, "clean");
  assertEquals(summary.openIssues, 0);
  assertEquals(summary.needsOperator, []);
});

Deno.test("reconcile: running again, or twice at once, never pays the biller twice", async () => {
  const w = world({ orders: [order(1), order(2)], payments: [paid(1), paid(2)] });
  const [a, b] = await Promise.all([reconcilePayments(w.deps), reconcilePayments(w.deps)]);
  await reconcilePayments(w.deps);
  assertEquals(w.billerCalls.toSorted(), ["order-1", "order-2"]);
  assertEquals(a.settled + b.settled, 2);
  assertEquals(a.errors.concat(b.errors), []);
});

Deno.test("reconcile: one transaction paying several orders settles each of them", async () => {
  const w = world({ orders: [order(1), order(2)], payments: [paid(1, 7), paid(2, 7)] });
  await reconcilePayments(w.deps);
  assertEquals([w.find("order-1").status, w.find("order-2").status], ["paid", "paid"]);
  assertEquals(w.find("order-2").onchainTxHash, tx(7));
});

Deno.test("reconcile: a payment after expiry + grace is recorded as refund owed, biller never called", async () => {
  const w = world({
    orders: [order(1)],
    payments: [paid(1, 1, { ledgerClosedAt: new Date("2026-11-11T10:15:01.000Z") })],
  });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "failed");
  assertEquals(w.find("order-1").failureReason, LATE_PAYMENT_REASON);
  assertEquals(w.find("order-1").onchainTxHash, tx(1));
  assertEquals(w.billerCalls, []);
  assertEquals(summary.refundOwed, 1);
});

Deno.test("reconcile: underpaid, wrong-biller and wrong-token payments change nothing and are reported", async () => {
  for (const [patch, code] of [
    [{ amountStroops: 99n }, "underpaid"],
    [{ billerId: "dstv" }, "biller_mismatch"],
    [{ token: "CJUNK" }, "asset_mismatch"],
  ] as Array<[Partial<OnchainPayment>, string]>) {
    const w = world({ orders: [order(1)], payments: [paid(1, 1, patch)] });
    const summary = await reconcilePayments(w.deps);
    assertEquals(w.find("order-1").status, "quote");
    assertEquals(w.billerCalls, []);
    assertEquals(summary.needsOperator.map((i) => [i.kind, i.detail]), [["rejected_payment", code]]);
  }
});

Deno.test("reconcile: a stranger reusing a public order_ref neither blocks the real payment nor raises an alert", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1, 1, { payer: "GSTRANGER" }), paid(1, 2)] });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "paid");
  assertEquals(w.find("order-1").onchainTxHash, tx(2));
  assertEquals(summary.foreignPayments, 1);
  assertEquals(summary.needsOperator, []);
});

Deno.test("reconcile: a second payment for the same order is reported, not settled again", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1, 1), paid(1, 2)] });
  const first = await reconcilePayments(w.deps);
  w.cursor.saved = null; // as if an operator asked for a rescan
  const second = await reconcilePayments(w.deps);
  assertEquals(w.findings.size, 1);
  for (const s of [first, second]) {
    assertEquals(s.needsOperator.map((i) => [i.kind, i.txHash]), [["duplicate_payment", tx(2)]]);
  }
  assertEquals(w.billerCalls, ["order-1"]);
});

Deno.test("reconcile: the same order paid twice inside one transaction is ambiguous, as in the API", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1, 1), paid(1, 1)] });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "quote");
  assertEquals(summary.needsOperator.map((i) => i.kind), ["ambiguous_payment"]);
});

Deno.test("reconcile: resumes a funded order from its recorded transaction", async () => {
  const w = world({
    orders: [order(1, { status: "funded", onchainTxHash: tx(1) })],
    onRpc: new Map([[tx(1), paid(1)]]),
  });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "paid");
  assertEquals(summary.settled, 1);
});

Deno.test("reconcile: a funded order that was paid late is refunded on resume, not settled", async () => {
  const w = world({
    orders: [order(1, { status: "funded", onchainTxHash: tx(1) })],
    onRpc: new Map([[tx(1), paid(1, 1, { ledgerClosedAt: new Date("2026-11-11T11:00:00.000Z") })]]),
  });
  await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "failed");
  assertEquals(w.billerCalls, []);
});

Deno.test("reconcile: a funded order whose transaction left RPC history is reported, never settled blind", async () => {
  const w = world({ orders: [order(1, { status: "funded", onchainTxHash: tx(1) })] });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "funded");
  assertEquals(summary.needsOperator.map((i) => i.kind), ["unverifiable_funded"]);
});

Deno.test("reconcile: orders in paying take the biller's clear answer, and are never bought again", async () => {
  const w = world({
    orders: [1, 2, 3].map((n) => order(n, { status: "paying", onchainTxHash: tx(n) })),
    answers: new Map<string, SettlementResult>([
      ["order-1", { providerRef: "p", receipt: {} }],
      ["order-2", { error: "refused" }],
    ]),
  });
  const summary = await reconcilePayments(w.deps);
  assertEquals([1, 2, 3].map((n) => w.find(`order-${n}`).status), ["paid", "failed", "paying"]);
  assertEquals([summary.settled, summary.refundOwed, summary.awaitingBiller], [1, 1, 1]);
  assertEquals(w.billerCalls, []);
});

Deno.test("reconcile: a purchase with no clear answer counts as recorded, so the scan moves on", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1)] });
  w.deps.orchestration.payViaVtpass = () => Promise.resolve({ pending: "timeout" });
  const summary = await reconcilePayments(w.deps);
  assertEquals([w.find("order-1").status, summary.awaitingBiller, w.cursor.saved], ["paying", 1, "p1"]);
});

Deno.test("reconcile: orders stuck in paying are only reported", async () => {
  let cutoff: Date | null = null;
  const w = world({
    orders: [order(1, { status: "paying", onchainTxHash: tx(1) })],
    payments: [paid(1)],
    stuck: [{ id: "order-1", updatedAt: "2026-11-11T10:06:00Z", onchainTxHash: tx(1) }],
  });
  const list = w.deps.listStuckPaying;
  w.deps.listStuckPaying = (olderThan) => {
    cutoff = olderThan;
    return list(olderThan);
  };
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "paying");
  assertEquals(w.billerCalls, []);
  assertEquals(summary.needsOperator.map((i) => [i.kind, i.orderId]), [["stuck_paying", "order-1"]]);
  assertEquals(cutoff!, new Date("2026-11-11T11:50:00.000Z"));
});

Deno.test("reconcile: one order blowing up does not stop the others", async () => {
  const w = world({ orders: [order(1), order(2)], payments: [paid(1), paid(2)] });
  const real = w.deps.orchestration.markOrderFunded;
  w.deps.orchestration.markOrderFunded = (id, h) =>
    id === "order-1" ? Promise.reject(new Error("db down")) : real(id, h);
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.find("order-2").status, "paid");
  assertEquals(summary.status, "incomplete");
  assert(summary.errors[0].includes("order-1"));
});

Deno.test("reconcile: a scan that failed part way still handles what it saw, and the other phases", async () => {
  const w = world({
    orders: [order(1), order(2, { status: "funded", onchainTxHash: tx(2) })],
    pages: [{ payments: [paid(1)], atTip: false }, new Error("Stellar RPC getEvents returned HTTP 502")],
    onRpc: new Map([[tx(2), paid(2)]]),
  });
  const summary = await reconcilePayments(w.deps);
  assertEquals([w.find("order-1").status, w.find("order-2").status], ["paid", "paid"]);
  assertEquals(summary.status, "incomplete");
});

Deno.test("reconcile: events for unknown orders are counted, not errors", async () => {
  const summary = await reconcilePayments(world({ orders: [], payments: [paid(9)] }).deps);
  assertEquals(summary.unknownOrders, 1);
  assertEquals(summary.status, "clean");
});

Deno.test("reconcile: stops starting new settlements once its time budget is spent", async () => {
  const w = world({ orders: [order(1), order(2)], payments: [paid(1), paid(2)] });
  let t = NOW.getTime();
  w.deps.now = () => new Date(t);
  const pay = w.deps.orchestration.payViaVtpass;
  w.deps.orchestration.payViaVtpass = (o) => {
    t += 61_000;
    return pay(o);
  };
  const summary = await reconcilePayments(w.deps);
  assertEquals(summary.settled, 1);
  assertEquals(summary.deferred, 1);
  assertEquals(w.find("order-2").status, "quote");
});

Deno.test("reconcile: a late second payment cannot fail an order whose first payment was interrupted this run", async () => {
  const w = world({
    orders: [order(1)],
    payments: [paid(1, 1), paid(1, 2, { ledgerClosedAt: new Date("2026-11-11T11:00:00.000Z") })],
  });
  const real = w.deps.orchestration.markOrderPaying;
  let crashes = 1;
  w.deps.orchestration.markOrderPaying = (id, r) => crashes-- > 0 ? Promise.reject(new Error("db down")) : real(id, r);
  await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "funded");
  assertEquals(w.find("order-1").onchainTxHash, tx(1));
  assertEquals(w.billerCalls, []);
});

Deno.test("reconcile: rejected, duplicate and ambiguous payments are recorded once, with what actually moved", async () => {
  const w = world({
    orders: [order(1), order(2), order(3)],
    payments: [paid(1, 1, { amountStroops: 7n }), paid(2, 2), paid(2, 3), paid(3, 4), paid(3, 4)],
  });
  const first = await reconcilePayments(w.deps);
  await reconcilePayments(w.deps);
  assertEquals([...w.findings.values()].map((f) => [f.kind, f.orderId, f.txHash, f.amountStroops, f.token, f.payer]), [
    ["rejected_payment", "order-1", tx(1), 7n, "CXLM", PAYER],
    ["duplicate_payment", "order-2", tx(3), 100n, "CXLM", PAYER],
    ["ambiguous_payment", "order-3", tx(4), 200n, "CXLM", PAYER],
  ]);
  assertEquals(first.status, "needs_person");
  assertEquals(first.openIssues, 3);
});

Deno.test("reconcile: old open issues keep a run from being clean even when it finds nothing new", async () => {
  const w = world({ orders: [order(1, { status: "failed", onchainTxHash: tx(1) })] });
  const summary = await reconcilePayments(w.deps);
  assertEquals([summary.status, summary.openIssues, summary.needsOperator.length], ["needs_person", 1, 0]);
});

Deno.test("reconcile: failing to record or count issues makes the run incomplete, never clean", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1, 1, { amountStroops: 7n })] });
  w.deps.recordFinding = () => Promise.reject(new Error("db down"));
  assertEquals((await reconcilePayments(w.deps)).status, "incomplete");

  const c = world({ orders: [] });
  c.deps.countOpenIssues = () => Promise.reject(new Error("db down"));
  const summary = await reconcilePayments(c.deps);
  assertEquals([summary.status, summary.openIssues], ["incomplete", null]);
});

Deno.test("reconcile: a stranger's payment is never recorded, or anyone could fill the table", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1, 1, { payer: "GSTRANGER" })] });
  await reconcilePayments(w.deps);
  assertEquals(w.findings.size, 0);
});

// --- progress across runs ---------------------------------------------------

Deno.test("reconcile: continues where the last run ended instead of rescanning", async () => {
  const w = world({ orders: [order(1), order(2)], pages: [{ payments: [paid(1)] }, { payments: [paid(2)] }] });
  assertEquals((await reconcilePayments(w.deps)).scan.payments, 2);
  assertEquals(w.cursor.saved, "p2");
  const second = await reconcilePayments(w.deps);
  assertEquals(second.scan.payments, 0);
});

Deno.test("reconcile: a flood of made-up payments delays a real one but cannot hide it forever", async () => {
  const spam = Array.from({ length: 5 }, (_, i) => ({ payments: [paid(50 + i, 5)] }));
  const w = world({ orders: [order(1)], pages: [...spam, { payments: [paid(1)] }] });
  let t = NOW.getTime();
  w.deps.now = () => new Date(t);
  const lookup = w.deps.getOrdersByRefs;
  w.deps.getOrdersByRefs = (refs) => {
    t += 25_000; // each page is slow: the 60 s budget covers three
    return lookup(refs);
  };
  const first = await reconcilePayments(w.deps);
  assertEquals([first.status, first.scan.reachedTip, w.cursor.saved], ["incomplete", false, "p3"]);
  assertEquals(w.find("order-1").status, "quote");
  let runs = 1;
  while (w.find("order-1").status !== "paid" && runs < 5) {
    await reconcilePayments(w.deps);
    runs++;
  }
  assertEquals(runs, 3);
});

Deno.test("reconcile: never moves past a page with an order it failed to handle, yet still helps later ones", async () => {
  const w = world({
    orders: [order(1), order(2), order(3)],
    pages: [{ payments: [paid(1)] }, { payments: [paid(2)] }, { payments: [paid(3)] }],
  });
  const real = w.deps.orchestration.markOrderFunded;
  w.deps.orchestration.markOrderFunded = (id, h) =>
    id === "order-2" ? Promise.reject(new Error("db down")) : real(id, h);
  await reconcilePayments(w.deps);
  assertEquals(w.cursor.saved, "p1");
  assertEquals(["order-1", "order-2", "order-3"].map((id) => w.find(id).status), ["paid", "quote", "paid"]);

  w.deps.orchestration.markOrderFunded = real;
  await reconcilePayments(w.deps);
  assertEquals(w.find("order-2").status, "paid");
  assertEquals(w.cursor.saved, "p3");
  assertEquals(w.billerCalls.length, 3);
});

Deno.test("reconcile: never moves past a page with deferred orders or an unrecorded finding", async () => {
  const deferred = world({ orders: [order(1), order(2)], payments: [paid(1), paid(2)] });
  let t = NOW.getTime();
  deferred.deps.now = () => new Date(t);
  deferred.deps.orchestration.payViaVtpass = () => {
    t += 61_000;
    return Promise.resolve({ providerRef: "p", receipt: {} });
  };
  await reconcilePayments(deferred.deps);
  assertEquals(deferred.cursor.saved, null);

  const unrecorded = world({ orders: [order(1)], payments: [paid(1, 1, { amountStroops: 7n })] });
  unrecorded.deps.recordFinding = () => Promise.reject(new Error("db down"));
  await reconcilePayments(unrecorded.deps);
  assertEquals(unrecorded.cursor.saved, null);
});

Deno.test("reconcile: a payment that lost a race to a different one is recorded before moving on", async () => {
  // The API records payment A between our read of the order and our update.
  const w = world({ orders: [order(1)], payments: [paid(1, 2)] });
  w.deps.orchestration.markOrderFunded = (id) => {
    Object.assign(w.find(id), { status: "paid", onchainTxHash: tx(1) });
    return Promise.reject(new OrderRaceError(id, "funded"));
  };
  await reconcilePayments(w.deps);
  assertEquals([...w.findings.values()].map((f) => [f.kind, f.txHash]), [["duplicate_payment", tx(2)]]);
  assertEquals(w.cursor.saved, "p1");
});

Deno.test("reconcile: after an interrupted payment, a second one waits and is then reported", async () => {
  const w = world({ orders: [order(1)], payments: [paid(1, 1), paid(1, 2)], onRpc: new Map([[tx(1), paid(1)]]) });
  const real = w.deps.orchestration.markOrderPaying;
  w.deps.orchestration.markOrderPaying = () => Promise.reject(new Error("db down"));
  await reconcilePayments(w.deps);
  assertEquals([w.cursor.saved, w.findings.size], [null, 0]);
  w.deps.orchestration.markOrderPaying = real;
  await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "paid");
  assertEquals([...w.findings.values()].map((f) => f.txHash), [tx(2)]);
});

Deno.test("reconcile: ledgers lost to RPC retention are an error, and do not stop progress", async () => {
  const w = world({ orders: [], pages: [{ missedLedgers: { from: 10, to: 20 } }] });
  const summary = await reconcilePayments(w.deps);
  assertEquals(summary.status, "incomplete");
  assert(summary.errors[0].includes("10") && summary.errors[0].includes("20"));
  assertEquals(w.cursor.saved, "p1");
  assertEquals(w.gaps, [{ kind: "missed_ledgers", fromLedger: 10, toLedger: 20, eventCount: null, txHashes: [] }]);
});

Deno.test("reconcile: funded orders are resumed even when the scan would use the whole budget", async () => {
  const w = world({
    orders: [order(1, { status: "funded", onchainTxHash: tx(1) })],
    pages: [{ payments: [paid(9)] }, {}],
    onRpc: new Map([[tx(1), paid(1)]]),
  });
  let t = NOW.getTime();
  w.deps.now = () => new Date(t);
  w.deps.getOrdersByRefs = () => {
    t += 120_000;
    return Promise.resolve([]);
  };
  await reconcilePayments(w.deps);
  assertEquals(w.find("order-1").status, "paid");
});

Deno.test("reconcile: a payment with a finding is never settled later, open or resolved", async () => {
  // e.g. a wrong token address in the config, corrected between two runs.
  // The operator may already have refunded it.
  const w = world({ orders: [order(1)], payments: [paid(1)] });
  const good = w.deps.expectedTokenAddress;
  w.deps.expectedTokenAddress = () => "CWRONG";
  await reconcilePayments(w.deps);
  assertEquals([...w.findings.values()].map((f) => f.kind), ["rejected_payment"]);

  w.deps.expectedTokenAddress = good;
  w.cursor.saved = null;
  const second = await reconcilePayments(w.deps);
  assertEquals([w.find("order-1").status, w.billerCalls.length, second.settled], ["quote", 0, 0]);
  assertEquals(w.cursor.saved, "p1");

  // Another, clean payment for the same order still goes through.
  const other = world({ orders: [order(1)], payments: [paid(1, 2)] });
  other.deps.hasFinding = (_id, hash) => Promise.resolve(hash === tx(1));
  await reconcilePayments(other.deps);
  assertEquals(other.find("order-1").status, "paid");
});

Deno.test("reconcile: a funded order whose payment has a finding is held and reported on every run", async () => {
  const w = world({
    orders: [order(1, { status: "funded", onchainTxHash: tx(1) })],
    onRpc: new Map([[tx(1), paid(1)]]),
  });
  w.deps.hasFinding = () => Promise.resolve(true);
  const summary = await reconcilePayments(w.deps);
  assertEquals([w.find("order-1").status, w.billerCalls.length, summary.status], ["funded", 0, "needs_person"]);
  assertEquals(summary.needsOperator.map((i) => i.kind), ["held_payment"]);
});

Deno.test("reconcile: unreadable events are recorded once per page, and do not hold the position", async () => {
  const malformed = { fromLedger: 5, toLedger: 7, count: 40, txHashes: ["x"] };
  const w = world({ orders: [], pages: [{ malformed }, {}] });
  const summary = await reconcilePayments(w.deps);
  assertEquals(w.gaps, [{ kind: "malformed_events", fromLedger: 5, toLedger: 7, eventCount: 40, txHashes: ["x"] }]);
  assertEquals([w.cursor.saved, summary.scan.malformed, summary.status], ["p2", 40, "needs_person"]);
});

Deno.test("reconcile: the position never passes a gap that could not be recorded", async () => {
  for (const page of [
    { missedLedgers: { from: 1, to: 2 } },
    { malformed: { fromLedger: 5, toLedger: 7, count: 1, txHashes: [] } },
  ]) {
    const w = world({ orders: [order(1)], pages: [{ ...page, payments: [paid(1)] }] });
    w.deps.recordScanGap = () => Promise.reject(new Error("db down"));
    assertEquals((await reconcilePayments(w.deps)).status, "incomplete");
    assertEquals(w.cursor.saved, null);
    assertEquals(w.find("order-1").status, "paid", "the rest of the page is still handled");
  }
});

Deno.test("reconcile: a stranger first in the same transaction does not hide the owner's payment", async () => {
  const stranger = paid(1, 1, { payer: "GSTRANGER", amountStroops: 1n });
  const w = world({ orders: [order(1)], payments: [stranger, paid(1, 1)] });
  await reconcilePayments(w.deps);
  assertEquals([...w.findings.values()].map((f) => [f.kind, f.payer, f.amountStroops]), [
    ["ambiguous_payment", PAYER, 100n],
  ]);
});

Deno.test("reconcile: amounts in different tokens are recorded separately, never added up", async () => {
  const w = world({
    orders: [order(1)],
    payments: [paid(1, 1), paid(1, 1, { token: "CUSDC", amountStroops: 5n }), paid(1, 1)],
  });
  await reconcilePayments(w.deps);
  assertEquals([...w.findings.values()].map((f) => [f.token, f.amountStroops]), [["CXLM", 200n], ["CUSDC", 5n]]);
});
