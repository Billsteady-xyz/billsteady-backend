// Parses a BillPaymentRouter `pay()` success event from Stellar RPC's
// getEvents response shape.
//
// Corrected against a real soroban-sdk-encoded BillPaid event, not a
// hand-written guess. `payer` and `biller_id` are `#[topic]` fields, so
// topics are ["bill_paid", payer, biller_id] (3 elements). The remaining
// fields (`order_ref`, `amount`, `token`) go into the event *data* as a
// `ScVal::Map` keyed by field name - NOT an ordered array. `scValToNative`
// therefore hands this function `{ order_ref: Uint8Array, amount: bigint,
// token: string }`.
//
// `token` is the asset that actually moved. The backend MUST check it
// against the order's expected asset: without it, a payer could sign a
// `pay()` that moves a worthless self-minted token for the real order_ref
// and amount, and the backend would settle a real bill against it.
export interface BillPaidEvent {
  payer: string; // G... address
  billerId: string;
  orderRef: Uint8Array; // 32 bytes, must match payment_orders.order_ref byte-for-byte
  amountStroops: bigint;
  token: string; // C... SAC address of the asset that moved
}

/** A decoded event plus where and when it landed on-chain. The close time is
 * what quote expiry is judged by (see payment-check.ts). */
export interface OnchainPayment extends BillPaidEvent {
  txHash: string;
  ledgerClosedAt: Date;
}

/** Minimal shape of one entry from Stellar RPC's getEvents response - only
 * the fields this parser actually reads, not the full RPC type. */
export interface RpcEventLike {
  type: string;
  topic: unknown[]; // decoded ScVal-native topic segments: [name, payer, biller_id]
  value: unknown; // decoded ScVal-native event data: { order_ref, amount, token } (a map, not an array)
}

export function parseBillPaidEvent(event: RpcEventLike): BillPaidEvent | null {
  if (event.type !== "contract") return null;
  if (!Array.isArray(event.topic) || event.topic.length !== 3) return null;
  const [eventName, payer, billerId] = event.topic;
  if (eventName !== "bill_paid") return null;
  // C... is a contract wallet. Orders only ever belong to G... accounts, so
  // such a payment is somebody else's - but it is readable, not malformed.
  if (typeof payer !== "string" || !/^[GC]/.test(payer)) return null;
  if (typeof billerId !== "string") return null;

  const data = event.value;
  // Reject arrays explicitly: the real data is a field-name-keyed map, and
  // accepting the old array shape would mean accepting a shape the
  // contract can never emit.
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { order_ref: orderRef, amount, token } = data as Record<string, unknown>;

  if (!(orderRef instanceof Uint8Array) || orderRef.length !== 32) return null;
  if (typeof amount !== "bigint" && typeof amount !== "number" && typeof amount !== "string") return null;
  if (typeof token !== "string" || !token.startsWith("C")) return null;

  let amountStroops: bigint;
  try {
    amountStroops = BigInt(amount as bigint | number | string);
  } catch {
    return null;
  }
  if (amountStroops <= 0n) return null;

  return { payer, billerId, orderRef, amountStroops, token };
}

export function orderRefToHex(orderRef: Uint8Array): string {
  return Array.from(orderRef).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function orderRefFromHex(hex: string): Uint8Array {
  if (hex.length !== 64) throw new Error(`order_ref hex must be 64 chars (32 bytes), got ${hex.length}`);
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
