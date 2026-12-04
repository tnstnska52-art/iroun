/**
 * AI 공고 정리: DB에 저장된 공식 공고 원문을 읽어 고객 조건 비교에 쓰는 항목을 뽑는다.
 *
 * - IROUN_AI_STRUCTURING_ENABLED=true와 ANTHROPIC_API_KEY가 모두 설정됐을 때만 호출한다.
 * - 원문에 적힌 내용만 쓰게 지시하고, 못 찾은 항목은 비워 둔다(추정 금지).
 * - 뽑은 결과로 지역·조건(rules)·금액·기간·서류를 채운다.
 * - IROUN_AI_AUTO_PUBLISH 가 "false" 가 아니면: 사업자 지원사업이고 대출·보증이 아니며
 *   기간이 지나지 않은 공고는 공개, 사업자 대상이 아니거나 대출·보증이면 비공개로 바꾼다.
 * - 고객 조회에는 AI 를 쓰지 않는다. 여기서 한 번 정리해 둔 조건표와 비교만 한다.
 */
import { pool } from "@workspace/db";
import { audit } from "./benefit-store";
import { benefitSchema, excludedCategory, publicBenefit, type Benefit } from "./benefit-domain";
import { logger } from "./logger";
import { getAiCandidateCounts, getAiCandidates, getAiDailyUsage, markAiProcessed, reserveAiDailyCall, type AiCandidate } from "./ai-notice-input";
import { claimFeedState, storedFeedState, storeFeedState } from "./public-feeds";

type Rule = Benefit["rules"][number];

/** 앱·홈페이지에서 고르는 업종 목록과 같아야 한다. */
export const AI_INDUSTRIES = ["음식점", "도소매", "서비스", "제조", "건설", "운수", "숙박", "교육", "보건·복지", "정보통신", "농림어업", "기타"] as const;
const PROVINCE_KEYS = ["전국", "서울", "부산", "대구", "인천", "광주", "대전", "울산", "세종", "경기", "강원", "충북", "충남", "전북", "전남", "경북", "경남", "제주"];
export const AI_VERSION = 4;
// Haiku 5.5: 100만 토큰당 입력 $0.10 / 출력 $0.50 (Haiku 4.5는 $1 / $5).
// 이 모델은 temperature·top_p·top_k를 받지 않고, 같은 글도 토큰 수가 더 많이 잡힌다.
// https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide
const MODEL = "claude-haiku-5-5";
const MAX_OUTPUT_TOKENS = 2000;
export const AI_INTERVAL_MINUTES = 60;

export interface AiResult {
  is_business_support: boolean;
  is_loan_or_guarantee: boolean;
  region: string;
  industries: string[];
  max_employees: number | null;
  min_employees: number | null;
  max_years_in_business: number | null;
  min_years_in_business: number | null;
  max_revenue_won: number | null;
  min_revenue_won: number | null;
  entity: "개인" | "법인" | "무관";
  target: string[];
  max_amount_won: number | null;
  starts_at: string | null;
  ends_at: string | null;
  documents: string[];
  summary: string;
  unclear: string[];
  fit_industries: string[];
  small_business_fit: number;
  districts?: string[];
  representative_max_age?: number | null;
  representative_min_age?: number | null;
  woman_owned_only?: boolean;
  pre_startup_only?: boolean;
  open_to_all?: boolean;
}

