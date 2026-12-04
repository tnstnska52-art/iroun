import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * 고객 창구(CRM) 서버가 서명한 이로운도우미 요청인지 확인한다.
 * 서명: HMAC-SHA256(secret, `${timestamp}\nPOST\n${path}\n${sha256hex(body)}`) 의 hex.
 * 브라우저에서 직접 부르는 요청(Origin 헤더가 있는 요청)은 받지 않는다.
 */
export function helperSecret(env: NodeJS.ProcessEnv = process.env) {
  return (env.IROUN_HELPER_SECRET || env.CRM_APP_PROFILE_SECRET || "").trim();
}

export function trustedHelperRequest(
  input: { timestamp: string; signature: string; path: string; raw: Buffer; origin?: string },
  secret = helperSecret(),
  now = Date.now(),
): boolean {
  if (!/^[a-f\d]{64}$/i.test(secret) || input.origin || !Buffer.isBuffer(input.raw)) return false;
  if (!/^\d{10}$/.test(input.timestamp) || Math.abs(now / 1000 - Number(input.timestamp)) > 300) return false;
  if (!/^[a-f\d]{64}$/.test(input.signature)) return false;
  const bodyHash = createHash("sha256").update(input.raw).digest("hex");
  const expected = createHmac("sha256", secret).update(`${input.timestamp}\nPOST\n${input.path}\n${bodyHash}`).digest();
  return timingSafeEqual(expected, Buffer.from(input.signature, "hex"));
}

export function signHelperRequest(secret: string, timestamp: string, path: string, raw: Buffer | string) {
  const bodyHash = createHash("sha256").update(raw).digest("hex");
  return createHmac("sha256", secret).update(`${timestamp}\nPOST\n${path}\n${bodyHash}`).digest("hex");
}
