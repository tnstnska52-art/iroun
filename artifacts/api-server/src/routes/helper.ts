import type { Request, Response } from "express";
import { pool } from "@workspace/db";
import { benefitSchema, type Benefit } from "../lib/benefit-domain";
import { trustedHelperRequest } from "../lib/helper-auth";
import { handleHelper, HelperError, type HelperRequest } from "../lib/helper-bot";
import { logger } from "../lib/logger";

export const HELPER_PATH = "/api/internal/helper";

async function loadBenefit(id: string): Promise<Benefit | null> {
  const row = (await pool.query("SELECT data FROM iroun_benefits WHERE id = $1", [id])).rows[0];
  const parsed = row ? benefitSchema.safeParse(row.data) : null;
  return parsed?.success ? parsed.data : null;
}

/**
 * 고객 창구(CRM) 서버 전용. 서명된 요청만 받고, 브라우저 세션·CORS 접근은 주지 않는다.
 * 대화와 고객 조건은 저장하지 않는다(요청 본문으로 받고 응답으로 돌려준다).
 */
export async function helperHandler(req: Request, res: Response) {
  res.set({ "Cache-Control": "no-store", "X-Iroun-Helper": "1" });
  const raw = req.body as Buffer;
  if (!trustedHelperRequest({ timestamp: req.get("X-Timestamp") ?? "", signature: req.get("X-Signature") ?? "", path: HELPER_PATH, raw, origin: req.get("Origin") })) {
    res.status(401).json({ code: "HELPER_AUTH", error: "이로운도우미 요청 인증에 실패했습니다." });
    return;
  }
  let input: HelperRequest;
  try { input = JSON.parse(raw.toString("utf8")); } catch { res.status(400).json({ code: "HELPER_INPUT", error: "요청 형식을 확인해 주세요." }); return; }
  try {
    res.json(await handleHelper(input, { loadBenefit }));
  } catch (error) {
    if (error instanceof HelperError) { res.status(error.status).json({ code: error.code, error: error.message }); return; }
    logger.warn({ reason: error instanceof Error ? error.message : "unknown" }, "이로운도우미 요청 처리 실패");
    res.status(500).json({ code: "HELPER_ERROR", error: "이로운도우미 요청을 처리하지 못했습니다." });
  }
}