const TOOL = {
  name: "save_conditions",
  description: "공고 원문에서 읽은 지원 조건을 저장한다. 원문에 없는 값은 null 또는 빈 배열로 둔다.",
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["is_business_support", "is_loan_or_guarantee", "region", "industries", "max_employees", "min_employees", "max_years_in_business", "min_years_in_business", "max_revenue_won", "min_revenue_won", "entity", "target", "max_amount_won", "starts_at", "ends_at", "documents", "summary", "unclear", "fit_industries", "small_business_fit", "districts", "representative_max_age", "representative_min_age", "woman_owned_only", "pre_startup_only", "open_to_all"],
    properties: {
      is_business_support: { type: "boolean", description: "사업자(소상공인·중소기업·스타트업 등)가 신청하는 지원사업이면 true. 개인·가구 복지, 행사 안내, 기관 내부 공고, 수요조사·설문만이면 false." },
      is_loan_or_guarantee: { type: "boolean", description: "대출·융자·보증·이자 지원·이차보전이 주된 내용이면 true." },
      region: { type: "string", description: `지원 대상 사업장 소재지. 형식: "전국" 또는 시·도 약칭(${PROVINCE_KEYS.slice(1).join(", ")}) 또는 "시·도약칭 시군구명"(예: "경기 시흥시"). 원문에 지역 제한이 없으면 "전국". 주관기관이 지자체·지역 기관이고 '관내/도내/시내 소재 기업' 대상이면 그 지역.` },
      representative_max_age: { type: ["integer", "null"], description: "대표자 나이 상한(만 나이). 예: '청년(만 39세 이하) 대표' → 39. 없으면 null." },
      representative_min_age: { type: ["integer", "null"], description: "대표자 나이 하한(만 나이). 예: '만 40세 이상 중장년' → 40. 없으면 null." },
      woman_owned_only: { type: "boolean", description: "여성 대표(여성기업)만 신청할 수 있으면 true. 여성 우대·가점만 있으면 false." },
      pre_startup_only: { type: "boolean", description: "사업자등록 전 예비창업자만 신청할 수 있고 이미 사업 중인 사업자는 신청할 수 없으면 true." },
      open_to_all: { type: "boolean", description: "원문을 읽어 보니 지역 외에 업종·규모·업력·매출·대표자 등 별도 자격 제한 없이 사업자 누구나 신청할 수 있다고 확인되면 true. 원문에 자격이 안 보여 모르는 경우는 false." },
      districts: { type: "array", items: { type: "string" }, description: "지원 대상 사업장이 특정 시·군·구로 제한되면 그 이름 전부(예: '의정부시·구리시 소재 음식점' → [\"의정부시\", \"구리시\"]). 시·도 전체나 전국이면 빈 배열. 주관기관 소재지가 아니라 '지원 대상' 지역만." },
      industries: { type: "array", items: { type: "string", enum: [...AI_INDUSTRIES] }, description: "지원 대상 업종이 특정되면 해당하는 것만. 업종 제한이 없으면 빈 배열." },
      max_employees: { type: ["integer", "null"], description: "상시근로자 수 상한(명). 예: '상시근로자 10인 미만' → 9. 없으면 null." },
      min_employees: { type: ["integer", "null"], description: "상시근로자 수 하한(명). 없으면 null." },
      max_years_in_business: { type: ["number", "null"], description: "업력 상한(년). 예: '창업 7년 이내' → 7. 없으면 null." },
      min_years_in_business: { type: ["number", "null"], description: "업력 하한(년). 예: '업력 3년 이상' → 3. 없으면 null." },
      max_revenue_won: { type: ["integer", "null"], description: "연매출 상한(원). 없으면 null." },
      min_revenue_won: { type: ["integer", "null"], description: "연매출 하한(원). 없으면 null." },
      entity: { type: "string", enum: ["개인", "법인", "무관"], description: "개인사업자만/법인만 대상이면 그 값, 아니면 무관." },
      target: { type: "array", items: { type: "string", enum: ["소상공인", "소기업", "중소기업", "중견기업", "스타트업", "예비창업자", "수출기업", "기타"] } },
      max_amount_won: { type: ["integer", "null"], description: "기업 1곳당 최대 지원 금액(원). 총 사업예산이 아니라 업체당 한도. 없으면 null." },
      starts_at: { type: ["string", "null"], description: "신청 시작일 YYYY-MM-DD. 없으면 null." },
      ends_at: { type: ["string", "null"], description: "신청 마감일 YYYY-MM-DD. 예산 소진 시까지·상시면 null." },
      documents: { type: "array", items: { type: "string" }, description: "신청 제출 서류 이름(최대 12개)." },
      summary: { type: "string", description: "사장님이 이해하기 쉬운 지원 내용 요약 2문장 이내." },
      unclear: { type: "array", items: { type: "string" }, description: "원문에서 확인하지 못한 중요한 자격 조건(최대 5개)." },
      fit_industries: { type: "array", items: { type: "string", enum: [...AI_INDUSTRIES] }, description: "자격 제한과 별개로, 이 사업이 실제로 쓸모 있는 업종(최대 4개). 예: 음식점 위생시설 지원 → 음식점, 해외인증·수출 → 제조, SW 개발 → 정보통신. '음식점'은 손님에게 음식을 파는 식당·카페·외식업만 뜻한다. 식품 제조·가공·소스 개발·식품 수출은 '제조'다. 업종과 무관하게 모든 자영업자에게 쓸모 있으면(카드수수료·노무·경영 기초) 빈 배열." },
      small_business_fit: { type: "integer", minimum: 1, maximum: 5, description: "동네 가게·1~4인 소상공인이 실제로 신청해 혜택을 볼 가능성. 5=소상공인 전용·서류 간단, 3=중소기업 일반, 1=연구개발·대규모 컨소시엄·기술기업 전용." },
    },
  },
} as const;

