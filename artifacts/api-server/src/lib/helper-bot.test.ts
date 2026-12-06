import { afterEach, describe, expect, it, vi } from "vitest";
import { ruleKey, type Benefit } from "./benefit-domain";
import { applyAi, type AiResult } from "./ai-structure";
import { signHelperRequest, trustedHelperRequest } from "./helper-auth";
import { handleHelper, helperStatus, mergeFacts, resetHelperLimits, RECHECK_LABEL, type HelperRequest, type HelperResponse } from "./helper-bot";

vi.mock("@workspace/db", () => ({ pool: { connect: async () => ({}), query: async () => ({ rows: [] }) } }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

const now = new Date("2026-12-04T03:00:00Z");
const raw: Benefit = {
  id: "bizinfo-PBLN_000000000000001", title: "시흥시 소상공인 경영개선 지원", kind: "지원금", audience: "사업", category: "경영", region: "관할 확인 필요",
  agency: "경기도", sourceUrl: "https://www.bizinfo.go.kr/sii/siia/selectSIIA200Detail.do?pblancId=PBLN_000000000000001", sourceId: "PBLN_000000000000001",
  summary: "요약", support: "점포 환경 개선비를 지원합니다.", calculation: "", checks: [], documents: [],
  startsAt: "", endsAt: "", checkedAt: "2026-12-01T00:00:00.000Z", budgetStatus: "확인 필요", status: "확인 필요", reviewStatus: "공개", isTest: false, rules: [],
};
const ai: AiResult = {
  is_business_support: true, is_loan_or_guarantee: false, region: "경기 시흥시", industries: ["음식점", "도소매"],
  max_employees: 4, min_employees: null, max_years_in_business: null, min_years_in_business: null, max_revenue_won: 300000000, min_revenue_won: null,
  entity: "무관", target: ["소상공인"], max_amount_won: 3000000, starts_at: "2026-12-01", ends_at: "2026-12-31", documents: ["사업자등록증명", "견적서"],
  summary: "점포 개선비를 최대 300만 원까지 지원해요.", unclear: [], fit_industries: ["음식점"], small_business_fit: 5,
};
// AI 공고 정리가 실제로 저장하는 형태 그대로 만든다.
const benefit = applyAi(raw, ai, "claude-haiku-5-5", now);
const fits = { province: "경기", district: "시흥시", industry: "음식점", employees: 2, revenueWon: 80_000_000 };
const env = { IROUN_HELPER_ENABLED: "true", IROUN_HELPER_API_KEY: "test-key" } as NodeJS.ProcessEnv;
const loadBenefit = async (id: string) => (id === benefit.id ? benefit : null);
const text = (data: unknown) => new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(data) }], usage: { input_tokens: 900, output_tokens: 120 } }));
const answer = { title: "지원 금액", summary: "최대 300만 원까지 지원해요.", points: [{ label: "지원액", text: "점포 개선비 최대 300만 원" }], note: "", ask: "", source: "최대지원금액", needsStaff: false, open: "", suggestions: [] };
const call = (input: Partial<HelperRequest>, fetcher?: typeof fetch): Promise<HelperResponse> =>
  handleHelper({ action: "chat", benefitId: benefit.id, ...input } as HelperRequest, { loadBenefit, fetcher, now: () => now, env });

afterEach(() => { resetHelperLimits(); vi.clearAllMocks(); });

