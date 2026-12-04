import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { Address, Keypair, nativeToScVal, xdr } from "npm:@stellar/stellar-sdk@13";
import { OnchainVerificationError, createOnchainVerifier } from "./stellar-rpc.ts";
import { orderRefToHex } from "./payment-event-indexer.ts";

const ROUTER = "CA5VHLWTG7UXT6MKYWRMAVXSQ3J4SQFBG2RQVBYUKBAPHUTO7XEPQMOA";
const RPC_URL = "https://rpc.example.test";
const TX_HASH = "ab".repeat(32);

const PAYER = Keypair.random().publicKey();
const ORDER_REF = new Uint8Array(32).fill(0x2a);
// stellar-sdk v13 (the backend's pinned version) cannot decode a C... string
// back to its 32-byte hash (no StrKey.decodeContractId) nor encode one via
// nativeToScVal("C...", { type: "address" }). Build the contract-address
// ScVal with Address.contract and read its string form - which is exactly
// what scValToNative returns on the decode side (see the probe), so this is
// what the real event's `token` field decodes to.
const TOKEN_BYTES = new Uint8Array(32).fill(0xab);
const TOKEN_ADDRESS = Address.contract(Buffer.from(TOKEN_BYTES));
const TOKEN = TOKEN_ADDRESS.toString();

function b64(value: xdr.ScVal): string {
  return value.toXDR("base64");
}

function addressScVal(address: string): xdr.ScVal {
  return nativeToScVal(address, { type: "address" });
}

function billPaidEvent(opts: {
  txHash?: string;
  contractId?: string;
  payer?: string;
  billerId?: string;
  amount?: bigint;
  orderRef?: Uint8Array;
} = {}): Record<string, unknown> {
  const data = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("order_ref"),
      val: nativeToScVal(opts.orderRef ?? ORDER_REF, { type: "bytes" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("amount"),
      val: nativeToScVal(opts.amount ?? 300n, { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("token"),
      val: TOKEN_ADDRESS.toScVal(),
    }),
  ]);

  return {
    type: "contract",
    ledger: 5676906,
    contractId: opts.contractId ?? ROUTER,
    txHash: opts.txHash ?? TX_HASH,
    topic: [
      b64(xdr.ScVal.scvSymbol("bill_paid")),
      b64(addressScVal(opts.payer ?? PAYER)),
      b64(xdr.ScVal.scvSymbol(opts.billerId ?? "IKEJA_ELECTRIC")),
    ],
    value: b64(data),
  };
}

interface RpcRequest {
  jsonrpc: string;
  id: number;
  method: string;
  params: Record<string, unknown>;
}

function fakeRpc(handlers: {
  getTransaction?: (params: Record<string, unknown>) => unknown;
  getEvents?: (params: Record<string, unknown>) => unknown;
}) {
  const calls: RpcRequest[] = [];

  // deno-lint-ignore require-await -- a fetch-shaped fake; the body is parsed synchronously
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as RpcRequest;
    calls.push(request);

    const handler = request.method === "getTransaction" ? handlers.getTransaction : handlers.getEvents;
    if (!handler) throw new Error(`unexpected RPC method ${request.method}`);

    const result = handler(request.params);
    if (result instanceof Error) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { message: result.message } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  return { fetchImpl, calls };
}

function verifierWith(handlers: Parameters<typeof fakeRpc>[0]) {
  const rpc = fakeRpc(handlers);
  return {
    ...rpc,
    verify: createOnchainVerifier({
      rpcUrl: RPC_URL,
      routerContractId: ROUTER,
      fetchImpl: rpc.fetchImpl,
    }),
  };
}

Deno.test("verifies a real soroban-encoded BillPaid event for the given tx", async () => {
  const { verify, calls } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 5676906 }),
    getEvents: () => ({ events: [billPaidEvent()] }),
  });

  const event = await verify(TX_HASH);
  assertEquals(event.payer, PAYER);
  assertEquals(event.billerId, "IKEJA_ELECTRIC");
  // scValToNative returns a Node Buffer here; compare the bytes, not the
  // container type.
  assertEquals(Array.from(event.orderRef), Array.from(ORDER_REF));
  assertEquals(event.amountStroops, 300n);
  assertEquals(event.token, TOKEN);

  assertEquals(calls[0].method, "getTransaction");
  assertEquals(calls[0].params.hash, TX_HASH);

  const eventParams = calls[1].params as {
    startLedger: number;
    endLedger?: number;
    filters: Array<{ contractIds: string[] }>;
  };
  assertEquals(eventParams.startLedger, 5676906);
  // Deliberately absent: the tx's ledger may be the latest ledger.
  assertEquals(eventParams.endLedger, undefined);
  assertEquals(eventParams.filters[0].contractIds, [ROUTER]);
});