const SYSTEM = [
  "너는 대한민국 정부·지자체 지원사업 공고를 읽고 신청 자격을 구조화하는 담당자다.",
  "반드시 원문에 적힌 내용만 사용한다. 추측하거나 일반 상식으로 채우지 않는다.",
  "값을 찾지 못하면 null 또는 빈 배열로 두고, 중요한 것은 unclear 에 적는다.",
  "금액은 원 단위 정수로 바꾼다(예: 3천만원 → 30000000). 업체당 한도가 아닌 총예산은 max_amount_won 에 넣지 않는다.",
].join("\n");

export const aiReady = (env: NodeJS.ProcessEnv = process.env) =>
  env.IROUN_AI_STRUCTURING_ENABLED === "true" && !!env.ANTHROPIC_API_KEY?.trim();

type Tokens = { input: number; output: number; cacheCreationInput: number; cacheReadInput: number };
const emptyTokens = (): Tokens => ({ input: 0, output: 0, cacheCreationInput: 0, cacheReadInput: 0 });
const tokenCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;

async function callClaude(input: string, fetcher: typeof fetch, tokens: Tokens): Promise<AiResult> {
  const res = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY!.trim(),
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      // 생각 토큰도 출력 요금으로 청구되므로 끈다. 지정 도구 호출은 그대로 강제한다.
      model: MODEL, max_tokens: MAX_OUTPUT_TOKENS, thinking: { type: "disabled" }, system: SYSTEM,
      tools: [TOOL], tool_choice: { type: "tool", name: TOOL.name },
      messages: [{ role: "user", content: input }],
    }),
  });
  if (!res.ok) {
    const body = res.status === 400 ? await res.text().catch(() => "") : "";
    if (/credit balance|insufficient credit|billing/i.test(body)) throw new Error("Claude API 크레딧 부족");
    throw new Error(`Claude API 응답 실패 (HTTP ${res.status})`);
  }
  const data = await res.json() as {
    content?: { type: string; name?: string; input?: unknown }[];
    usage?: Record<string, unknown>;
    stop_reason?: string;
  };
  tokens.input += tokenCount(data.usage?.input_tokens);
  tokens.output += tokenCount(data.usage?.output_tokens);
  tokens.cacheCreationInput += tokenCount(data.usage?.cache_creation_input_tokens);
  tokens.cacheReadInput += tokenCount(data.usage?.cache_read_input_tokens);
  // 출력이 한도에서 잘리면 조건표가 반쪽만 들어오므로 저장하지 않는다.
  if (data.stop_reason === "max_tokens") throw new Error("Claude API 응답 형식 오류");
  const result = data.content?.find((c) => c.type === "tool_use" && c.name === TOOL.name)?.input as AiResult | undefined;
  if (!result || typeof result.is_business_support !== "boolean" || typeof result.is_loan_or_guarantee !== "boolean"
    || typeof result.summary !== "string" || !Array.isArray(result.unclear)) throw new Error("Claude API 응답 형식 오류");
  return result;
}

