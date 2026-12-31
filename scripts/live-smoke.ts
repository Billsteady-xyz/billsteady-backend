// Live end-to-end smoke test for a deployed backend (testnet only):
// SEP-10 sign-in -> auth negatives -> verify -> quote -> a REAL on-chain
// pay() with the server's order_ref -> onchain-confirmed -> idempotent
// replay -> history. Spends ~6 testnet XLM from the payer per run.
//
//   SMOKE_BASE_URL=https://<ref>.supabase.co/functions/v1 \
//   SEP10_SERVER_PUBLIC=<G... of SEP10_SERVER_SECRET> \
//   PAYER_SECRET=$(stellar keys secret <funded testnet key>) \
//   deno run --allow-net --allow-env scripts/live-smoke.ts
//
// Uses stellar-sdk 14: 13 (the functions' pin) cannot simulate on current
// testnet ("Bad union switch: 4").
// Needs BILLSTEADY_DEMO_MODE=true (stubbed settlement) and the five seeded
// billers registered on the router (billsteady-contracts PR #4).
import {
  Address, BASE_FEE, Keypair, nativeToScVal, Networks, Operation, rpc, TransactionBuilder, xdr,
} from "npm:@stellar/stellar-sdk@14";
import { Buffer } from "node:buffer";

const BASE = Deno.env.get("SMOKE_BASE_URL") ?? (() => { throw new Error("set SMOKE_BASE_URL, e.g. https://<ref>.supabase.co/functions/v1"); })();
const SERVER_KEY = Deno.env.get("SEP10_SERVER_PUBLIC")!;
const ROUTER = "CCTMNS55XRTO54S4FBQ3Y2MBYNONKJ3DFUYZDFEGTABEBPBYZFWSPZOA";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const payer = Keypair.fromSecret(Deno.env.get("PAYER_SECRET")!);
let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`);
};
async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

// 2. CORS preflight
const pre = await fetch(`${BASE}/sep10-auth`, { method: "OPTIONS", headers: { origin: "https://billsteady-web.vercel.app" } });
await pre.body?.cancel();
check("OPTIONS /sep10-auth preflight", pre.status === 204, `${pre.status}`);

// 3. SEP-10 challenge, pinned to the server key
const ch = await call("GET", `/sep10-auth?account=${payer.publicKey()}`);
const challenge = TransactionBuilder.fromXDR(ch.json.transaction, Networks.TESTNET) as any;
check("challenge is signed by the pinned SEP-10 server key", challenge.source === SERVER_KEY, challenge.source);
challenge.sign(payer);
const login = await call("POST", "/sep10-auth", { transaction: challenge.toXDR() });
const token: string = login.json?.token;
check("POST /sep10-auth issues a session", login.status === 200 && typeof token === "string", `${login.status}`);

// catalogue (needs a session; the web always sends one)
const billers = await call("GET", "/api/billers", undefined, token);
check("GET /api/billers with session returns the 5 seeded billers", billers.status === 200 && billers.json?.length === 5,
  `${billers.status} ${billers.json?.map?.((b: any) => b.onchainBillerId).join(",") ?? billers.text.slice(0, 200)}`);

const billersNoAuth = await call("GET", "/api/billers");
check("GET /api/billers without session -> 401", billersNoAuth.status === 401, `${billersNoAuth.status}`);
// 4. auth negatives
const noAuth = await call("GET", "/api/payment-orders");
check("no token -> 401", noAuth.status === 401, `${noAuth.status}`);
const [h, p] = token.split(".");
const forged = await call("GET", "/api/payment-orders", undefined, `${h}.${p}.${"A".repeat(43)}`);
check("forged signature -> 401", forged.status === 401, `${forged.status}`);
const replayed = await call("POST", "/sep10-auth", { transaction: ch.json.transaction }); // unsigned original
check("unsigned challenge rejected", replayed.status === 401, `${replayed.status}`);

// 5. authed read (JWT -> api -> PostgREST with service role)
const list0 = await call("GET", "/api/payment-orders", undefined, token);
check("GET /api/payment-orders with session", list0.status === 200 && Array.isArray(list0.json), `${list0.status} ${list0.text.slice(0, 200)}`);

// 6. verify + quote
const ver = await call("POST", "/api/bills/verify", { billerId: "ikeja-electric", customerRef: "45012345678", meterType: "prepaid" }, token);
check("POST /api/bills/verify (demo stub)", ver.status === 200, `${ver.status} ${ver.text.slice(0, 200)}`);
const idem = crypto.randomUUID();

// Ask for light: someone with no session holds `secret`; the payer sends its hash.
const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
const watchKey = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))).toString("hex");
const askStatus = (s: string) => call("POST", "/api/requests/status", { secret: s, billerId: "ikeja-electric", customerRef: "45012345678" });
const askBillers = await call("GET", "/api/requests/billers");
check("GET /api/requests/billers without session", askBillers.status === 200 && askBillers.json?.length > 0, `${askBillers.status}`);
const before = await askStatus(secret);
check("a new request has no payments", before.status === 200 && before.json?.payments?.length === 0, `${before.status} ${before.text.slice(0, 120)}`);

const quoteBody = { watchKey, billerId: "ikeja-electric", customerRef: "45012345678", meterType: "prepaid", phone: "08031234567", amountKobo: 100000, assetCode: "XLM", stellarAddress: payer.publicKey(), idempotencyKey: idem };
const quote = await call("POST", "/api/payment-orders", quoteBody, token);
check("POST /api/payment-orders creates a quote", quote.status === 201, `${quote.status} ${quote.text.slice(0, 300)}`);
const again = await call("POST", "/api/payment-orders", quoteBody, token);
check("same idempotency key returns the same order", again.status === 200 && again.json?.id === quote.json?.id, `${again.status}`);
const mismatch = await call("POST", "/api/payment-orders", { ...quoteBody, idempotencyKey: crypto.randomUUID(), stellarAddress: Keypair.random().publicKey() }, token);
check("quote for another wallet -> address_mismatch", mismatch.json?.code === "address_mismatch", `${mismatch.status} ${mismatch.json?.code}`);

const order = quote.json;
console.log(`      order ${order?.id} status=${order?.status} stroops=${order?.assetAmountStroops} ref=${order?.orderRefHex?.slice(0, 8)}…`);

// 7. real on-chain pay() with the server's order_ref
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const build = async () => new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.invokeContractFunction({
    contract: ROUTER, function: "pay",
    args: [
      new Address(payer.publicKey()).toScVal(), new Address(XLM_SAC).toScVal(),
      nativeToScVal(BigInt(order.assetAmountStroops), { type: "i128" }),
      nativeToScVal(order.onchainBillerId, { type: "symbol" }),
      xdr.ScVal.scvBytes(Buffer.from(order.orderRefHex, "hex")),
    ],
  })).setTimeout(120).build();
const tx = await build();
const sim = await server.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
const ready = rpc.assembleTransaction(tx, sim).build();
ready.sign(payer);
const sent = await server.sendTransaction(ready);
const done = await server.pollTransaction(sent.hash, { attempts: 30 });
check("on-chain pay() for the quoted order", done.status === "SUCCESS", sent.hash);

// 8. confirm (verifier + orchestration + demo settlement)
const conf = await call("POST", `/api/payment-orders/${order.id}/onchain-confirmed`, { txHash: sent.hash }, token);
check("POST onchain-confirmed", conf.status === 200, `${conf.status} status=${conf.json?.status} ${conf.text.slice(0, 300)}`);
const conf2 = await call("POST", `/api/payment-orders/${order.id}/onchain-confirmed`, { txHash: sent.hash }, token);
check("replayed confirmation is idempotent", conf2.status === 200 && conf2.json?.status === conf.json?.status, `${conf2.status} status=${conf2.json?.status}`);
const list1 = await call("GET", "/api/payment-orders", undefined, token);
const row = list1.json?.find?.((o: any) => o.id === order.id);
check("order appears in history with tx hash", row?.onchainTxHash === sent.hash || JSON.stringify(row ?? {}).includes(sent.hash), `status=${row?.status}`);

const after = await askStatus(secret);
const got = after.json?.payments?.[0];
check("the asker sees the token", got?.status === "paid" && Boolean(got?.token), after.text.slice(0, 200));
check("the asker does not see the payer's wallet or transaction", !after.text.includes(payer.publicKey()) && !after.text.includes(sent.hash));
const withHash = await askStatus(watchKey);
check("the hash in the link opens nothing", withHash.status === 200 && withHash.json?.payments?.length === 0, `${withHash.status}`);
const twice = await call("POST", "/api/payment-orders", { ...quoteBody, idempotencyKey: crypto.randomUUID() }, token);
check("a second payment for the same request is refused", twice.status === 409 && twice.json?.code === "request_already_paid", `${twice.status} ${twice.json?.code}`);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
Deno.exit(failures === 0 ? 0 : 1);