describe("이로운도우미 자격 상태(코드 판정)", () => {
  it("조건이 모두 맞아도 예산·접수 확인이 남으면 담당자 확인", () => {
    const status = helperStatus({ ...benefit, budgetStatus: "확인 필요" }, fits, [], now);
    expect(status.kind).toBe("review");
    expect(status.unknowns.join(" ")).toContain("예산");
  });
  it("조건표가 모두 맞고 남은 확인 사항이 없으면 통과", () => {
    expect(helperStatus(benefit, fits, [], now).kind).toBe("passed");
  });
  it("'잘 모르겠어요'로 건너뛴 조건이 있으면 통과가 아니라 담당자 확인", () => {
    expect(helperStatus(benefit, fits, ["rule:x"], now).kind).toBe("review");
  });
  it("사업장이 다른 지역이면 대상 제외", () => {
    expect(helperStatus(benefit, { ...fits, province: "서울", district: "마포구" }, [], now).kind).toBe("failed");
  });
  it("직원 수가 기준을 넘으면 대상 제외", () => {
    const status = helperStatus(benefit, { ...fits, employees: 9 }, [], now);
    expect(status.kind).toBe("failed");
    expect(status.exclusions.join(" ")).toContain("상시근로자 4명 이하");
  });
  it("연매출 3억 원은 '이하' 기준에 맞고 3억 1원은 벗어남", () => {
    expect(helperStatus(benefit, { ...fits, revenueWon: 300_000_000 }, [], now).kind).not.toBe("failed");
    expect(helperStatus(benefit, { ...fits, revenueWon: 300_000_001 }, [], now).kind).toBe("failed");
  });
  it("정보가 없으면 지역부터, 그다음 조건표를 하나씩 묻는다", () => {
    expect(helperStatus(benefit, {}, [], now).next?.key).toBe("region");
    expect(helperStatus(benefit, { province: "경기" }, [], now).next?.key).toBe("district");
    const next = helperStatus(benefit, { province: "경기", district: "시흥시" }, [], now).next;
    expect(next?.key).toBe(`rule:${ruleKey(benefit.rules[0]!)}`);
    expect(next?.choices).toEqual(["예", "아니오", "잘 모르겠어요"]);
  });
  it("마감된 공고는 신청 불가", () => {
    expect(helperStatus({ ...benefit, status: "마감" }, fits, [], now).kind).toBe("closed");
  });
  it("허용되지 않은 값은 버린다", () => {
    expect(mergeFacts({}, { hacked: true, employees: -3, industry: "우주산업", womanOwned: "maybe", revenueWon: "많음" }, now)).toEqual({});
    expect(mergeFacts({ employees: 2 }, { employees: null, province: "경기도" }, now)).toEqual({ province: "경기" });
  });
});

