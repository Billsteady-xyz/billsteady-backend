import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createRequestId, createVtpassClient, readTransaction, VtpassError } from "./vtpass.ts";

function fakeFetch(response: { status: number; body: unknown }): typeof fetch {
  return (async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

Deno.test("verifyMerchant: parses a successful response with a fixed amount due", async () => {
  const client = createVtpassClient({
    baseUrl: "https://vtpass.invalid",
    apiKey: "key",
    secretKey: "secret",
    fetchImpl: fakeFetch({
      status: 200,
      body: { code: "000", content: { Customer_Name: "Jane Doe", Current_Bill_Amount: "18500" } },
    }),
  });

  const result = await client.verifyMerchant({ serviceID: "ikeja-electric", billersCode: "04521" });
  assertEquals(result.customerName, "Jane Doe");
  assertEquals(result.amountDue, 18500);
});

Deno.test("verifyMerchant: amountDue is null for services VTpass doesn't price at verify time", async () => {
  const client = createVtpassClient({
    baseUrl: "https://vtpass.invalid",
    apiKey: "key",
    secretKey: "secret",
    fetchImpl: fakeFetch({
      status: 200,
      body: { code: "000", content: { Customer_Name: "Jane Doe" } },
    }),
  });

  const result = await client.verifyMerchant({ serviceID: "ikeja-electric-prepaid", billersCode: "04521" });
  assertEquals(result.amountDue, null);
});

Deno.test("verifyMerchant: throws VtpassError on a non-2xx response", async () => {
  const client = createVtpassClient({
    baseUrl: "https://vtpass.invalid",
    apiKey: "key",
    secretKey: "secret",
    fetchImpl: fakeFetch({ status: 500, body: { error: "server error" } }),
  });

  await assertRejects(() => client.verifyMerchant({ serviceID: "x", billersCode: "y" }), VtpassError);
});

Deno.test("verifyMerchant: a non-000 business code is rejected even when content looks valid", async () => {
  const client = createVtpassClient({
    baseUrl: "https://vtpass.invalid",
    apiKey: "key",
    secretKey: "secret",
    fetchImpl: fakeFetch({
      status: 200,
      body: { code: "016", content: { Customer_Name: "Jane Doe", Current_Bill_Amount: "18500" } },
    }),
  });

  await assertRejects(
    () => client.verifyMerchant({ serviceID: "ikeja-electric", billersCode: "04521" }),
    VtpassError,
  );
});

Deno.test("verifyMerchant: throws VtpassError when content is missing Customer_Name", async () => {
  const client = createVtpassClient({
    baseUrl: "https://vtpass.invalid",
    apiKey: "key",
    secretKey: "secret",
    fetchImpl: fakeFetch({ status: 200, body: { code: "000", content: {} } }),
  });

  await assertRejects(() => client.verifyMerchant({ serviceID: "x", billersCode: "y" }), VtpassError);
});

// --- buying -----------------------------------------------------------------
// Replies below follow the examples in VTpass's public documentation.

const ID = "202612300900aaaaaaaabbbb4ccc8ddd";
const delivered = (extra: Record<string, unknown> = {}) => ({
  code: "000",
  content: { transactions: { status: "delivered", transactionId: "17416102247366731230557150" } },
  requestId: ID,
  transaction_date: "2026-12-30T08:00:00.000000Z",
  purchased_code: "Token : 26362054405982757802",
  customerName: "JANE DOE",
  token: "Token : 26362054405982757802",
  units: "79.9 kWh",
  ...extra,
});
const withStatus = (status: string) => ({ code: "000", content: { transactions: { status } }, requestId: ID });
const kind = (r: object) => ("error" in r ? "failed" : "pending" in r ? "pending" : "paid");

function recording(respond: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = createVtpassClient({
    baseUrl: "https://sandbox.vtpass.com/api/",
    apiKey: "key",
    secretKey: "secret",
    fetchImpl: ((url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Promise.resolve().then(respond);
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

Deno.test("createRequestId: today's date in Lagos, stable length, tied to the order", () => {
  const id = createRequestId("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", new Date("2026-12-30T23:30:00Z"));
  assertEquals(id, "202612310030aaaaaaaabbbb4ccc8ddd");
});

Deno.test("pay: sends naira, the meter and the phone, and keeps the token but no personal details", async () => {
  const { client, calls } = recording(() => Response.json(delivered()));
  const result = await client.pay({
    requestId: ID,
    serviceID: "ikeja-electric",
    amountKobo: 500050,
    phone: "08031234567",
    meter: { number: "1111111111111", type: "prepaid" },
  });
  assertEquals(calls, [{
    url: "https://sandbox.vtpass.com/api/pay",
    body: {
      request_id: ID,
      serviceID: "ikeja-electric",
      amount: 5000.5,
      phone: "08031234567",
      billersCode: "1111111111111",
      variation_code: "prepaid",
    },
  }]);
  assertEquals(result, {
    providerRef: "17416102247366731230557150",
    receipt: {
      requestId: ID,
      token: "26362054405982757802",
      units: "79.9 kWh",
      transactionDate: "2026-12-30T08:00:00.000000Z",
    },
  });
});

Deno.test("requery: asks with the same id and nothing else", async () => {
  const { client, calls } = recording(() => Response.json(delivered({ token: undefined, purchased_code: "" })));
  const result = await client.requery(ID);
  assertEquals(calls, [{ url: "https://sandbox.vtpass.com/api/requery", body: { request_id: ID } }]);
  assert("receipt" in result);
  assertEquals((result.receipt as { token: unknown }).token, null);
});

Deno.test("a timeout, a dropped connection or a broken reply is pending, never failed", async () => {
  const replies = [
    () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    () => Promise.reject(new TypeError("connection reset")),
    () => new Response("<html>Bad gateway</html>", { status: 502 }),
    () => new Response("", { status: 200 }),
    () => Response.json({ code: "016" }, { status: 500 }),
  ];
  for (const reply of replies) {
    const { client } = recording(reply);
    assertEquals(kind(await client.requery(ID)), "pending");
    assertEquals(
      kind(await client.pay({ requestId: ID, serviceID: "mtn", amountKobo: 10000, phone: "08031234567" })),
      "pending",
    );
  }
});

Deno.test("readTransaction: only documented failures fail; everything else waits", () => {
  const read = (from: "pay" | "requery", body: unknown) => kind(readTransaction(200, body, ID, from));
  for (const from of ["pay", "requery"] as const) {
    assertEquals(read(from, delivered()), "paid");
    for (const code of ["016", "040", "091"]) assertEquals(read(from, { code }), "failed", code);
    // Processing, already used, likely duplicate, system error, unknown.
    for (const code of ["099", "001", "044", "014", "019", "083", "089", "999", "", null]) {
      assertEquals(read(from, { code }), "pending", String(code));
    }
    for (const status of ["initiated", "pending", "failed", "reversed"]) {
      assertEquals(read(from, withStatus(status)), "pending", status);
    }
    assertEquals(read(from, delivered({ requestId: "someone-elses" })), "pending");
  }
  // On /requery these are about the question or our account, not the purchase.
  for (const code of ["015", "087", "027", "021", "018", "011"]) {
    assertEquals(read("requery", { code }), "pending", code);
  }
  for (const code of ["087", "027", "021", "018", "011"]) assertEquals(read("pay", { code }), "failed", code);
});

Deno.test("verifyMerchant: sends the meter type, and refuses a wrong, blocked or mismatched meter", async () => {
  const meter = (content: Record<string, unknown>) =>
    recording(() => Response.json({ code: "000", content: { Customer_Name: "TESTMETER1", ...content } }));
  const ask = { serviceID: "ikeja-electric", billersCode: "1111111111111", type: "prepaid" } as const;

  const good = meter({ Meter_Type: "PREPAID", Can_Vend: "yes", Min_Purchase_Amount: "1000", Current_Bill_Amount: "" });
  const result = await good.client.verifyMerchant(ask);
  assertEquals([result.minimumAmount, result.amountDue], [1000, null]);
  assertEquals(good.calls[0].body.type, "prepaid");

  for (const bad of [{ WrongBillersCode: true }, { Can_Vend: "no" }, { Meter_Type: "POSTPAID" }]) {
    const err = await assertRejects(() => meter(bad).client.verifyMerchant(ask), VtpassError);
    assertEquals(err.kind, "rejected", JSON.stringify(bad));
  }
});