const isoDate = (s: string | null | undefined) => {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : "";
};
const yearsAgo = (years: number, now: Date) => {
  const d = new Date(now.getTime() + 9 * 3600000);
  d.setUTCFullYear(d.getUTCFullYear() - Math.round(years));
  return d.toISOString().slice(0, 10);
};
function normalizeRegion(r: string): string {
  const s = (r ?? "").trim().replace(/\s+/g, " ");
  if (!s || /전국|제한\s*없/.test(s)) return "전국";
  const [p, d] = s.split(" ");
  if (!PROVINCE_KEYS.includes(p!)) return "관할 확인 필요";
  return d && /^[가-힣]{1,5}(시|군|구)$/.test(d) ? `${p} ${d}` : p!;
}

/** '서울특별시'·'인천광역시'·'대구' 같은 시·도 이름(시·군·구가 아님) */
const isProvinceName = (d: string) => /(특별시|광역시|특별자치시|특별자치도)$/.test(d) || PROVINCE_KEYS.includes(d) || PROVINCE_KEYS.some((p) => d === `${p}시`);

/** AI 결과를 공고에 반영한다. 순수 함수(테스트 대상). */
export function applyAi(b: Benefit, x: AiResult, model: string, now = new Date()): Benefit {
  const rules: Rule[] = [];
  const industries = (x.industries ?? []).filter((i): i is (typeof AI_INDUSTRIES)[number] => (AI_INDUSTRIES as readonly string[]).includes(i));
  if (industries.length && industries.length < AI_INDUSTRIES.length) rules.push({ scope: "business", field: "industry", operator: "in", value: industries, label: `업종: ${industries.join("·")}` });
  const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const maxE = int(x.max_employees), minE = int(x.min_employees);
  if (maxE !== null && maxE < 100000) rules.push({ scope: "business", field: "employees", operator: "lte", value: maxE, label: `상시근로자 ${maxE}명 이하` });
  if (minE !== null && minE > 0) rules.push({ scope: "business", field: "employees", operator: "gte", value: minE, label: `상시근로자 ${minE}명 이상` });
  const maxY = typeof x.max_years_in_business === "number" && x.max_years_in_business > 0 && x.max_years_in_business < 100 ? x.max_years_in_business : null;
  const minY = typeof x.min_years_in_business === "number" && x.min_years_in_business > 0 && x.min_years_in_business < 100 ? x.min_years_in_business : null;
  if (maxY !== null) rules.push({ scope: "business", field: "openedAt", operator: "after", value: yearsAgo(maxY, now), label: `업력 ${maxY}년 이내` });
  if (minY !== null) rules.push({ scope: "business", field: "openedAt", operator: "before", value: yearsAgo(minY, now), label: `업력 ${minY}년 이상` });
  const maxR = int(x.max_revenue_won), minR = int(x.min_revenue_won);
  if (maxR !== null && maxR > 0 && maxR <= 100_000_000_000) rules.push({ scope: "business", field: "revenue", operator: "lte", value: maxR, label: `연매출 ${Math.round(maxR / 1e8 * 10) / 10}억 원 이하` });
  if (minR !== null && minR > 0 && minR <= 100_000_000_000) rules.push({ scope: "business", field: "revenue", operator: "gte", value: minR, label: `연매출 ${Math.round(minR / 1e8 * 10) / 10}억 원 이상` });

  const checks: string[] = [];
  if (x.entity === "법인" || x.entity === "개인") rules.push({ scope: "business", field: "entity", operator: "eq", value: x.entity, label: `${x.entity}사업자만 신청` });
  const maxAge = int(x.representative_max_age), minAge = int(x.representative_min_age);
  if (maxAge !== null && maxAge >= 15 && maxAge < 100) rules.push({ scope: "personal", field: "age", operator: "lte", value: maxAge, label: `대표자 만 ${maxAge}세 이하` });
  if (minAge !== null && minAge >= 15 && minAge < 100) rules.push({ scope: "personal", field: "age", operator: "gte", value: minAge, label: `대표자 만 ${minAge}세 이상` });
  if (x.woman_owned_only === true) rules.push({ scope: "business", field: "womanOwned", operator: "eq", value: "예", label: "여성 대표 사업장만 신청" });
  if (x.pre_startup_only === true) rules.push({ scope: "business", field: "situation", operator: "eq", value: "예비창업자", label: "예비창업자 전용(이미 사업 중이면 대상 아님)" });
  const unclear = (x.unclear ?? []).filter((s) => typeof s === "string" && s.trim()).slice(0, 5).map((s) => s.trim().slice(0, 200));

  const starts = isoDate(x.starts_at) || b.startsAt.slice(0, 10);
  const ends = isoDate(x.ends_at) || b.endsAt.slice(0, 10);
  const endT = ends ? Date.parse(`${ends}T23:59:59+09:00`) : NaN;
  const startT = starts ? Date.parse(`${starts}T00:00:00+09:00`) : NaN;
  const status: Benefit["status"] = Number.isFinite(endT) && endT < now.getTime() ? "마감"
    : Number.isFinite(startT) && startT > now.getTime() ? "확인 필요"
    : Number.isFinite(endT) ? "접수 중" : b.status === "마감" ? "마감" : "상시 조회";
  const amount = int(x.max_amount_won);
  const summary = typeof x.summary === "string" && x.summary.trim() ? x.summary.trim().slice(0, 1000) : b.summary;
  let region = normalizeRegion(x.region);
  // 여러 시·군·구로 제한된 공고: 지역은 시·도로 두고 시·군·구 목록을 조건으로 넣는다. 한 곳이면 지역에 붙인다.
  const districts = [...new Set((x.districts ?? []).map((d) => String(d).trim().split(/\s+/).pop() ?? "").filter((d) => /^[가-힣]{1,6}(시|군|구)$/.test(d) && !isProvinceName(d)))].slice(0, 30);
  const province = region.split(" ")[0]!;
  if (PROVINCE_KEYS.includes(province) && province !== "전국" && districts.length) {
    if (districts.length === 1) region = `${province} ${districts[0]}`;
    else if (!region.includes(" ")) rules.push({ scope: "business", field: "district", operator: "in", value: districts, label: `지역: ${province} ${districts.join("·")}` });
  }

  return benefitSchema.parse({
    ...b,
    region: region === "관할 확인 필요" && b.region !== "관할 확인 필요" ? b.region : region,
    rules,
    summary,
    ...(amount && amount > 0 && amount <= 100_000_000_000 ? { maxAmount: amount } : {}),
    documents: (x.documents ?? []).filter((d) => typeof d === "string" && d.trim()).slice(0, 12).map((d) => d.trim().slice(0, 200)),
    startsAt: starts, endsAt: ends,
    status,
    budgetStatus: status === "마감" ? b.budgetStatus : "해당 없음",
    checks: checks.slice(0, 50),
    stale: undefined,
    openToAll: x.open_to_all === true && rules.length === 0 ? true : undefined,
    fit: { industries: (x.fit_industries ?? []).filter((i) => (AI_INDUSTRIES as readonly string[]).includes(i)).slice(0, 4), small: Math.max(1, Math.min(5, Math.round(Number(x.small_business_fit) || 3))) },
    extraction: {
      confidence: Math.max(0, Math.min(100, 100 - unclear.length * 15)),
      evidence: [], missing: unclear.slice(0, 20).map((s) => s.slice(0, 60)), cautions: unclear,
      at: now.toISOString(), ai: { model: model.slice(0, 60), version: AI_VERSION },
    },
  });
}

