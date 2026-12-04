import { afterEach, describe, expect, it, vi } from "vitest";
import { aiReady, applyAi, aiReviewStatus, runAiStructuring, type AiResult } from "./ai-structure";
import { matchBenefit, type Benefit } from "./benefit-domain";

const mocks = vi.hoisted(() => ({
  candidates: vi.fn(), counts: vi.fn(), daily: vi.fn(), reserve: vi.fn(), processed: vi.fn(),
  claim: vi.fn(), status: vi.fn(), query: vi.fn(), release: vi.fn(),
}));
vi.mock("@workspace/db", () => ({ pool: { connect: async () => ({ query: mocks.query, release: mocks.release }) } }));
vi.mock("./ai-notice-input", () => ({
  getAiCandidates: mocks.candidates, getAiCandidateCounts: mocks.counts,
  getAiDailyUsage: mocks.daily, reserveAiDailyCall: mocks.reserve, markAiProcessed: mocks.processed,
}));
vi.mock("./public-feeds", () => ({
  claimFeedState: mocks.claim, storedFeedState: async () => ({}), storeFeedState: mocks.status,
}));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

const base: Benefit = {
  id: "bizinfo-PBLN_000000000000001", title: "[경기] 시흥시 소상공인 경영개선 지원", kind: "지원금", audience: "사업", category: "경영", region: "관할 확인 필요",
  agency: "경기도", sourceUrl: "https://www.bizinfo.go.kr/sii/siia/selectSIIA200Detail.do?pblancId=PBLN_000000000000001", sourceId: "PBLN_000000000000001",
  summary: "요약", support: "요약", calculation: "", checks: ["관할 지역·업종·지원대상·중복수혜·접수 여부를 원문에서 검토해야 합니다."], documents: [],
  startsAt: "", endsAt: "", checkedAt: "2026-10-19T00:00:00.000Z", budgetStatus: "확인 필요", status: "확인 필요", reviewStatus: "검토대기", isTest: false, rules: [],
};
const ai: AiResult = {
  is_business_support: true, is_loan_or_guarantee: false, region: "경기 시흥시", industries: ["음식점", "도소매"],
  max_employees: 4, min_employees: null, max_years_in_business: 7, min_years_in_business: null, max_revenue_won: 300000000, min_revenue_won: null,
  entity: "무관", target: ["소상공인"], max_amount_won: 3000000, starts_at: "2026-10-01", ends_at: "2026-11-30", documents: ["사업자등록증명"], summary: "점포 개선비 최대 300만원", unclear: [], fit_industries: ["음식점"], small_business_fit: 5,
};
const now = new Date("2026-10-19T03:00:00Z");
const profile = (biz: Record<string, unknown>) => ({ personal: {}, businesses: [{ id: "w", ...biz }], step: 0 }) as never;

