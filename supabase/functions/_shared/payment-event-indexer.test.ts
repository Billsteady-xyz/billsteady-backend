import { assertEquals } from "jsr:@std/assert@1";
import { orderRefFromHex, orderRefToHex, parseBillPaidEvent, type RpcEventLike } from "./payment-event-indexer.ts";

function validOrderRef(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** The shape a real #[contractevent] emits: topics are [name, payer, biller_id],
 * data is a map keyed by field name. See the header comment. */
function validEvent(overrides: Partial<Record<string, unknown>> = {}): RpcEventLike {
  return {
    type: "contract",
    topic: ["bill_paid", "GABCDEXAMPLE", "ikeja_electric"],
    value: {
      order_ref: validOrderRef(),
      amount: 1850000000n,
      token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    },
    ...overrides,
  } as RpcEventLike;
}

Deno.test("parseBillPaidEvent: parses the real map-shaped data (order_ref/amount/token by field name)", () => {
  const orderRef = validOrderRef();
  const token = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
  const parsed = parseBillPaidEvent(validEvent({ value: { order_ref: orderRef, amount: 1850000000n, token } }));

  assertEquals(parsed?.payer, "GABCDEXAMPLE");
  assertEquals(parsed?.billerId, "ikeja_electric");
  assertEquals(parsed?.orderRef, orderRef);
  assertEquals(parsed?.amountStroops, 1850000000n);
  assertEquals(parsed?.token, token);
});

Deno.test("parseBillPaidEvent: matches the exact map shape in the contract's generated test snapshot", () => {
  // From router/test_snapshots/test/bill_paid_event_emitted_with_correct_shape_on_success.1.json:
  // topics ["bill_paid", Address, Symbol("DISCO_IKEJA")], data {amount: i128, order_ref: bytes32, token: Address}.
  const orderRef = new Uint8Array(32).fill(0x2a);
  const parsed = parseBillPaidEvent({
    type: "contract",
    topic: ["bill_paid", "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAARQG5", "DISCO_IKEJA"],
    value: {
      amount: 300n,
      order_ref: orderRef,
      token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    },
  });
  assertEquals(parsed?.billerId, "DISCO_IKEJA");
  assertEquals(parsed?.amountStroops, 300n);
  assertEquals(orderRefToHex(parsed!.orderRef), "2a".repeat(32));
  assertEquals(parsed?.token, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
});

Deno.test("parseBillPaidEvent: rejects the old array-shaped data (guards against regressing to it)", () => {
  const event = validEvent({ value: [validOrderRef(), 1850000000n] });
  assertEquals(parseBillPaidEvent(event), null);
});

Deno.test("parseBillPaidEvent: rejects a non-contract event", () => {
  assertEquals(parseBillPaidEvent(validEvent({ type: "system" })), null);
});

Deno.test("parseBillPaidEvent: rejects an event with the wrong name topic", () => {
  assertEquals(parseBillPaidEvent(validEvent({ topic: ["something_else", "G...", "x"] })), null);
});

Deno.test("parseBillPaidEvent: rejects a topic array of the wrong length", () => {
  assertEquals(parseBillPaidEvent(validEvent({ topic: ["bill_paid"] })), null);
});

Deno.test("parseBillPaidEvent: rejects a malformed order_ref (not 32 bytes)", () => {
  assertEquals(parseBillPaidEvent(validEvent({ value: { order_ref: new Uint8Array(16), amount: 1n } })), null);
});

Deno.test("parseBillPaidEvent: rejects missing or zero/negative amount", () => {
  assertEquals(parseBillPaidEvent(validEvent({ value: { order_ref: validOrderRef() } })), null);
  assertEquals(parseBillPaidEvent(validEvent({ value: { order_ref: validOrderRef(), amount: 0n } })), null);
  assertEquals(parseBillPaidEvent(validEvent({ value: { order_ref: validOrderRef(), amount: -1n } })), null);
});

Deno.test("parseBillPaidEvent: rejects a missing or malformed token (asset)", () => {
  // No token field at all - the asset is what the backend must verify.
  assertEquals(
    parseBillPaidEvent(validEvent({ value: { order_ref: validOrderRef(), amount: 1n } })),
    null,
  );
  // A token that isn't a C... contract address.
  assertEquals(
    parseBillPaidEvent(validEvent({ value: { order_ref: validOrderRef(), amount: 1n, token: "G..." } })),
    null,
  );
});

Deno.test("orderRefToHex / orderRefFromHex round-trip", () => {
  const ref = validOrderRef();
  assertEquals(orderRefFromHex(orderRefToHex(ref)), ref);
});

Deno.test("parseBillPaidEvent: a contract wallet's payment is readable, so strangers can't fill the list of unreadable events", () => {
  const parsed = parseBillPaidEvent(validEvent({ topic: ["bill_paid", "CCONTRACTWALLET", "ikeja_electric"] }));
  assertEquals(parsed?.payer, "CCONTRACTWALLET");
  assertEquals(parseBillPaidEvent(validEvent({ topic: ["bill_paid", "XNOTANADDRESS", "ikeja_electric"] })), null);
});