/** 정리 후 공개 여부. 사람이 직접 비공개로 내린 공고는 다시 올리지 않는다. */
export function aiReviewStatus(prev: Benefit, next: Benefit, x: AiResult): Benefit["reviewStatus"] {
  if (process.env.IROUN_AI_AUTO_PUBLISH === "false") return prev.reviewStatus;
  if (!x.is_business_support || x.is_loan_or_guarantee || excludedCategory(next)) return "비공개";
  if (prev.reviewStatus === "비공개" && !prev.extraction?.ai) return "비공개";
  // 다른 출처에 같은 사업이 공개돼 있으면 계속 숨긴다(중복 정리).
  if (prev.duplicateOf) return "비공개";
  // 마감 공고는 고객 화면의 '작년에 놓친 지원금'에만 쓰인다(신청 가능 목록에는 나오지 않음).
  // 작년 1월 1일 이후에 끝난 공고만 공개하고, 그보다 오래된 공고는 검토대기로 둔다.
  if (next.status === "마감") {
    if (prev.reviewStatus === "공개") return "공개";
    const lastYear = new Date().getFullYear() - 1;
    const ended = Date.parse(next.endsAt);
    return Number.isFinite(ended) && ended >= Date.parse(`${lastYear}-01-01T00:00:00+09:00`) && publicBenefit({ ...next, reviewStatus: "공개" }) ? "공개" : "검토대기";
  }
  return publicBenefit({ ...next, reviewStatus: "공개" }) ? "공개" : prev.reviewStatus;
}