describe("이로운도우미 요청 처리", () => {
  it("인사는 AI 없이 나가고 서류 상태와 재확인 버튼을 담는다", async () => {
    const fetcher = vi.fn();
    const res = await call({ action: "greet", docs: { uploaded: ["사업자등록증명"], missing: ["견적서"] } }, fetcher as unknown as typeof fetch);
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.messages[0]).toMatchObject({ ai: false, suggestions: expect.arrayContaining([RECHECK_LABEL]) });
    expect(res.messages[0]!.summary).toContain("궁금한 점을 말씀해 주세요");
    expect(res.messages[0]!.points[0]!.text).toContain("견적서");
    expect(res.messages[0]!.suggestions).toHaveLength(2);
  });

  it("일반 질문은 Claude Sonnet 5.5가 답하고, 이 모델이 거부하는 설정을 보내지 않는다", async () => {
    const fetcher = vi.fn(async (..._args: Parameters<typeof fetch>) => text(answer));
    const res = await call({ message: "얼마 받아요?", history: [{ role: "customer", text: "안녕하세요" }] }, fetcher);
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body).toMatchObject({ model: "claude-sonnet-5-5", thinking: { type: "between_tools" }, output_config: { effort: "low" } });
    for (const key of ["temperature", "top_p", "top_k", "tool_choice"]) expect(body).not.toHaveProperty(key);
    expect(body.system[0].text).toContain("시흥시 소상공인 경영개선 지원");
    expect(body.messages[0].content).toContain("[고객 질문] 얼마 받아요?");
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0]).toMatchObject({ ai: true, summary: "최대 300만 원까지 지원해요." });
    expect(res.usage).toMatchObject({ model: "claude-sonnet-5-5", input: 900, output: 120 });
  });

  it("재확인: 버튼 답변은 AI 호출 없이 다음 질문으로 넘어간다", async () => {
    const fetcher = vi.fn();
    const started = await call({ message: RECHECK_LABEL, facts: { province: "경기", district: "시흥시" } }, fetcher as unknown as typeof fetch);
    expect(started.recheck).toMatchObject({ active: true });
    expect(started.messages[0]!.suggestions).toEqual(["예", "아니오"]);
    expect(started.messages[0]!.note).toContain("‘잘 모르겠어요’라고 입력");
    const unknown = await call({ message: "잘 모르겠어요", facts: started.facts, recheck: started.recheck }, fetcher as unknown as typeof fetch);
    expect(unknown.recheck.skipped).toContain(started.recheck.key);
    const next = await call({ message: "예", facts: started.facts, recheck: started.recheck }, fetcher as unknown as typeof fetch);
    expect(Object.values(next.facts.confirmations ?? {})[0]).toMatchObject({ answer: "예" });
    expect(next.recheck.key).not.toBe(started.recheck.key);
    const stop = await call({ message: "아니오", facts: next.facts, recheck: next.recheck }, fetcher as unknown as typeof fetch);
    expect(stop.messages[0]!.title).toBe("조건이 맞지 않아요");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("질문과 무관한 상담 시간은 제거하고 공고의 접수 마감은 남긴다", async () => {
    const fetcher = vi.fn(async () => text({ ...answer,
      points: [{ label: "시간", text: "담당자 상담 시간은 평일 09:00~18:00이에요." },
        { label: "마감", text: "접수 마감은 12월 31일 오후 6시예요." }],
      note: "담당자 상담 시간은 평일 오전 9시부터 오후 6시까지예요. 공고의 서류를 먼저 준비해 주세요.",
      suggestions: ["서류는 어디에 올리나요?", "서류는 어디에 올리나요?", "언제까지 신청해요?", "지원금은 얼마예요?"],
    }));
    const res = await call({ message: "필요한 서류를 알려 주세요" }, fetcher);
    expect(res.messages[0]!.points).toEqual([{ label: "마감", text: "접수 마감은 12월 31일 오후 6시예요." }]);
    expect(res.messages[0]!.note).toBe("공고의 서류를 먼저 준비해 주세요.");
    expect(res.messages[0]!.suggestions).toEqual(["서류는 어디에 올리나요?", "언제까지 신청해요?"]);
    expect(JSON.stringify(res.messages)).not.toContain("09:00");
  });

  it("담당자에게 제출할 시각은 상담시간으로 오인해 지우지 않는다", async () => {
    const deadline = "신청 서류는 금요일 오후 5시까지 담당자에게 제출해야 해요.";
    const response = { ...answer, title: "제출 기한", summary: deadline, points: [{ label: "제출", text: deadline }] };
    const res = await call({ message: "서류는 어떻게 준비해요?" }, vi.fn(async () => text(response)));
    expect(res.messages[0]!.summary).toBe(deadline);
    expect(res.messages[0]!.points).toEqual(response.points);
    expect(res.messages[0]!.ai).toBe(true);
  });

  it("상담시간과 제출 기한이 한 문장에 섞여 있으면 제목까지 그대로 보존한다", async () => {
    const mixed = "담당자 상담 시간은 평일 09:00~18:00이고 서류는 금요일까지 제출해 주세요.";
    const response = { ...answer, title: "상담 시간", summary: mixed, points: [{ label: "상담 시간", text: mixed }], note: mixed };
    const res = await call({ message: "처리 방법을 알려 주세요" }, vi.fn(async () => text(response)));
    expect(res.messages[0]).toMatchObject({ title: "상담 시간", summary: mixed, points: response.points, note: mixed, ai: true });
  });

  it.each(["담당자 상담 시간은 어떻게 돼요?", "운영시간이 언제예요?", "주말에도 상담할 수 있나요?"])("시간을 직접 묻는 질문은 답한다: %s", async (question) => {
    const response = { ...answer, title: "상담 시간", summary: "담당자 상담 시간은 평일 09:00~18:00이에요.", points: [] };
    const res = await call({ message: question }, vi.fn(async () => text(response)));
    expect(res.messages[0]!.summary).toBe(response.summary);
  });

  it("상담 시간의 후속 질문은 맥락을 유지한다", async () => {
    const response = { ...answer, summary: "담당자 상담 시간은 평일 09:00~18:00이에요.", points: [] };
    const res = await call({ message: "그럼 몇 시까지예요?", history: [{ role: "helper", text: "담당자 상담 시간을 안내해 드릴게요." }] }, vi.fn(async () => text(response)));
    expect(res.messages[0]!.summary).toBe(response.summary);
  });

  it("재확인: 글로 답하면 Claude가 도구를 부르고 코드가 판정한다", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ stop_reason: "tool_use", content: [{ type: "thinking", thinking: "…", signature: "sig" }, { type: "tool_use", id: "toolu_1", name: "check_eligibility", input: { facts: { employees: 9 } } }], usage: { input_tokens: 800, output_tokens: 40 } })))
      .mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        expect(body.messages[1].content[0]).toMatchObject({ type: "thinking", signature: "sig" });
        expect(body.messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
        expect(body.messages[2].content[0].content).toContain("대상 제외");
        return text({ ...answer, title: "직원 수", summary: "직원이 9명이면 기준을 넘어요." });
      });
    const res = await call({ message: "직원은 아홉 명이에요", facts: fits, recheck: { active: true, key: "region", skipped: [] } }, fetcher as unknown as typeof fetch);
    expect(res.facts.employees).toBe(9);
    expect(res.messages.at(-1)!.title).toBe("조건이 맞지 않아요");
    expect(res.messages.at(-1)!.ai).toBe(false);
  });

  it("전화번호가 들어오면 AI에 보내지 않고 가린다", async () => {
    const fetcher = vi.fn();
    const res = await call({ message: "제 번호는 010-1234-5678 이에요" }, fetcher as unknown as typeof fetch);
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.customerText).toBe("민감한 정보가 포함된 메시지");
    expect(JSON.stringify(res)).not.toContain("1234");
  });

  it("Claude가 실패하거나 형식이 틀리면 대체 안내를 보낸다", async () => {
    const down = await call({ message: "마감 언제예요" }, vi.fn(async () => new Response("spend limit reached", { status: 400 })) as unknown as typeof fetch);
    expect(down.messages[0]).toMatchObject({ ai: false, title: "잠시 답변이 어려워요", needsStaff: true });
    const broken = await call({ message: "마감 언제예요" }, vi.fn(async () => new Response(JSON.stringify({ content: [{ type: "text", text: "죄송합니다" }] }))) as unknown as typeof fetch);
    expect(broken.messages[0]!.title).toBe("잠시 답변이 어려워요");
  });

  it("꺼져 있거나 한도를 넘으면 Claude를 부르지 않는다", async () => {
    const fetcher = vi.fn(async () => text(answer));
    await expect(handleHelper({ action: "chat", benefitId: benefit.id, message: "얼마" }, { loadBenefit, fetcher, now: () => now, env: { ANTHROPIC_API_KEY: "k" } as NodeJS.ProcessEnv })).rejects.toMatchObject({ status: 503, code: "HELPER_OFF" });
    const capped = { ...env, IROUN_HELPER_MAX_PER_DAY: "1" } as NodeJS.ProcessEnv;
    await handleHelper({ action: "chat", benefitId: benefit.id, message: "얼마" }, { loadBenefit, fetcher, now: () => now, env: capped });
    await expect(handleHelper({ action: "chat", benefitId: benefit.id, message: "얼마" }, { loadBenefit, fetcher, now: () => now, env: capped })).rejects.toMatchObject({ status: 429, code: "HELPER_DAILY_LIMIT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("없는 지원사업은 404", async () => {
    await expect(handleHelper({ action: "greet", benefitId: "nope" }, { loadBenefit, now: () => now, env })).rejects.toMatchObject({ status: 404 });
  });

  it("회사 요청 요약: 조건·서류·남은 확인 사항을 담는다", async () => {
    const res = await call({ action: "request", facts: { ...fits, employees: 9 }, docs: { uploaded: ["사업자등록증명"], missing: ["견적서"] }, conditionChecked: true });
    expect(res.requestSummary).toMatchObject({ conditionChecked: true, recheck: "조건 불일치", docs: { missing: ["견적서"] } });
    expect(res.requestSummary!.open.join(" ")).toContain("미제출 서류: 견적서");
    expect(res.requestSummary!.open.join(" ")).toContain("상시근로자 4명 이하");
    expect(res.requestSummary!.known).toContainEqual({ label: "직원 수", text: "9명" });
    expect(res.recheck.active).toBe(false);
  });
});