Deno.test("normalizes an uppercase tx hash", async () => {
  const { verify, calls } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({ events: [billPaidEvent()] }),
  });
  await verify(TX_HASH.toUpperCase());
  assertEquals(calls[0].params.hash, TX_HASH);
});

Deno.test("a tx with more than one BillPaid event (a batched pay) is rejected as ambiguous", async () => {
  // One Stellar transaction can hold many operations, so a batched pay(A) +
  // pay(B) yields two events sharing one hash. That must be rejected rather
  // than resolved by order ref: onchain_tx_hash is UNIQUE (0007), so only one
  // of the two orders could ever be funded - silently selecting one would
  // confirm order A and leave order B stranded in `quote` with its funds
  // already moved on-chain. Fail closed for both.
  const refA = new Uint8Array(32).fill(0x01);
  const refB = new Uint8Array(32).fill(0x02);
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({
      events: [
        billPaidEvent({ orderRef: refA, amount: 100n }),
        billPaidEvent({ orderRef: refB, amount: 200n }),
      ],
    }),
  });

  const err = await assertRejects(() => verify(TX_HASH, orderRefToHex(refB)), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "ambiguous_event");
});

Deno.test("a tx that paid a different order ref is rejected for this order", async () => {
  const refA = new Uint8Array(32).fill(0x01);
  const refB = new Uint8Array(32).fill(0x02);
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({ events: [billPaidEvent({ orderRef: refA })] }),
  });

  const err = await assertRejects(() => verify(TX_HASH, orderRefToHex(refB)), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "order_ref_not_found");
});

Deno.test("two payments for the same order ref in one tx are rejected as ambiguous", async () => {
  const refA = new Uint8Array(32).fill(0x01);
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({ events: [billPaidEvent({ orderRef: refA }), billPaidEvent({ orderRef: refA })] }),
  });

  const err = await assertRejects(() => verify(TX_HASH, orderRefToHex(refA)), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "ambiguous_event");
});

Deno.test("a missing transaction is rejected as tx_not_found", async () => {
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "NOT_FOUND" }),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "tx_not_found");
});

Deno.test("a failed transaction is rejected as tx_failed (it cannot have paid a bill)", async () => {
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "FAILED", ledger: 1 }),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "tx_failed");
});

Deno.test("events from another transaction are ignored", async () => {
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({
      events: [billPaidEvent({ txHash: "cd".repeat(32) })],
    }),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "event_not_found");
});

Deno.test("events from another contract are ignored", async () => {
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({
      events: [billPaidEvent({ contractId: "COTHER0000000000000000000000000000000000000000000000000" })],
    }),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "event_not_found");
});

Deno.test("a non-BillPaid event from the same tx is not mistaken for a payment", async () => {
  const transfer = {
    type: "contract",
    ledger: 1,
    contractId: ROUTER,
    txHash: TX_HASH,
    topic: [b64(xdr.ScVal.scvSymbol("transfer"))],
    value: b64(nativeToScVal(300n, { type: "i128" })),
  };

  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({ events: [transfer] }),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "event_not_found");
});

Deno.test("an RPC-level error is surfaced as rpc_error, not a fabricated event", async () => {
  const { verify } = verifierWith({
    getTransaction: () => new Error("node is behind"),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "rpc_error");
});

Deno.test("an HTTP failure is surfaced as rpc_error", async () => {
  const verify = createOnchainVerifier({
    rpcUrl: RPC_URL,
    routerContractId: ROUTER,
    fetchImpl: (async () => new Response("bad gateway", { status: 502 })) as typeof fetch,
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "rpc_error");
});

Deno.test("an undecodable topic or value is ignored rather than throwing", async () => {
  const { verify } = verifierWith({
    getTransaction: () => ({ status: "SUCCESS", ledger: 1 }),
    getEvents: () => ({
      events: [{
        type: "contract",
        ledger: 1,
        contractId: ROUTER,
        txHash: TX_HASH,
        topic: ["not-base64-xdr"],
        value: "also-not-xdr",
      }],
    }),
  });
  const err = await assertRejects(() => verify(TX_HASH), OnchainVerificationError);
  assertEquals((err as OnchainVerificationError).code, "event_not_found");
  assert(err instanceof OnchainVerificationError);
});
