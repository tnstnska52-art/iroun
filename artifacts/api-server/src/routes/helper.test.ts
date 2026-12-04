import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { signHelperRequest } from "../lib/helper-auth";
import { helperHandler, HELPER_PATH } from "./helper";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@workspace/db", () => ({ pool: { query: mocks.query, connect: async () => ({}) } }));
vi.mock("../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

const secret = "c".repeat(64);
const benefit = {
  id: "bizinfo-1", title: "시흥시 소상공인 경영개선 지원", kind: "지원금", audience: "사업", category: "경영", region: "경기 시흥시",
  agency: "시흥시", sourceUrl: "https://www.bizinfo.go.kr/a", sourceId: "1", summary: "요약", support: "지원", calculation: "", checks: [], documents: ["사업자등록증명"],
  startsAt: "2026-12-01", endsAt: "2099-12-31", checkedAt: "2026-12-01T00:00:00.000Z", budgetStatus: "해당 없음", status: "접수 중", reviewStatus: "공개", isTest: false, rules: [],
};

function send(body: unknown, headers: Record<string, string> = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const all: Record<string, string> = { "x-timestamp": timestamp, "x-signature": signHelperRequest(secret, timestamp, HELPER_PATH, raw), ...headers };
  const out = { status: 200, body: undefined as unknown };
  const res = { set: () => res, status: (code: number) => { out.status = code; return res; }, json: (value: unknown) => { out.body = value; return res; } };
  const req = { body: raw, get: (name: string) => all[name.toLowerCase()] };
  return helperHandler(req as unknown as Request, res as unknown as Response).then(() => out);
}

describe("POST /api/internal/helper", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it("서명이 맞으면 DB의 정리된 공고로 인사를 돌려준다", async () => {
    vi.stubEnv("CRM_APP_PROFILE_SECRET", secret);
    mocks.query.mockResolvedValue({ rows: [{ data: benefit }] });
    const out = await send({ action: "greet", benefitId: "bizinfo-1", docs: { uploaded: [], missing: ["사업자등록증명"] } });
    expect(out.status).toBe(200);
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("iroun_benefits"), ["bizinfo-1"]);
    expect(out.body).toMatchObject({ benefitId: "bizinfo-1", messages: [{ type: "helper", ai: false }] });
  });

  it("서명이 틀리거나 브라우저에서 온 요청은 공고를 읽기 전에 거부한다", async () => {
    vi.stubEnv("CRM_APP_PROFILE_SECRET", secret);
    expect((await send({ action: "greet", benefitId: "bizinfo-1" }, { "x-signature": "0".repeat(64) })).status).toBe(401);
    expect((await send({ action: "greet", benefitId: "bizinfo-1" }, { origin: "https://go.irowoon.com" })).status).toBe(401);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("공용 키가 없으면 모든 요청을 거부한다", async () => {
    vi.stubEnv("CRM_APP_PROFILE_SECRET", "");
    vi.stubEnv("IROUN_HELPER_SECRET", "");
    expect((await send({ action: "greet", benefitId: "bizinfo-1" })).status).toBe(401);
  });

  it("전용 키(IROUN_HELPER_SECRET)가 있으면 그 키로 확인한다", async () => {
    vi.stubEnv("CRM_APP_PROFILE_SECRET", "d".repeat(64));
    vi.stubEnv("IROUN_HELPER_SECRET", secret);
    mocks.query.mockResolvedValue({ rows: [{ data: benefit }] });
    expect((await send({ action: "greet", benefitId: "bizinfo-1" })).status).toBe(200);
  });

  it("없는 공고는 404, 꺼진 상태의 질문은 503", async () => {
    vi.stubEnv("CRM_APP_PROFILE_SECRET", secret);
    mocks.query.mockResolvedValueOnce({ rows: [] });
    expect(await send({ action: "greet", benefitId: "nope" })).toMatchObject({ status: 404, body: { code: "HELPER_BENEFIT" } });
    mocks.query.mockResolvedValue({ rows: [{ data: benefit }] });
    expect(await send({ action: "chat", benefitId: "bizinfo-1", message: "얼마 받아요" })).toMatchObject({ status: 503, body: { code: "HELPER_OFF" } });
  });
});