type Counts = Record<AiCandidate["kind"], number>;
const counts = (): Counts => ({ new: 0, unprocessed: 0, changed: 0 });
type StopReason = "run_limit" | "daily_limit" | "api_error" | "error";

export const aiJob = {
  running: false, total: 0, done: 0, failed: 0, published: 0, hidden: 0,
  startedAt: "", finishedAt: "", lastError: "", model: "",
  stopReason: null as StopReason | null, eligible: counts(), attempted: counts(), processed: counts(), tokens: emptyTokens(),
};
const AI_STATE_KEY = "ai-structuring";
const AI_RUN_LOCK = 84117;

function configuredLimit(value: string | undefined, maximum: number) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, maximum) : maximum;
}
const aiLimits = () => ({
  maxPerRun: configuredLimit(process.env.IROUN_AI_MAX_PER_RUN, 50),
  maxPerDay: configuredLimit(process.env.IROUN_AI_MAX_PER_DAY, 200),
});

export async function readAiStatus() {
  const limits = aiLimits();
  const ready = aiReady();
  const [lastRun, usedToday] = await Promise.all([
    storedFeedState(AI_STATE_KEY).catch(() => ({})),
    getAiDailyUsage().catch(() => null),
  ]);
  const state: typeof aiJob = aiJob.running ? aiJob : { ...aiJob, ...lastRun, running: false };
  const reachedToday = usedToday !== null && usedToday >= limits.maxPerDay;
  const stopReason = reachedToday ? "daily_limit" : state.stopReason === "daily_limit" ? null : state.stopReason;
  const lastError = reachedToday ? `일일 AI 공고 정리 한도 ${limits.maxPerDay}건에 도달했습니다.`
    : state.stopReason === "daily_limit" ? "" : state.lastError;
  return { ...state, stopReason, lastError, ...limits, ready, intervalMinutes: AI_INTERVAL_MINUTES, usedToday };
}