describe("이로운도우미 요청 서명", () => {
  const secret = "a".repeat(64);
  const path = "/api/internal/helper";
  const body = Buffer.from(JSON.stringify({ action: "greet", benefitId: "x" }));
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const signature = signHelperRequest(secret, timestamp, path, body);
  it("올바른 서명만 통과", () => {
    expect(trustedHelperRequest({ timestamp, signature, path, raw: body }, secret, now.getTime())).toBe(true);
    expect(trustedHelperRequest({ timestamp, signature, path, raw: Buffer.from("{}") }, secret, now.getTime())).toBe(false);
    expect(trustedHelperRequest({ timestamp, signature, path: "/api/other", raw: body }, secret, now.getTime())).toBe(false);
    expect(trustedHelperRequest({ timestamp, signature, path, raw: body }, "b".repeat(64), now.getTime())).toBe(false);
  });
  it("오래된 요청·브라우저 요청·미설정은 거부", () => {
    expect(trustedHelperRequest({ timestamp, signature, path, raw: body }, secret, now.getTime() + 301000)).toBe(false);
    expect(trustedHelperRequest({ timestamp, signature, path, raw: body, origin: "https://go.irowoon.com" }, secret, now.getTime())).toBe(false);
    expect(trustedHelperRequest({ timestamp, signature, path, raw: body }, "", now.getTime())).toBe(false);
  });
});


