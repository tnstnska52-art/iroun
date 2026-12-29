import { strict as assert } from "node:assert";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createBizgoRelay } from "../src/lib/bizgo-relay.ts";

// All numbers and credentials are synthetic. The injected transport never uses a network.
const secret = randomBytes(32).toString("hex");
const sender = "01000000000";
const owner = "01000000002";
const phone = "01000000001";
const codeText = "[이로운사람들] 인증번호 123456 (3분 이내 입력) 타인에게 알려주지 마세요.";
const path = "/api/comm/v1/send/omni";
const now = Date.now();
function payload(from = sender, text = codeText) {
  return {
    destinations: [{ to: phone }],
    messageFlow: [{ sms: { from, text } }],
    idempotencyKey: "bp-login-" + randomUUID(),
    idempotencyTtl: 86400,
  };
}
function sign(body, params = {}) {
  const raw = Buffer.from(JSON.stringify({ apiKey: "test-only", environment: "production", method: "POST", path, body, ...params }));
  const timestamp = String(now);
  const nonce = randomUUID();
  const signature = createHmac("sha256", secret).update(timestamp + "." + nonce + ".").update(raw).digest("hex");
  return { raw, timestamp, nonce, signature };
}
function harness(loginSender) {
  const calls = [];
  const relay = createBizgoRelay({
    ownerPhone: loginSender, secret: () => secret, now: () => now,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return Response.json({ code: "A000" });
    },
  });
  return { relay, calls };
}
test("only a single canonical login SMS is sent to the fixed provider, with replay protection", async () => {
  for (const from of [sender, "01000000003", "01000000004"]) {
    const { relay, calls } = harness(() => from);
    const body = JSON.stringify(payload(from, from === sender ? codeText : codeText.replace("123456", "000019")));
    const req = sign(body);
    assert.equal((await relay({ ...req, signature: "0".repeat(64) })).status, 401);
    assert.equal((await relay(req)).status, 200);
    assert.equal((await relay(req)).status, 409);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://mars.ibapi.kr" + path);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(calls[0].init.body, body);
  }
});
test("a missing or invalid login sender blocks all login codes", async () => {
  for (const from of ["", "1234567", "010000000000", "02-000-0000", " 01000000000", "1234567X"]) {
    const { relay, calls } = harness(() => from);
    for (const attrs of [payload(owner), payload(from)]) {
      assert.equal((await relay(sign(JSON.stringify(attrs)))).status, 400);
    }
    assert.equal(calls.length, 0);
  }
});
test("noncanonical login messages, unknown fields, recipients, templates and routes are denied", async () => {
  const { relay, calls } = harness(() => sender);
  const invalid = [
    p => { p.idempotencyKey = "bp-login-"; },
    p => { p.idempotencyKey = "bp-login-00000000-0000-1000-9000-000000000000"; },
    p => { p.idempotencyKey = "bp-login-00000000-0000-4000-0000-000000000000"; },
    p => { p.idempotencyKey = "bp-today-" + randomUUID(); },
    p => { p.idempotencyKey = "bp-marketing-00000000-test"; },
    p => { p.idempotencyTtl = "86400"; },
    p => { p.idempotencyTtl = 180; },
    p => { p.extra = true; },
    p => { p.destinations = []; },
    p => { p.destinations.push({ to: owner }); },
    p => { p.destinations[0].cc = owner; },
    p => { p.destinations[0].to = [phone]; },
    p => { p.destinations[0].to = "+821000000001"; },
    p => { p.destinations[0].to = "01100000001"; },
    p => { p.destinations[0].to = "0100000000"; },
    p => { p.destinations[0].to += "\n"; },
    p => { p.messageFlow.push(p.messageFlow[0]); },
    p => { p.messageFlow[0].alimtalk = {}; },
    p => { p.messageFlow[0].sms.from = owner; },
    p => { p.messageFlow[0].sms.text = [codeText]; },
    p => { p.messageFlow[0].sms.title = "extra"; },
    ...["", "12345", "1234567", "12 456", "１２３４５６", "code"].map(code =>
      p => { p.messageFlow[0].sms.text = codeText.replace("123456", code); }),
    p => { p.messageFlow[0].sms.text += "\n"; },
    p => { p.messageFlow[0].sms.text += " https://example.invalid"; },
    p => { p.messageFlow[0].sms.text = codeText.replace("3분", "4분"); },
    p => { p.messageFlow[0].sms.text = codeText.replace(".", "!"); },
  ];
  for (const mutate of invalid) {
    const p = payload();
    mutate(p);
    assert.equal((await relay(sign(JSON.stringify(p)))).status, 400, String(mutate));
  }
  const body = JSON.stringify(payload());
  for (const bad of [body.replace('{"to":', '{"to":"' + owner + '","to":'), body + " "]) {
    assert.equal((await relay(sign(bad))).status, 400);
  }
  for (const params of [{ extra: true }, { environment: "sandbox" }, { path: path + "?extra=1" }]) {
    assert.equal((await relay(sign(body, params))).status, 400);
  }
  assert.equal(calls.length, 0);
});