async function saveAiResult(client: Pick<typeof pool, "query">, item: AiCandidate, result: AiResult) {
  const prev = item.benefit;
  const next = applyAi(prev, result, MODEL);
  next.reviewStatus = aiReviewStatus(prev, next, result);
  await client.query("BEGIN");
  try {
    const saved = await client.query(`UPDATE iroun_benefits
      SET data=jsonb_set($2::jsonb,'{checkedAt}',coalesce(data->'checkedAt',$2::jsonb->'checkedAt')),updated_at=now()
      WHERE id=$1 AND (data - 'checkedAt')=($3::jsonb - 'checkedAt') RETURNING id`,
      [prev.id, JSON.stringify(next), JSON.stringify(prev)]);
    if (!saved.rowCount || !await markAiProcessed(client, prev.id, item.hash)) {
      await client.query("ROLLBACK");
      return;
    }
    await audit("system:ai-structure", next.reviewStatus !== prev.reviewStatus ? `AI 정리·${next.reviewStatus}` : "AI 정리", prev.id, {
      before: { reviewStatus: prev.reviewStatus, region: prev.region, rules: prev.rules },
      after: { reviewStatus: next.reviewStatus, region: next.region, rules: next.rules, maxAmount: next.maxAmount },
      ai: result,
    }, client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  aiJob.processed[item.kind]++;
  if (next.reviewStatus === "공개" && prev.reviewStatus !== "공개") aiJob.published++;
  if (next.reviewStatus === "비공개" && prev.reviewStatus !== "비공개") aiJob.hidden++;
}

function stopAiRound(reason: StopReason, message: string) {
  aiJob.stopReason = reason;
  aiJob.lastError = message;
}

/** 회차와 일일 요청 수를 제한하고, 첫 API 오류에서 그 회차를 끝낸다. */
export async function runAiStructuring(fetcher: typeof fetch = fetch, requestId?: string): Promise<typeof aiJob & { skipped?: boolean }> {
  if (!aiReady() || aiJob.running) return { ...aiJob, skipped: true };
  if (requestId !== undefined && !/^[a-zA-Z0-9-]{12,64}$/.test(requestId)) {
    logger.warn("AI 공고 정리 1회 실행 요청 ID 형식 확인 필요");
    return { ...aiJob, skipped: true };
  }
  const { maxPerRun, maxPerDay } = aiLimits();
  aiJob.running = true;
  const client = await pool.connect().catch(() => null);
  let acquired = false;
  let started = false;
  let releaseError: Error | undefined;
  try {
    if (!client) throw new Error("database unavailable");
    acquired = (await client.query("SELECT pg_try_advisory_lock($1) AS locked", [AI_RUN_LOCK])).rows[0]?.locked === true;
    if (!acquired) return { ...aiJob, skipped: true, running: false };
    if (requestId && !await claimFeedState(`${AI_STATE_KEY}:request:${requestId}`, { claimedAt: new Date().toISOString() })) {
      return { ...aiJob, skipped: true, running: false };
    }
    started = true;
    Object.assign(aiJob, {
      total: 0, done: 0, failed: 0, published: 0, hidden: 0,
      startedAt: new Date().toISOString(), finishedAt: "", lastError: "", model: MODEL,
      stopReason: null, eligible: counts(), attempted: counts(), processed: counts(), tokens: emptyTokens(),
    });
    aiJob.eligible = await getAiCandidateCounts();
    aiJob.total = aiJob.eligible.new + aiJob.eligible.unprocessed + aiJob.eligible.changed;
    const usedToday = await getAiDailyUsage();
    const allowance = Math.min(maxPerRun, maxPerDay - usedToday);
    const todo = allowance > 0 ? await getAiCandidates(allowance) : [];

    for (const item of todo) {
      if (!await reserveAiDailyCall(maxPerDay)) {
        stopAiRound("daily_limit", `일일 AI 공고 정리 한도 ${maxPerDay}건에 도달했습니다.`);
        break;
      }
      aiJob.attempted[item.kind]++;
      aiJob.done++;
      let result: AiResult;
      try {
        result = await callClaude(item.input, fetcher, aiJob.tokens);
      } catch (error) {
        aiJob.failed++;
        const detail = error instanceof Error && error.message.startsWith("Claude API ")
          ? error.message : "Claude API 연결 또는 응답 읽기 실패";
        stopAiRound("api_error", `${detail}. 이번 회차를 종료했습니다.`);
        break;
      }
      await saveAiResult(client, item, result);
    }
    if (!aiJob.stopReason) {
      if (await getAiDailyUsage() >= maxPerDay) {
        stopAiRound("daily_limit", `일일 AI 공고 정리 한도 ${maxPerDay}건에 도달했습니다.`);
      } else if (aiJob.done === maxPerRun && aiJob.total > maxPerRun) {
        stopAiRound("run_limit", `회차당 AI 공고 정리 한도 ${maxPerRun}건에 도달했습니다.`);
      }
    }
  } catch {
    stopAiRound("error", "AI 공고 정리 중 저장소 오류가 발생해 이번 회차를 종료했습니다.");
    if (!started) logger.warn({ requestId }, "AI 공고 정리 시작 확인 실패");
  } finally {
    if (started) {
      aiJob.finishedAt = new Date().toISOString();
      const completed = { ...aiJob, running: false };
      logger.info({ ...completed, maxPerRun, maxPerDay, requestId }, "AI 공고 정리 회차 종료");
      await storeFeedState(AI_STATE_KEY, { ...completed, requestId }).catch(() => logger.warn("AI 공고 정리 상태 기록 실패"));
    }
    if (acquired) {
      await client?.query("SELECT pg_advisory_unlock($1)", [AI_RUN_LOCK]).catch(() => {
        releaseError = new Error("AI advisory lock release failed");
      });
    }
    client?.release(releaseError);
    aiJob.running = false;
  }
  return { ...aiJob };
}
