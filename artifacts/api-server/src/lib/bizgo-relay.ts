import { createHmac, timingSafeEqual } from "node:crypto";

const origins = { production: "https://mars.ibapi.kr", sandbox: "https://sandbox-mars.ibapi.kr" };
const maxBytes = 65536;
type RelayResult = { status: number; body: string };
type RelayInput = { raw: Buffer; timestamp: string; nonce: string; signature: string };
const failure = (status: number, code: string): RelayResult => ({ status, body: JSON.stringify({ code }) });

// No configurable upstream URL, forwarded cookies, redirects, or retries.
function allowedPath(method: string, path: string) {
  if (path.length > 2000 || !path.startsWith("/api/comm/v1/") || /[\\#\r\n]/.test(path)) return false;
  const url = new URL(path, origins.production);
  if (url.pathname !== path.split("?")[0]) return false;
  if (method === "POST") return path === "/api/comm/v1/send/omni";
  if (method !== "GET") return false;
  const params = [...url.searchParams.entries()];
  if (url.pathname === "/api/comm/v1/account/kakao/sender") {
    return params.length === 1 && ["uuid", "senderKey"].includes(params[0][0]) && !!params[0][1] && params[0][1].length <= 200;
  }
  if (url.pathname === "/api/comm/v1/center/alimtalk/template") {
    return params.length === 2 && new Set(params.map(([key]) => key)).size === 2 && params.every(([key, value]) => ["senderKey", "templateCode"].includes(key) && !!value && value.length <= 200);
  }
  if (url.search) return false;
  try { return /^\/api\/comm\/v1\/report\/inquiry\/[A-Za-z0-9_.:-]{1,200}$/.test(decodeURIComponent(path)); } catch { return false; }
}

const marketingTexts = new Map([
  ["test", "[이로운] AI 마케터 긴급 문자 연결 테스트입니다."],
  ["billing", "[이로운] 메타 광고 계정 제한 또는 결제 상태를 확인하세요."],
  ["spike", "[이로운] 지원금 광고비 급증, 신규 유입이 적습니다. 집계 확인 필요"],
  ["blind", "[이로운] 메타와 전산 수신을 연속 확인할 수 없습니다. 지출 확인 필요"],
  ["recovery", "[이로운] 메타와 전산 조회가 복구됐습니다. 광고 변경 없음"],
]);

function exactFields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

// Login codes use the approved owner sender and one fixed SMS format.
function allowedLoginSms(payload: unknown, sender: string) {
  if (typeof sender !== "string" || !/^010[0-9]{8}$/.test(sender)
    || !exactFields(payload, ["idempotencyKey", "idempotencyTtl", "destinations", "messageFlow"])) return false;
  const { idempotencyKey, idempotencyTtl, destinations, messageFlow } = payload;
  if (typeof idempotencyKey !== "string" || !/^bp-login-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(idempotencyKey)
    || idempotencyTtl !== 86400) return false;
  if (!Array.isArray(destinations) || destinations.length !== 1 || !exactFields(destinations[0], ["to"])
    || typeof destinations[0].to !== "string" || !/^010[0-9]{8}$/.test(destinations[0].to)) return false;
  if (!Array.isArray(messageFlow) || messageFlow.length !== 1 || !exactFields(messageFlow[0], ["sms"])) return false;
  const sms = messageFlow[0].sms;
  return exactFields(sms, ["from", "text"]) && sms.from === sender && typeof sms.text === "string"
    && /^\[이로운사람들\] 인증번호 [0-9]{6} \(3분 이내 입력\) 타인에게 알려주지 마세요\.$/.test(sms.text);
}

// The relay independently pins the owner, template and daily idempotency key.
function allowedOwnerSms(payload: unknown, owner: string, time: number) {
  if (!/^010\d{8}$/.test(owner) || !exactFields(payload, ["idempotencyKey", "idempotencyTtl", "destinations", "messageFlow"])) return false;
  const { idempotencyKey, idempotencyTtl, destinations, messageFlow } = payload;
  if (typeof idempotencyKey !== "string" || idempotencyTtl !== 86400) return false;
  const day = new Date(time + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, "");
  const prefix = "bp-marketing-" + day + "-";
  const text = idempotencyKey.startsWith(prefix) && marketingTexts.get(idempotencyKey.slice(prefix.length));
  if (!text || !Array.isArray(destinations) || destinations.length !== 1 || !exactFields(destinations[0], ["to"]) || destinations[0].to !== owner) return false;
  if (!Array.isArray(messageFlow) || messageFlow.length !== 1 || !exactFields(messageFlow[0], ["sms"])) return false;
  const sms = messageFlow[0].sms;
  return exactFields(sms, ["from", "text"]) && sms.from === owner && sms.text === text;
}

export function createBizgoRelay(options: { secret: () => string; fetch?: typeof fetch; now?: () => number; ownerPhone?: () => string }) {
  const upstream = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const ownerPhone = options.ownerPhone ?? (() => process.env.MARKETING_ALERT_RECIPIENT || "");
  const used = new Map<string, number>();
  let active = 0;
  return async ({ raw, timestamp, nonce, signature }: RelayInput): Promise<RelayResult> => {
    const secret = options.secret();
    if (!/^[a-f0-9]{64}$/.test(secret)) return failure(503, "BIZGO_RELAY_UNCONFIGURED");
    if (!Buffer.isBuffer(raw) || raw.length > maxBytes) return failure(413, "BIZGO_RELAY_SIZE");
    const time = now();
    if (!/^\d{13}$/.test(timestamp) || Math.abs(time - Number(timestamp)) > 60000 || !/^[a-f0-9-]{36}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return failure(401, "BIZGO_RELAY_AUTH");
    const expected = createHmac("sha256", secret).update(timestamp + "." + nonce + ".").update(raw).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return failure(401, "BIZGO_RELAY_AUTH");
    for (const [key, expires] of used) if (expires < time) used.delete(key);
    if (used.has(nonce)) return failure(409, "BIZGO_RELAY_REPLAY");
    if (used.size >= 5000 || active >= 32) return failure(429, "BIZGO_RELAY_BUSY");
    used.set(nonce, Number(timestamp) + 120000);
    let request: { environment?: string; method?: string; path?: string; apiKey?: string; body?: string };
    try { request = JSON.parse(raw.toString("utf8")); } catch { return failure(400, "BIZGO_RELAY_INPUT"); }
    if (!request || typeof request !== "object" || !["production", "sandbox"].includes(request.environment || "") || typeof request.path !== "string" || !allowedPath(request.method || "", request.path) || typeof request.apiKey !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(request.apiKey)) return failure(400, "BIZGO_RELAY_INPUT");
    if (request.method === "GET" && request.body !== undefined) return failure(400, "BIZGO_RELAY_INPUT");
    if (request.method === "POST") {
      try {
        if (request.environment !== "production" || typeof request.body !== "string") throw Error();
        const payload = JSON.parse(request.body);
        if (typeof payload.idempotencyKey === "string" && payload.idempotencyKey.startsWith("bp-login-")) {
          if (!exactFields(request, ["apiKey", "environment", "method", "path", "body"]) || !allowedLoginSms(payload, ownerPhone()) || request.body !== JSON.stringify(payload)) throw Error();
        } else if (typeof payload.idempotencyKey === "string" && payload.idempotencyKey.startsWith("bp-marketing-")) {
          if (!exactFields(request, ["apiKey", "environment", "method", "path", "body"]) || !allowedOwnerSms(payload, ownerPhone(), time) || request.body !== JSON.stringify(payload)) throw Error();
        } else {
          if (typeof payload.idempotencyKey !== "string" || !/^bp-today-[a-f0-9-]{1,100}$/.test(payload.idempotencyKey) || payload.idempotencyTtl !== 86400 || !Array.isArray(payload.destinations) || payload.destinations.length !== 1 || !Array.isArray(payload.messageFlow) || payload.messageFlow.length !== 1 || !payload.messageFlow[0].alimtalk || Object.keys(payload.messageFlow[0]).length !== 1) throw Error();
          // Do not forward duplicate JSON fields with conflicting interpretations.
          request.body = JSON.stringify(payload);
        }
      } catch { return failure(400, "BIZGO_RELAY_INPUT"); }
    }
    active++;
    try {
      const response = await upstream(origins[request.environment as keyof typeof origins] + request.path, {
        method: request.method,
        headers: { Authorization: request.apiKey, Accept: "application/json", ...(request.method === "POST" ? { "Content-Type": "application/json" } : {}) },
        ...(request.body === undefined ? {} : { body: request.body }),
        redirect: "manual", signal: AbortSignal.timeout(request.method === "POST" ? 6500 : 10000),
      });
      if (response.status >= 300 && response.status < 400) { void response.body?.cancel(); return failure(502, "BIZGO_RELAY_REDIRECT"); }
      if (Number(response.headers.get("content-length") || 0) > maxBytes || !response.body) { void response.body?.cancel(); return failure(502, "BIZGO_RELAY_RESPONSE"); }
      const chunks: Uint8Array[] = []; let size = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read(); if (done) break;
          size += value.length; if (size > maxBytes) { void reader.cancel(); return failure(502, "BIZGO_RELAY_RESPONSE"); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const body = Buffer.concat(chunks).toString("utf8");
      const value = JSON.parse(body);
      if (!value || typeof value !== "object" || Array.isArray(value)) return failure(502, "BIZGO_RELAY_RESPONSE");
      return { status: response.status, body };
    } catch { return failure(502, "BIZGO_RELAY_UPSTREAM"); }
    finally { active--; }
  };
}