describe("PR 검토 회귀", () => {
  it("공고 정리 키를 챗봇 키로 쓰지 않는다", async () => {
    const fetcher = vi.fn();
    await expect(handleHelper({action:"chat",benefitId:benefit.id,message:"얼마예요?"}, {
      loadBenefit,fetcher,now:()=>now,env:{IROUN_HELPER_ENABLED:"true",ANTHROPIC_API_KEY:"notice-only"},
    })).rejects.toMatchObject({status:503});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("DB의 AI 정리만 전송하고 원문·옛 산정문을 제외한다", async () => {
    const fetcher=vi.fn(async (..._args: Parameters<typeof fetch>)=>text(answer));
    await handleHelper({action:"chat",benefitId:benefit.id,message:"얼마예요?"}, {
      loadBenefit:async()=>({...benefit,support:"RAW_ORIGINAL_SECRET",calculation:"LEGACY_CALCULATION_SECRET"}),fetcher,now:()=>now,env,
    });
    const sent=JSON.stringify(fetcher.mock.calls);
    expect(sent).not.toContain("RAW_ORIGINAL_SECRET");
    expect(sent).not.toContain("LEGACY_CALCULATION_SECRET");
  });
  it("정리되지 않은 수집 공고는 Claude에 보내지 않는다", async () => {
    const fetcher=vi.fn();
    const res=await handleHelper({action:"chat",benefitId:raw.id,message:"얼마예요?"}, {loadBenefit:async()=>raw,fetcher,now:()=>now,env});
    expect(res.messages[0]?.needsStaff).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("추출에 미확인 조건이 남으면 통과로 표시하지 않는다", () => {
    expect(helperStatus({...benefit,extraction:{...benefit.extraction!,cautions:["중복 지원 기준 미확인"]}},fits,[],now).kind).toBe("review");
  });
  it("도구 왕복도 호출 상한에 포함한다", async () => {
    const fetcher=vi.fn(async()=>Response.json({stop_reason:"tool_use",content:[{type:"tool_use",id:"tool-1",name:"check_eligibility",input:{facts:{employees:2}}}]}));
    await expect(handleHelper({action:"chat",benefitId:benefit.id,message:"직원이 두 명이에요"},{
      loadBenefit,fetcher,now:()=>now,env:{...env,IROUN_HELPER_MAX_PER_DAY:"1"},
    })).rejects.toMatchObject({status:429});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("일반 문의는 가상의 지원사업 자격 통과로 처리하지 않는다", async () => {
    const loader=vi.fn();
    const res=await handleHelper({action:"request",benefitId:"helper-general"},{loadBenefit:loader,now:()=>now,env});
    expect(loader).not.toHaveBeenCalled();
    expect(res.requestSummary?.recheck).toBe("담당자 확인 필요");
  });
});