describe("AI 공고 정리 회차 제한", () => {
  const queue = Array.from({ length: 55 }, (_, i) => ({
    benefit: { ...base, id: `${base.id}-${i}` }, input: `공식 원문 ${i}`, hash: `hash${i}`,
    kind: ["new", "unprocessed", "changed"][i % 3],
  }));

  function configure(initialUsage = 0) {
    let usage = initialUsage;
    vi.stubEnv("IROUN_AI_STRUCTURING_ENABLED", "true");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    mocks.query.mockResolvedValue({ rows: [{ locked: true }], rowCount: 1 });
    mocks.candidates.mockImplementation(async (limit: number) => queue.slice(0, limit));
    mocks.counts.mockResolvedValue({ new: 19, unprocessed: 18, changed: 18 });
    mocks.daily.mockImplementation(async () => usage);
    mocks.reserve.mockImplementation(async (limit: number) => usage < limit && ++usage > 0);
    mocks.processed.mockResolvedValue(true);
    mocks.status.mockResolvedValue(undefined);
  }

  const success = () => new Response(JSON.stringify({
    content: [{ type: "tool_use", name: "save_conditions", input: ai }],
    usage: { input_tokens: 10, output_tokens: 2 },
  }));

  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it("중지 상태에서 대기 목록도 읽거나 API를 호출하지 않음", async () => {
    vi.stubEnv("IROUN_AI_STRUCTURING_ENABLED", "false");
    const fetcher = vi.fn(async () => success());
    expect(await runAiStructuring(fetcher)).toMatchObject({ skipped: true });
    expect(mocks.candidates).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("정확히 저장한 메시지를 Haiku 5.5에 보내고 회차당 50건에서 종료", async () => {
    configure();
    vi.stubEnv("IROUN_AI_MAX_PER_RUN", "100");
    const fetcher = vi.fn(async (..._request: Parameters<typeof fetch>) => success());
    const round = await runAiStructuring(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(50);
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({
      model: "claude-haiku-5-5", thinking: { type: "disabled" },
      tool_choice: { type: "tool", name: "save_conditions" },
      messages: [{ role: "user", content: queue[0]?.input }],
    });
    // Haiku 5.5는 표본 추출 설정을 보내면 400 오류를 낸다.
    for (const key of ["temperature", "top_p", "top_k"]) expect(body).not.toHaveProperty(key);
    expect(round).toMatchObject({
      stopReason: "run_limit", done: 50, failed: 0, processed: { new: 17, unprocessed: 17, changed: 16 },
      tokens: { input: 500, output: 100 },
    });
  });

  it("재기동해도 DB에 저장된 일일 한도가 남은 1건에서 중단", async () => {
    configure(199);
    const fetcher = vi.fn(async () => success());
    expect(await runAiStructuring(fetcher)).toMatchObject({ stopReason: "daily_limit", done: 1 });
    expect(await runAiStructuring(fetcher)).toMatchObject({ stopReason: "daily_limit", done: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("같은 1회 실행 요청은 재시작이나 배포 중복으로 다시 호출하거나 회차 결과를 덮어쓰지 않음", async () => {
    configure(199);
    const requestId = "notice-run-20261204";
    const fetcher = vi.fn(async () => success());
    mocks.claim.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await runAiStructuring(fetcher, requestId)).toMatchObject({ done: 1, stopReason: "daily_limit" });
    expect(await runAiStructuring(fetcher, requestId)).toMatchObject({ skipped: true });
    expect(mocks.claim).toHaveBeenNthCalledWith(1, `ai-structuring:request:${requestId}`, { claimedAt: expect.any(String) });
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(mocks.status).toHaveBeenCalledWith("ai-structuring", expect.objectContaining({ requestId, done: 1 }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });

  it("출력이 한도에서 잘린 응답은 저장하지 않고 회차를 종료", async () => {
    configure();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      stop_reason: "max_tokens",
      content: [{ type: "tool_use", name: "save_conditions", input: ai }],
      usage: { input_tokens: 10, output_tokens: 2000 },
    })));
    expect(await runAiStructuring(fetcher)).toMatchObject({ stopReason: "api_error", done: 1, failed: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mocks.processed).not.toHaveBeenCalled();
  });

  it.each([400, 429, 529])("API 오류 %i에서 재시도나 다른 공고 호출 없이 종료", async (status) => {
    configure();
    const fetcher = vi.fn(async () => new Response("credit balance is too low", { status }));
    expect(await runAiStructuring(fetcher)).toMatchObject({ stopReason: "api_error", done: 1, failed: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mocks.processed).not.toHaveBeenCalled();
  });
});

describe("AI 공고 정리 실행 설정", () => {
  it("자동·수동 호출 모두 명시적으로 켜고 키가 있을 때만 준비된다", () => {
    const key = { ANTHROPIC_API_KEY: "test-key" };
    expect(aiReady(key)).toBe(false);
    expect(aiReady({ ...key, IROUN_AI_STRUCTURING_ENABLED: "false" })).toBe(false);
    expect(aiReady({ ...key, IROUN_AI_STRUCTURING_ENABLED: "true" })).toBe(true);
    expect(aiReady({ IROUN_AI_STRUCTURING_ENABLED: "true", ANTHROPIC_API_KEY: " " })).toBe(false);
  });
});

describe("AI 공고 정리 반영", () => {
  const b = applyAi(base, ai, "claude-haiku-5-5", now);
  it("지역·조건·금액·기간을 채운다", () => {
    expect(b.region).toBe("경기 시흥시");
    expect(b.rules.map((r) => r.field)).toEqual(["industry", "employees", "openedAt", "revenue"]);
    expect(b.maxAmount).toBe(3000000);
    expect(b.status).toBe("접수 중");
    expect(b.checks).toEqual([]);
    expect(b.extraction?.ai?.version).toBe(4);
    expect(b.fit).toEqual({ industries: ["음식점"], small: 5 });
  });
  it("조건이 맞는 사업장은 조건 일치, 다른 지역·업종은 제외", () => {
    const ok = matchBenefit(b, profile({ industry: "음식점", province: "경기도", district: "시흥시", openedYear: 2024, revenue: "1억~3억 원", employeeBand: "1~4명" }), now)[0]!;
    expect(ok.result).toBe("조건 일치");
    expect(matchBenefit(b, profile({ industry: "제조", province: "경기도", district: "시흥시", openedYear: 2024, revenue: "1억~3억 원", employeeBand: "1~4명" }), now)[0]!.result).toBe("대상 제외");
    expect(matchBenefit(b, profile({ industry: "음식점", province: "경기도", district: "수원시", openedYear: 2024, revenue: "1억~3억 원", employeeBand: "1~4명" }), now)[0]!.result).toBe("대상 제외");
  });
  it("여러 시·군·구로 제한된 공고는 그 밖의 시·군·구를 제외한다", () => {
    const m = applyAi(base, { ...ai, region: "경기", districts: ["의정부시", "경기 구리시"] }, "m", now);
    expect(m.region).toBe("경기");
    const biz = { industry: "음식점", province: "경기도", openedYear: 2024, revenue: "1억~3억 원", employeeBand: "1~4명" };
    expect(matchBenefit(m, profile({ ...biz, district: "부천시" }), now)[0]!.result).toBe("대상 제외");
    expect(matchBenefit(m, profile({ ...biz, district: "구리시" }), now)[0]!.result).toBe("조건 일치");
    expect(applyAi(base, { ...ai, region: "경기", districts: ["부천시"] }, "m", now).region).toBe("경기 부천시");
    // 시·도 이름은 시·군·구 목록에서 뺀다
    expect(applyAi(base, { ...ai, region: "서울", districts: ["서울특별시", "강동구"] }, "m", now).region).toBe("서울 강동구");
    expect(applyAi(base, { ...ai, region: "대구", districts: ["대구", "수성구", "남구"] }, "m", now).rules.find((r) => r.field === "district")?.value).toEqual(["수성구", "남구"]);
  });
  it("정밀 조건: 청년·여성·법인·예비창업자 전용을 조건으로 저장하고 판정한다", () => {
    const m = applyAi(base, { ...ai, industries: [], max_employees: null, max_years_in_business: null, max_revenue_won: null, entity: "법인", representative_max_age: 39, woman_owned_only: true }, "m", now);
    expect(m.rules.map((r) => r.field)).toEqual(["entity", "age", "womanOwned"]);
    const biz = { province: "경기도", district: "시흥시", openedYear: 2024 };
    const who = (personal: Record<string, unknown>, b: Record<string, unknown>) => ({ personal, businesses: [{ id: "w", ...biz, ...b }], step: 0 }) as never;
    expect(matchBenefit(m, who({ birthYear: 1995 }, { entity: "법인", womanOwned: "예" }), now)[0]!.result).toBe("조건 일치");
    expect(matchBenefit(m, who({ birthYear: 1970 }, { entity: "법인", womanOwned: "예" }), now)[0]!.result).toBe("대상 제외");
    expect(matchBenefit(m, who({ birthYear: 1995 }, { entity: "개인", womanOwned: "예" }), now)[0]!.result).toBe("대상 제외");
    expect(matchBenefit(m, who({ birthYear: 1995 }, { entity: "법인", womanOwned: "아니오" }), now)[0]!.result).toBe("대상 제외");
    // 정밀 조건을 안 고른 무료 고객은 빠지지 않고 '추가 확인 필요'
    expect(matchBenefit(m, who({}, {}), now)[0]!.result).toBe("추가 확인 필요");
    const pre = applyAi(base, { ...ai, industries: [], max_employees: null, max_years_in_business: null, max_revenue_won: null, pre_startup_only: true }, "m", now);
    expect(matchBenefit(pre, who({}, {}), now)[0]!.result).toBe("대상 제외");
  });
  it("자격 제한이 없다고 확인된 공고는 조건 일치", () => {
    const open = applyAi({ ...base, checks: [] }, { ...ai, industries: [], max_employees: null, max_years_in_business: null, max_revenue_won: null, open_to_all: true }, "m", now);
    expect(open.openToAll).toBe(true);
    expect(matchBenefit(open, profile({ province: "경기도", district: "시흥시" }), now)[0]!.result).toBe("조건 일치");
  });
  it("사업자 지원이 아니거나 대출이면 비공개", () => {
    expect(aiReviewStatus(base, b, { ...ai, is_business_support: false })).toBe("비공개");
    expect(aiReviewStatus(base, b, { ...ai, is_loan_or_guarantee: true })).toBe("비공개");
    expect(aiReviewStatus(base, b, ai)).toBe("공개");
  });
});
