/**
 * 이로운도우미: 계약 고객 창구의 지원사업 상담 챗봇.
 *
 * - 공고 원문을 다시 읽지 않는다. AI 공고 정리(ai-structure.ts)가 DB에 저장해 둔 조건표·요약·서류를 읽는다.
 * - 자격 판정은 AI가 아니라 기존 조건 비교(benefit-domain.ts의 matchBenefit·openRules)가 한다.
 *   AI는 고객 말에서 조건을 뽑아 check_eligibility 도구로 넘기고, 그 결과를 쉬운 말로 전한다.
 * - 대화·조건은 이 서버에 저장하지 않는다. 고객 창구(CRM)가 history·facts·recheck를 보관하고 매 요청에 보낸다.
 * - 담당자에게 넘어가는 길은 고객 창구의 '회사에 요청하기' 하나뿐이다. 여기서는 그때 붙일 요약만 만든다.
 */
import {
  ARREARS_TEXT, DELINQUENCY_TEXT, effectiveRegion, matchBenefit, openRules, provinceKey, ruleKey, selectionType,
  type Benefit, type Profile,
} from "./benefit-domain";
import { AI_INDUSTRIES } from "./ai-structure";
import { logger } from "./logger";

export const HELPER_NAME = "이로운도우미";
export const RECHECK_LABEL = "대표자 조건 다시 확인하기";
const BUSINESS_ID = "helper";
const MASKED = "민감한 정보가 포함된 메시지";
const PRIVATE = /(?:\b\d{6}\s*[-‐ ]?\s*[1-8]\d{6}\b|(?<!\d)01[016789][\s.\-]*\d{3,4}[\s.\-]*\d{4}(?!\d)|\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b|(?:계좌(?:번호)?|비밀번호|인증번호|주민번호|주민등록번호|사업자등록번호|카드번호|휴대폰번호)\s*(?:은|는|가|:|=)?\s*\d{2,}|(?<!\d)\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}(?!\d)|(?<!\d)\d{3}[- ]\d{2}[- ]\d{5}(?!\d))/iu;

/** 고객이 알려준 조건. 고객 창구가 보관했다가 매 요청에 다시 보낸다. */
export interface HelperFacts {
  province?: string;
  district?: string;
  entity?: "개인" | "법인";
  industry?: string;
  openedYear?: number;
  revenueWon?: number;
  employees?: number;
  womanOwned?: "예" | "아니오";
  birthYear?: number;
  arrears?: "예" | "아니오";
  delinquency?: "예" | "아니오";
  preStartup?: boolean;
  /** 공고 조건에 고객이 직접 예/아니오로 답한 것. 열쇠는 ruleKey. */
  confirmations?: Record<string, { answer: "예" | "아니오"; label: string }>;
}
export interface HelperRecheck { active: boolean; key: string | null; skipped: string[] }
export interface HelperPoint { label: string; text: string }
export interface HelperMessage {
  type: "helper"; benefitId: string; ai: boolean;
  title: string; summary: string; points: HelperPoint[]; note: string; ask: string; source: string;
  needsStaff: boolean; open: string; suggestions: string[];
}
export interface HelperTurn { role: "customer" | "helper" | "staff"; text: string }
export interface HelperDocs { uploaded?: string[]; missing?: string[] }
export interface HelperRequest {
  action: "greet" | "chat" | "request";
  benefitId: string;
  message?: string;
  history?: HelperTurn[];
  facts?: HelperFacts;
  recheck?: Partial<HelperRecheck>;
  docs?: HelperDocs;
  conditionChecked?: boolean;
  customerRef?: string;
}
type Tokens = { input: number; output: number };
export interface HelperResponse {
  benefitId: string;
  messages: HelperMessage[];
  facts: HelperFacts;
  recheck: HelperRecheck;
  /** action=request 일 때만: 회사 요청에 붙일 요약 */
  requestSummary?: { benefit: { id: string; title: string }; conditionChecked: boolean; recheck: string; known: HelperPoint[]; open: string[]; docs: { uploaded: string[]; missing: string[] } };
  customerText?: string;
  usage?: Tokens & { model: string };
}
export interface HelperDeps {
  loadBenefit: (id: string) => Promise<Benefit | null>;
  fetcher?: typeof fetch;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}
export class HelperError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export const helperReady = (env: NodeJS.ProcessEnv = process.env) =>
  env.IROUN_HELPER_ENABLED === "true" && !!env.IROUN_HELPER_API_KEY?.trim();
const helperModel = (env: NodeJS.ProcessEnv) => (env.IROUN_HELPER_MODEL || "claude-sonnet-5-5").trim();

const generalBenefit: Benefit = {
  id: "helper-general", title: "일반 문의", kind: "지원금", audience: "사업", category: "경영", region: "전국",
  agency: "이로운사람들", sourceUrl: "https://go.irowoon.com", sourceId: "helper-general",
  summary: "이로운사람들 서비스 이용 문의. 지원사업별 자격·금액은 해당 사업을 선택해서 확인하며, 담당자 처리는 회사에 요청하기를 통해 접수한다.",
  support: "", calculation: "", checks: [], documents: [], rules: [], startsAt: "", endsAt: "", checkedAt: "2026-12-04T00:00:00Z",
  budgetStatus: "확인 필요", status: "확인 필요", reviewStatus: "공개", isTest: false,
};

/* ---------- 조건 정리 ---------- */

const yesNo = (v: unknown): "예" | "아니오" | undefined => v === "예" || v === true ? "예" : v === "아니오" || v === false ? "아니오" : undefined;
const wholeNumber = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.round(v) : undefined;
const shortText = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;

/** 밖에서 들어온 조건을 허용된 항목·범위만 남긴다. null 은 그 항목을 지운다. */
export function mergeFacts(base: HelperFacts, input: unknown, now = new Date()): HelperFacts {
  const next: HelperFacts = { ...base, ...(base.confirmations ? { confirmations: { ...base.confirmations } } : {}) };
  if (!input || typeof input !== "object") return next;
  const x = input as Record<string, unknown>;
  const set = <K extends keyof HelperFacts>(key: K, value: HelperFacts[K] | undefined) => {
    if (x[key] === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  };
  const province = shortText(x.province, 20);
  set("province", province ? provinceKey(province) ?? province : undefined);
  const district = shortText(x.district, 20)?.split(/\s+/).pop();
  set("district", district && /^[가-힣]{1,6}(시|군|구)$/.test(district) ? district : undefined);
  set("entity", x.entity === "개인" || x.entity === "법인" ? x.entity : undefined);
  set("industry", typeof x.industry === "string" && (AI_INDUSTRIES as readonly string[]).includes(x.industry) ? x.industry : undefined);
  set("openedYear", wholeNumber(x.openedYear, 1900, now.getFullYear()));
  set("revenueWon", wholeNumber(x.revenueWon, 0, 100_000_000_000));
  set("employees", wholeNumber(x.employees, 0, 100000));
  set("womanOwned", yesNo(x.womanOwned));
  set("birthYear", wholeNumber(x.birthYear, 1900, now.getFullYear()));
  set("arrears", yesNo(x.arrears));
  set("delinquency", yesNo(x.delinquency));
  set("preStartup", typeof x.preStartup === "boolean" ? x.preStartup : undefined);
  if (x.confirmations && typeof x.confirmations === "object") {
    const merged = { ...(next.confirmations ?? {}) };
    for (const [key, value] of Object.entries(x.confirmations as Record<string, unknown>).slice(0, 200)) {
      const answer = yesNo((value as { answer?: unknown } | null)?.answer);
      const label = shortText((value as { label?: unknown } | null)?.label, 200);
      if (key.length <= 300 && answer && label) merged[key] = { answer, label };
    }
    if (Object.keys(merged).length) next.confirmations = merged;
  }
  return next;
}

export function factsToProfile(facts: HelperFacts): Profile {
  const business: Record<string, unknown> = { id: BUSINESS_ID };
  for (const key of ["province", "district", "entity", "industry", "openedYear", "employees", "womanOwned", "arrears", "delinquency"] as const) {
    if (facts[key] !== undefined) business[key] = facts[key];
  }
  // 금액을 정확히 말한 경우 구간이 아니라 숫자로 비교한다(evalRule 의 숫자 비교 경로).
  if (facts.revenueWon !== undefined) business.revenue = facts.revenueWon;
  if (facts.preStartup === true) business.situation = "예비창업자";
  return {
    personal: facts.birthYear ? { birthYear: facts.birthYear } : {},
    businesses: [business as Profile["businesses"][number]],
    step: 0,
    ...(facts.confirmations ? { confirmations: facts.confirmations } : {}),
  };
}

const won = (v: number) => `${new Intl.NumberFormat("ko-KR").format(v)}원`;
export function describeFacts(facts: HelperFacts): HelperPoint[] {
  const out: HelperPoint[] = [];
  if (facts.province || facts.district) out.push({ label: "사업장 지역", text: [facts.province, facts.district].filter(Boolean).join(" ") });
  if (facts.entity) out.push({ label: "사업자 형태", text: `${facts.entity}사업자` });
  if (facts.industry) out.push({ label: "업종", text: facts.industry });
  if (facts.preStartup) out.push({ label: "사업 상태", text: "예비창업자" });
  if (facts.openedYear) out.push({ label: "개업 연도", text: `${facts.openedYear}년` });
  if (facts.revenueWon !== undefined) out.push({ label: "연매출", text: won(facts.revenueWon) });
  if (facts.employees !== undefined) out.push({ label: "직원 수", text: facts.employees ? `${facts.employees}명` : "없음" });
  if (facts.womanOwned) out.push({ label: "여성 대표", text: facts.womanOwned });
  if (facts.birthYear) out.push({ label: "대표자 출생연도", text: `${facts.birthYear}년` });
  if (facts.arrears) out.push({ label: "세금·4대보험 체납", text: facts.arrears === "예" ? "있음" : "없음" });
  if (facts.delinquency) out.push({ label: "금융 연체·보증사고", text: facts.delinquency === "예" ? "있음" : "없음" });
  for (const item of Object.values(facts.confirmations ?? {})) out.push({ label: item.label.slice(0, 40), text: item.answer });
  return out;
}

/* ---------- 자격 상태(코드가 판정) ---------- */

type Next = { key: string; question: string; choices: string[]; rule: string };
export interface HelperStatus {
  kind: "closed" | "failed" | "asking" | "review" | "passed";
  reasons: string[]; exclusions: string[]; unknowns: string[];
  next?: Next;
}
const YES_NO = ["예", "아니오", "잘 모르겠어요"];
const noticeText = (b: Benefit) => [...b.checks, ...b.rules.map((r) => r.label), b.summary, b.support].join(" ");

export function helperStatus(b: Benefit, facts: HelperFacts, skipped: string[] = [], now = new Date()): HelperStatus {
  if (b.id === "helper-general") return { kind: "review", reasons: [], exclusions: [], unknowns: ["일반 문의 내용 담당자 확인"] };
  const profile = factsToProfile(facts);
  const match = matchBenefit(b, profile, now)[0]!;
  const base = { reasons: match.reasons, exclusions: match.exclusions, unknowns: match.unknowns };
  const ended = b.status === "마감" || b.budgetStatus === "소진" || match.exclusions.some((line) => /마감|신청기간이 지났/.test(line));
  if (ended) return { kind: "closed", ...base };
  if (match.exclusions.length) return { kind: "failed", ...base };

  const region = effectiveRegion(b);
  const [regionProvince, regionDistrict] = region.trim().split(/\s+/);
  const ask = (next: Next): HelperStatus => ({ kind: "asking", ...base, next });
  if (b.audience === "사업" && region !== "전국" && provinceKey(regionProvince ?? "")) {
    if (!facts.province && !skipped.includes("region")) return ask({ key: "region", rule: `사업장 소재지: ${region}`, question: "사업자등록상 사업장은 어느 시·도, 시·군·구에 있나요?", choices: [] });
    if (facts.province && regionDistrict && !facts.district && !skipped.includes("district")) return ask({ key: "district", rule: `사업장 소재지: ${region}`, question: "사업장이 있는 시·군·구를 알려 주세요.", choices: [] });
  }
  const open = openRules(b, profile, BUSINESS_ID, now).filter((item) => !skipped.includes(`rule:${item.key}`));
  if (open.length) {
    const { rule, key } = open[0]!;
    return ask({ key: `rule:${key}`, rule: rule.label, question: `공고 조건은 ‘${rule.label}’이에요. 여기에 해당하시나요?`, choices: YES_NO });
  }
  const text = noticeText(b);
  if (ARREARS_TEXT.test(text) && !facts.arrears && !skipped.includes("arrears")) return ask({ key: "arrears", rule: "세금·4대보험 체납이 없을 것", question: "국세·지방세나 4대보험 체납이 있나요?", choices: ["없어요", "있어요", "잘 모르겠어요"] });
  if (DELINQUENCY_TEXT.test(text) && !facts.delinquency && !skipped.includes("delinquency")) return ask({ key: "delinquency", rule: "금융 연체·보증사고가 없을 것", question: "금융 연체나 보증사고(대위변제) 이력이 있나요?", choices: ["없어요", "있어요", "잘 모르겠어요"] });
  // 조건표가 다 맞아도 남는 확인 사항(예산·접수 상태·세부 자격·건너뛴 항목)은 담당자가 확인한다.
  const final = matchBenefit(b, factsToProfile(facts), now)[0]!;
  const unresolved = [...new Set([...final.unknowns, ...(b.extraction?.cautions ?? []), ...(b.extraction?.missing ?? [])])];
  if (unresolved.length || skipped.length) return { kind: "review", reasons: final.reasons, exclusions: final.exclusions, unknowns: unresolved };
  return { kind: "passed", reasons: final.reasons, exclusions: final.exclusions, unknowns: final.unknowns };
}

/** 재확인 중 선택 버튼으로 답한 경우: AI 없이 바로 반영한다. */
export function applyChoice(b: Benefit, facts: HelperFacts, recheck: HelperRecheck, label: string): { matched: boolean; facts: HelperFacts; recheck: HelperRecheck } {
  const key = recheck.key;
  if (!key) return { matched: false, facts, recheck };
  if (label === "잘 모르겠어요") return { matched: true, facts, recheck: { ...recheck, skipped: [...new Set([...recheck.skipped, key])] } };
  if (key === "arrears" || key === "delinquency") {
    const answer = label === "없어요" ? "아니오" : label === "있어요" ? "예" : undefined;
    return answer ? { matched: true, facts: { ...facts, [key]: answer }, recheck } : { matched: false, facts, recheck };
  }
  if (key.startsWith("rule:") && (label === "예" || label === "아니오")) {
    const id = key.slice(5);
    const rule = b.rules.find((r) => ruleKey(r) === id);
    if (!rule) return { matched: false, facts, recheck };
    return { matched: true, facts: { ...facts, confirmations: { ...(facts.confirmations ?? {}), [id]: { answer: label, label: rule.label } } }, recheck };
  }
  return { matched: false, facts, recheck };
}

/* ---------- 메시지 ---------- */

const compactSuggestions = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value : [])
  .map((item) => shortText(item, 40)).filter((item): item is string => !!item))].slice(0, 2);

function message(benefitId: string, fields: Partial<HelperMessage>, ai = false): HelperMessage {
  return { type: "helper", benefitId, ai, title: "", summary: "", points: [], note: "", ask: "", source: "", needsStaff: false, open: "", ...fields, suggestions: compactSuggestions(fields.suggestions) };
}
const toPoints = (label: string, lines: string[], max = 4) => lines.slice(0, max).map((text) => ({ label, text: text.slice(0, 240) }));
const plain = (m: HelperMessage) => [m.title, m.summary, ...m.points.map((p) => `${p.label}: ${p.text}`), m.note, m.ask].filter(Boolean).join(" ");

export function greetMessage(b: Benefit, docs: HelperDocs = {}): HelperMessage {
  if (b.id === "helper-general") return message(b.id, {title: HELPER_NAME, summary: "서비스 이용이나 지원사업에 대해 궁금한 점을 말씀해 주세요.", suggestions: ["서류는 어디에 올리나요?", "담당자에게 어떻게 요청하나요?"]});
  const uploaded = (docs.uploaded ?? []).slice(0, 30);
  const missing = (docs.missing ?? []).slice(0, 30);
  const allDone = uploaded.length > 0 && missing.length === 0;
  const docLine = allDone ? `모두 올렸어요 (${uploaded.join(", ")})`
    : missing.length ? `아직 안 올린 서류: ${missing.join(", ")}`
    : b.documents.length ? `필요한 서류: ${b.documents.slice(0, 8).join(", ")}` : "필요한 서류는 공고에서 확인되지 않았어요.";
  return message(b.id, {
    title: b.title.slice(0, 60),
    summary: `${allDone ? "서류가 모두 올라왔어요. " : ""}‘${b.title}’ 지원사업에 궁금한 점을 말씀해 주세요.`,
    points: [{ label: "서류", text: docLine.slice(0, 240) }, { label: "회사 요청", text: "궁금한 점이 풀리면 입력창 위의 ‘회사에 요청하기’를 눌러 주세요." }],
    note: "요청 전에 대표님 조건을 한 번 더 확인해 보시길 권해요. 막상 확인해 보면 조건이 맞지 않는 경우가 있어요.",
    suggestions: [RECHECK_LABEL, "어떤 서류가 필요한가요?"],
  });
}

function recheckMessage(b: Benefit, facts: HelperFacts, status: HelperStatus, lead = "확인"): HelperMessage {
  const known = describeFacts(facts).slice(0, 4);
  if (status.kind === "asking" && status.next) {
    return message(b.id, { title: `${lead} 중이에요`, summary: `공고 기준: ${status.next.rule}`.slice(0, 300), ask: status.next.question,
      note: status.next.choices.includes("잘 모르겠어요") ? "잘 모르겠으면 ‘잘 모르겠어요’라고 입력해 주세요." : "", suggestions: status.next.choices });
  }
  if (status.kind === "passed") return message(b.id, { title: "조건 확인 완료", summary: "알려주신 내용은 공고의 조건표와 맞아요.", points: known, note: "실제 서류는 지원기관이 심사해요. 선정이나 지급이 확정된 건 아니에요.", ask: "입력창 위의 ‘회사에 요청하기’를 누르면 담당자에게 넘어가요." });
  if (status.kind === "review") return message(b.id, { title: "담당자 확인이 필요해요", summary: "여기서 확정할 수 없는 확인 사항이 남아 있어요.", points: toPoints("확인 필요", status.unknowns), note: "확인이 필요한 내용과 함께 회사에 요청할 수 있어요.", needsStaff: true, open: status.unknowns.slice(0, 3).join(" / ").slice(0, 200) });
  if (status.kind === "closed") return message(b.id, { title: "지금은 신청할 수 없어요", summary: "이 공고는 마감됐거나 신청 기간이 지났어요.", points: toPoints("사유", status.exclusions) });
  return message(b.id, { title: "조건이 맞지 않아요", summary: "알려주신 내용으로는 신청 대상이 아니에요.", points: toPoints("맞지 않는 조건", status.exclusions), note: "잘못 알려주신 내용이 있으면 다시 말씀해 주세요. 바로 다시 확인할게요." });
}

/* ---------- Claude 호출 ---------- */

function benefitForPrompt(b: Benefit) {
  return {
    id: b.id, 사업명: b.title, 기관: b.agency, 분류: b.category, 지원지역: effectiveRegion(b), 접수상태: b.status,
    신청기간: `${b.startsAt || "미정"} ~ ${b.endsAt || "예산 소진 시까지 또는 상시"}`,
    최대지원금액: b.maxAmount ? won(b.maxAmount) : "공고에서 확인되지 않음",
    선정방식: selectionType(b), 요약: b.summary.slice(0, 1500),
    신청조건: b.rules.map((r) => r.label), 확인사항: b.checks.slice(0, 20), 제출서류: b.documents,
    공고에서확인못한조건: b.extraction?.cautions ?? [], 공식공고주소: b.sourceUrl,
  };
}

const INSTRUCTIONS = `당신은 ‘이로운사람들’ 계약 고객 창구의 지원사업 상담 챗봇 ‘${HELPER_NAME}’입니다. 이름을 물으면 ${HELPER_NAME}라고 답합니다.
고객은 소상공인이며, 짧고 편한 말투나 오타 섞인 문장으로 질문합니다. 단어가 아니라 고객의 의도와 대화 맥락을 파악해서 답합니다.

[답하는 방법]
1. 먼저 고객이 무엇을 알고 싶은지 파악합니다. 직전 대화에 이어지는 질문(“그럼 그건요?”, “얼마예요?”)은 앞 내용을 이어받아 해석합니다.
2. [공고]에 적힌 내용만 근거로 답합니다. 공고에 없는 사실·날짜·금액·연락처는 절대 지어내지 않습니다. ‘최대지원금액’은 공고에 적힌 최대 금액이며 실제 지급액이 아닙니다.
3. “저도 받을 수 있나요?”처럼 본인의 자격·대상 여부를 묻거나 본인 조건을 알려주면 반드시 check_eligibility 도구를 호출하고 그 결과대로만 답합니다. 스스로 자격을 판정하지 않습니다. facts에는 고객이 본인 상황으로 직접 말한 것만 넣습니다. 결과에 ‘다음질문’이 있으면 확인된 내용을 짧게 말하고 그 질문 하나만 물으며, 선택지를 suggestions에 넣습니다.
4. 공고에서 확인되지 않는 내용(‘공고에서확인못한조건’ 포함)이나 도구 결과가 ‘담당자 확인 필요’면 그 사실을 분명히 말하고 needsStaff를 true로 합니다.
5. 담당자에게 넘어가는 방법은 입력창 위의 ‘회사에 요청하기’ 버튼 하나뿐입니다. 고객이 그 버튼을 눌러 전송을 확정하면 이 대화와 함께 담당자에게 전달됩니다. 고객이 사람·직원·담당자를 찾으면 needsStaff를 true로 하고 그 버튼을 안내합니다. 실제 전송 전에는 “요청했다”, “접수됐다”고 말하지 않습니다.
6. 선정·지급을 보장하거나 확정하지 않습니다. 이름·연락처·사업자번호 같은 개인정보를 요구하지 않습니다. 실제 접수·선정·입금 내역은 조회할 수 없습니다.
7. 대출·보증 승인을 보장하거나 대신 신청해 준다고 말하지 않습니다.
8. 지원사업과 무관한 질문에는 이 상담이 다루는 범위만 짧게 안내합니다.

[상담 서비스 안내]
- 이로운사람들은 정부·지자체·공공기관 지원금 정보를 모아 안내하고 전문가와 연결하는 민간 서비스입니다. 정부기관이 아닙니다.
- 담당자 상담 시간은 평일 09:00~18:00입니다. 고객이 상담·연락 가능 시간을 물었을 때만 안내합니다. 다른 질문이나 담당자 요청 방법에 대한 답변에는 이 시간을 반복해서 붙이지 않습니다.
- 전화번호와 신청 대행 비용은 안내된 내용이 없습니다(담당자 확인 필요). 이 항목도 고객이 물었을 때만 안내합니다.
- 이용 순서: 지원사업 선택 → 조건 확인하기 → 서류 올리기 → 서류업로드완료 → ${HELPER_NAME} 대화 → 회사에 요청하기.

[말투와 형식]
- 친절한 해요체, 쉬운 말, 짧은 문장. 한 문장에 한 가지 내용만 담습니다. 마크다운·이모지 금지.
- summary: 질문에 대한 결론 한 문장(되도록 45자 이내). 답부터 말합니다.
- points: 결론을 뒷받침하는 핵심 0~4개. label은 2~6자(예: 지원액, 마감, 서류, 조건, 이유, 다음 할 일), text는 한 문장. summary와 같은 말을 반복하지 않습니다.
- note: 꼭 알아야 할 주의나 확인 필요 사항 한 문장. 없으면 빈 문자열.
- ask: 고객에게 되물을 질문이 있을 때만 한 문장. 없으면 빈 문자열.
- suggestions: 이어서 물을 만한 짧은 질문은 최대 2개, 되도록 각각 16자 이내로 씁니다. 조건 확인 선택지도 최대 2개만 쓰고, 모른다고 답할 수 있으면 ‘잘 모르겠어요’라고 직접 입력할 수 있음을 note에 안내합니다.

[출력]
도구 호출이 끝난 뒤 마지막 답은 아래 JSON 하나만 출력합니다. 다른 글은 쓰지 않습니다.
{"title":"무엇에 대한 답인지 알려주는 짧은 제목(15자 이내)","summary":"결론 한 문장","points":[{"label":"항목명","text":"내용 한 문장"}],"note":"","ask":"","source":"근거가 된 공고 항목 이름(예: 지원내용, 제출서류). 없으면 빈 문자열","needsStaff":false,"open":"needsStaff가 true일 때 담당자가 확인할 사항 한 줄, 아니면 빈 문자열","suggestions":["되물은 질문의 선택지 또는 이어서 물을 만한 짧은 질문 0~2개"]}`;

const TOOLS = [{
  name: "check_eligibility",
  description: "고객이 이 지원사업의 조건에 맞는지 공고 조건표와 비교한다. 자격·대상·신청 가능 여부를 묻거나 고객이 본인 조건을 말하면 반드시 호출한다. facts에는 고객이 직접 말한 것만 넣는다.",
  input_schema: {
    type: "object",
    properties: {
      facts: {
        type: "object",
        properties: {
          province: { type: "string", description: "사업자등록상 사업장의 시·도. 예: 경기, 서울, 부산. 집 주소가 아님" },
          district: { type: "string", description: "사업장의 시·군·구. 예: 시흥시, 마포구" },
          entity: { type: "string", enum: ["개인", "법인"] },
          industry: { type: "string", enum: [...AI_INDUSTRIES], description: "사업자등록상 업종에 가장 가까운 것" },
          openedYear: { type: "integer", description: "개업 연도(서기)" },
          revenueWon: { type: "integer", description: "연매출(원). 월매출은 넣지 않음" },
          employees: { type: "integer", description: "상시근로자 수. 혼자 운영하면 0" },
          womanOwned: { type: "string", enum: ["예", "아니오"], description: "여성 대표 사업장인지" },
          birthYear: { type: "integer", description: "대표자 출생연도(서기)" },
          arrears: { type: "string", enum: ["예", "아니오"], description: "국세·지방세·4대보험 체납이 있으면 예" },
          delinquency: { type: "string", enum: ["예", "아니오"], description: "금융 연체·보증사고가 있으면 예" },
          preStartup: { type: "boolean", description: "아직 사업자등록 전인 예비창업자면 true" },
        },
      },
      pending_answer: { type: "string", enum: ["예", "아니오"], description: "[진행 상태]에 ‘확인 중인 조건’이 있고 고객이 그 조건에 해당한다/아니다로 답했을 때만 넣는다." },
    },
  },
}] as const;

interface ClaudeBlock { type: string; text?: string; id?: string; name?: string; input?: unknown }
interface ClaudeResponse { content?: ClaudeBlock[]; stop_reason?: string; usage?: Record<string, unknown> }

async function callClaude(body: Record<string, unknown>, deps: Required<Pick<HelperDeps, "fetcher" | "env">>, tokens: Tokens): Promise<ClaudeResponse> {
  const model = helperModel(deps.env);
  // 모델마다 받는 설정이 다르다. Sonnet 5.5는 생각을 끌 수 없어 도구 사이 생각만 남기고, Haiku 5.5는 끈다.
  // temperature·top_p·top_k 는 두 모델 모두 400 오류를 낸다.
  const thinking = model.startsWith("claude-sonnet-5-5") ? { type: "between_tools" } : model.startsWith("claude-haiku-5-5") ? { type: "disabled" } : undefined;
  const res = await deps.fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(45000),
    headers: {
      "content-type": "application/json",
      "x-api-key": (deps.env.IROUN_HELPER_API_KEY || "").trim(),
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model, max_tokens: 3000, output_config: { effort: "low" }, ...(thinking ? { thinking } : {}), ...body }),
  });
  if (!res.ok) {
    const text = res.status === 400 ? await res.text().catch(() => "") : "";
    throw new Error(/credit balance|insufficient credit|billing|spend limit/i.test(text) ? "Claude API 크레딧 또는 한도 부족" : `Claude API 응답 실패 (HTTP ${res.status})`);
  }
  const data = await res.json() as ClaudeResponse;
  const count = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : 0;
  tokens.input += count(data.usage?.input_tokens) + count(data.usage?.cache_read_input_tokens) + count(data.usage?.cache_creation_input_tokens);
  tokens.output += count(data.usage?.output_tokens);
  if (data.stop_reason === "max_tokens" || data.stop_reason === "refusal") throw new Error("Claude API 응답을 완성하지 못했습니다.");
  return data;
}

function asksStaffHours(question: string, history: HelperTurn[]): boolean {
  const timing = /몇\s*시|시간|언제|평일|주말|토요일|일요일|휴일|오늘|지금|오전|오후|야간|밤/;
  if (!timing.test(question)) return false;
  const staff = /상담|담당자|직원|상담원|회사|연락|전화|통화|답변|답장|운영|영업|근무|업무/;
  if (staff.test(question)) return true;
  // “그럼 몇 시까지예요?” 같은 짧은 후속 질문은 직전 상담 맥락을 유지한다.
  if (/지원사업|공고|신청|접수|입금|지급|서류|심사|교육/.test(question)) return false;
  return /몇\s*시|평일|주말|토요일|일요일|휴일|야간/.test(question) || staff.test(history.at(-1)?.text ?? "");
}

function withoutUnaskedStaffHours(reply: Partial<HelperMessage>, question: string, history: HelperTurn[]): Partial<HelperMessage> | null {
  if (asksStaffHours(question, history)) return reply;
  let removed = false;
  const staffHours = (value: string, label = "") => {
    const content = label + " " + value;
    // 업무 조건이 함께 담긴 문장은 보존한다. 담당자와 시각이 있다는 이유만으로 지우지 않는다.
    if (/지원사업|공고|신청|접수|서류|마감|기한|제출|지급|입금|심사|선정|납부|교육|발급|보완|증빙|수령|수강|예약|방문|참여|계약|견적|증명|자격|기준|금액|금리|비용/.test(content)) return false;
    const explicitHours = /(?:상담|응대)\s*(?:가능\s*)?시간|(?:담당자|상담원|직원|회사|콜센터)(?:의)?\s*(?:운영|영업|근무|업무|이용)\s*시간/.test(content);
    return explicitHours && /평일|주말|휴일|영업일|오전|오후|야간|\d{1,2}\s*(?::\s*\d{2}|시)/.test(value);
  };
  // 명시적인 상담시간 문장만 지운다. 다른 안내가 섞였거나 의미가 애매하면 남긴다.
  const clean = (value = "", label = "") => (value.match(/[^.!?。\n]+[.!?。\n]*/g) ?? [])
    .filter((sentence) => {if (!staffHours(sentence, label)) return true; removed = true; return false;}).join("").trim();
  let points = (reply.points ?? []).map((point) => ({ ...point, text: clean(point.text, point.label) })).filter((point) => point.text);
  let summary = clean(reply.summary);
  if (!summary && points.length) {
    summary = points[0]!.text;
    points = points.slice(1);
  }
  if (!summary) return null;
  const note = clean(reply.note), ask = clean(reply.ask);
  return { ...reply, summary, points, note, ask,
    title: removed && /^(?:(?:담당자|직원|회사)\s*)?(?:상담|운영|근무|영업|이용)\s*시간$/.test(reply.title ?? "") ? "" : reply.title };
}

function parseReply(text: string, question: string, history: HelperTurn[]): Partial<HelperMessage> | null {
  try {
    const data = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>;
    const summary = shortText(data.summary ?? data.text, 300);
    if (!summary) return null;
    const points = (Array.isArray(data.points) ? data.points : []).map((p) => ({ label: shortText((p as HelperPoint | null)?.label, 14) ?? "", text: shortText((p as HelperPoint | null)?.text, 240) ?? "" })).filter((p) => p.text).slice(0, 5);
    return withoutUnaskedStaffHours({
      title: shortText(data.title, 50) ?? "", summary, points,
      note: shortText(data.note, 240) ?? "", ask: shortText(data.ask, 200) ?? "", source: shortText(data.source, 120) ?? "",
      needsStaff: data.needsStaff === true, open: shortText(data.open, 100) ?? "",
      suggestions: compactSuggestions(data.suggestions),
    }, question, history);
  } catch {
    return null;
  }
}

function eligibilityToolResult(b: Benefit, status: HelperStatus) {
  const result = { closed: "지금은 신청 불가(마감·기간 지남)", failed: "대상 제외", asking: "추가 확인 필요", review: "담당자 확인 필요", passed: "조건 일치" }[status.kind];
  return {
    결과: result, 맞는점: status.reasons.slice(0, 8), 맞지않는점: status.exclusions.slice(0, 8), 더확인할것: status.unknowns.slice(0, 8),
    ...(status.next ? { 다음질문: { 기준: status.next.rule, 질문: status.next.question, 선택지: status.next.choices } } : {}),
    주의: "조건표와의 비교 결과이며, 실제 서류는 지원기관이 심사한다. 선정·지급이 확정된 것은 아니다.",
    사업: b.title,
  };
}

/* ---------- 요청 처리 ---------- */

const dayKey = (d: Date) => new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 10);
const usage = { day: "", calls: 0 };
const perCustomer = new Map<string, number[]>();
export function resetHelperLimits() { usage.day = ""; usage.calls = 0; perCustomer.clear(); }

function reserveCall(env: NodeJS.ProcessEnv, customerRef: string | undefined, now: Date) {
  const limit = Number(env.IROUN_HELPER_MAX_PER_DAY);
  const maxPerDay = Number.isSafeInteger(limit) && limit > 0 ? limit : 1000;
  const today = dayKey(now);
  if (usage.day !== today) { usage.day = today; usage.calls = 0; }
  if (usage.calls >= maxPerDay) throw new HelperError(429, "HELPER_DAILY_LIMIT", "오늘 상담 한도에 도달했습니다.");
  if (customerRef) {
    const t = now.getTime();
    const list = (perCustomer.get(customerRef) ?? []).filter((at) => at > t - 600000);
    if (list.length >= 30) throw new HelperError(429, "HELPER_RATE_LIMIT", "잠시 후 다시 질문해 주세요.");
    list.push(t);
    perCustomer.set(customerRef, list);
    if (perCustomer.size > 5000) for (const [key, value] of perCustomer) if (!value.some((at) => at > t - 600000)) perCustomer.delete(key);
  }
  usage.calls += 1;
}

function normalizeRecheck(input: Partial<HelperRecheck> | undefined): HelperRecheck {
  return {
    active: input?.active === true,
    key: typeof input?.key === "string" && input.key.length <= 320 ? input.key : null,
    skipped: (Array.isArray(input?.skipped) ? input.skipped : []).filter((s): s is string => typeof s === "string" && s.length <= 320).slice(0, 100),
  };
}
const fallback = (benefitId: string) => message(benefitId, {
  title: "잠시 답변이 어려워요", summary: "지금은 답변을 준비하지 못했어요. 잠시 뒤 다시 물어봐 주세요.",
  note: "급하시면 입력창 위의 ‘회사에 요청하기’로 담당자에게 넘길 수 있어요.", needsStaff: true, open: "챗봇이 답하지 못한 고객 질문",
});

export async function handleHelper(input: HelperRequest, deps: HelperDeps): Promise<HelperResponse> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? (() => new Date()))();
  const fetcher = deps.fetcher ?? fetch;
  if (!input || typeof input !== "object" || !["greet", "chat", "request"].includes(input.action)) throw new HelperError(400, "HELPER_INPUT", "요청 형식을 확인해 주세요.");
  if (typeof input.benefitId !== "string" || !/^[\w.:-]{1,80}$/.test(input.benefitId)) throw new HelperError(400, "HELPER_INPUT", "지원사업을 확인해 주세요.");
  const benefit = input.benefitId === "helper-general" ? generalBenefit : await deps.loadBenefit(input.benefitId);
  if (!benefit || benefit.isTest) throw new HelperError(404, "HELPER_BENEFIT", "지원사업을 찾을 수 없습니다.");

  let facts = mergeFacts({}, input.facts, now);
  let recheck = normalizeRecheck(input.recheck);
  const labels = (value: unknown) => (Array.isArray(value) ? value : []).filter((s): s is string => typeof s === "string" && !PRIVATE.test(s)).map(s => s.slice(0, 120)).slice(0, 30);
  const docs: HelperDocs = { uploaded: labels(input.docs?.uploaded), missing: labels(input.docs?.missing) };
  const turns = (Array.isArray(input.history) ? input.history : []).filter(t => t && typeof t.text === "string").slice(-10);
  const out: HelperMessage[] = [];
  const done = (extra: Partial<HelperResponse> = {}): HelperResponse => ({ benefitId: benefit.id, messages: out, facts, recheck, ...extra });

  if (input.action === "greet") {
    out.push(greetMessage(benefit, docs));
    return done();
  }

  if (input.action === "request") {
    const status = helperStatus(benefit, facts, recheck.skipped, now);
    const started = describeFacts(facts).length > 0;
    const label = { passed: "통과", failed: "조건 불일치", review: "담당자 확인 필요", closed: "마감·기간 지남", asking: started ? "일부만 확인" : "아직 안 함" }[status.kind];
    const open = ["신청 진행 요청"];
    if (docs.missing?.length) open.push(`미제출 서류: ${docs.missing.join(", ")}`);
    open.push(...status.exclusions.map((line) => `조건 불일치: ${line}`), ...status.unknowns.map((line) => `확인 필요: ${line}`));
    for (const turn of turns) if (turn?.role === "helper" && typeof turn.text === "string" && /담당자 확인/.test(turn.text)) { open.push("대화 중 담당자 확인이 필요하다고 안내한 내용이 있음"); break; }
    recheck = { active: false, key: null, skipped: recheck.skipped };
    out.push(message(benefit.id, {
      title: "회사에 요청했어요", summary: "담당자에게 요청을 보냈어요.",
      points: [{ label: "전달된 내용", text: "이 대화 전체, 알려주신 조건, 올린 서류 목록" }, { label: "다음 순서", text: "담당자가 확인한 뒤 연락드려요." }, { label: "상담 시간", text: "평일 09:00~18:00" }],
      note: "요청만으로 접수나 선정이 확정되지는 않아요.",
    }));
    return done({ requestSummary: {
      benefit: { id: benefit.id, title: benefit.title }, conditionChecked: input.conditionChecked === true, recheck: label,
      known: describeFacts(facts), open: [...new Set(open)].slice(0, 20), docs: { uploaded: docs.uploaded ?? [], missing: docs.missing ?? [] },
    } });
  }

  // action === "chat"
  const question = String(input.message ?? "").normalize("NFKC").trim().slice(0, 500);
  if (!question) throw new HelperError(400, "HELPER_INPUT", "질문을 입력해 주세요.");
  if (PRIVATE.test(question)) {
    out.push(message(benefit.id, { title: "개인정보 없이 알려주세요", summary: "번호나 이메일 주소는 저장하지 않았어요.", note: "지원사업 질문과 자격 확인에 필요한 조건만 다시 입력해 주세요." }));
    return done({ customerText: MASKED });
  }
  if (question === RECHECK_LABEL) {
    const status = helperStatus(benefit, facts, recheck.skipped, now);
    recheck = { active: true, key: status.next?.key ?? null, skipped: recheck.skipped };
    out.push(recheckMessage(benefit, facts, status));
    return done({ customerText: question });
  }
  if (recheck.active && recheck.key) {
    const applied = applyChoice(benefit, facts, recheck, question);
    if (applied.matched) {
      facts = applied.facts;
      const status = helperStatus(benefit, facts, applied.recheck.skipped, now);
      recheck = { active: true, key: status.next?.key ?? null, skipped: applied.recheck.skipped };
      out.push(recheckMessage(benefit, facts, status));
      return done({ customerText: question });
    }
  }
  if (!helperReady(env)) throw new HelperError(503, "HELPER_OFF", "이로운도우미가 꺼져 있습니다.");
  if (/^(bizinfo-|kstartup-|gov24-)/.test(benefit.id) && !benefit.extraction?.ai) {
    out.push(message(benefit.id, { title: "공고 내용을 확인 중이에요", summary: "이 사업은 정리된 조건표를 준비 중이에요.", note: "회사에 요청하기로 담당자에게 확인을 요청할 수 있어요.", needsStaff: true }));
    return done({customerText: question});
  }
  reserveCall(env, typeof input.customerRef === "string" ? input.customerRef.slice(0, 100) : undefined, now);

  const before = recheck.active ? helperStatus(benefit, facts, recheck.skipped, now) : null;
  const history = (turns).filter((t) => t && typeof t.text === "string" && ["customer", "helper", "staff"].includes(t.role)).slice(-10)
    .map((t) => `${t.role === "customer" ? "고객" : t.role === "staff" ? "담당자" : HELPER_NAME}: ${PRIVATE.test(t.text) ? MASKED : t.text.slice(0, 600)}`).join("\n");
  const flow = recheck.active && before?.next
    ? `고객이 회사에 요청하기 전 대표자 조건을 다시 확인하는 중입니다. 확인 중인 조건: ‘${before.next.rule}’ (질문: ${before.next.question}). 고객 답에서 조건을 뽑아 check_eligibility를 호출하세요.`
    : `고객이 ‘${benefit.title}’ 신청을 준비 중입니다. 올린 서류: ${(docs.uploaded ?? []).join(", ") || "없음"}. 안 올린 서류: ${(docs.missing ?? []).join(", ") || "없음"}.`;
  const today = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "long", timeStyle: "short" }).format(now);
  const messages: { role: "user" | "assistant"; content: unknown }[] = [{
    role: "user",
    content: `[오늘] ${today} (한국시간)\n[고객이 이미 알려준 조건] ${JSON.stringify(describeFacts(facts))}\n[진행 상태] ${flow}\n[최근 대화]\n${history || "없음"}\n\n[고객 질문] ${question}`,
  }];
  const system = [{ type: "text", text: `${INSTRUCTIONS}\n\n[공고]\n${JSON.stringify(benefitForPrompt(benefit))}` }];
  const tokens: Tokens = { input: 0, output: 0 };
  let reply: Partial<HelperMessage> | null = null;
  try {
    for (let round = 0; round < 4; round += 1) {
      if (round > 0) reserveCall(env, undefined, (deps.now ?? (() => new Date()))());
      const response = await callClaude({ system, tools: TOOLS, messages }, { fetcher, env }, tokens);
      const uses = (response.content ?? []).filter((block) => block.type === "tool_use");
      if (response.stop_reason !== "tool_use" || !uses.length) {
        reply = parseReply((response.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join(""), question, turns);
        break;
      }
      // 응답 내용(생각 블록 포함)은 그대로 다시 보내고, tool_use마다 tool_result를 하나씩 붙인다.
      messages.push({ role: "assistant", content: response.content });
      messages.push({ role: "user", content: uses.map((use) => {
        const args = (use.input ?? {}) as { facts?: unknown; pending_answer?: unknown };
        facts = mergeFacts(facts, args.facts, now);
        if (recheck.active && recheck.key && (args.pending_answer === "예" || args.pending_answer === "아니오")) {
          const label = recheck.key === "arrears" || recheck.key === "delinquency" ? (args.pending_answer === "예" ? "있어요" : "없어요") : args.pending_answer;
          const applied = applyChoice(benefit, facts, recheck, label);
          if (applied.matched) facts = applied.facts;
        }
        return { type: "tool_result", tool_use_id: use.id, content: JSON.stringify(eligibilityToolResult(benefit, helperStatus(benefit, facts, recheck.skipped, now))) };
      }) });
    }
  } catch (error) {
    if (error instanceof HelperError) throw error;
    logger.warn({ reason: error instanceof Error ? error.message : "unknown" }, "이로운도우미 Claude 호출 실패");
  }
  const used = { ...tokens, model: helperModel(env) };
  if (!reply) {
    out.push(fallback(benefit.id));
    return done({ customerText: question, usage: used });
  }
  out.push(message(benefit.id, reply, true));
  if (recheck.active) {
    const after = helperStatus(benefit, facts, recheck.skipped, now);
    const changed = after.kind !== before?.kind || (after.next?.key ?? null) !== (before?.next?.key ?? null);
    recheck = { active: true, key: after.next?.key ?? null, skipped: recheck.skipped };
    if (changed) out.push(recheckMessage(benefit, facts, after, "이어서 확인"));
  }
  logger.info({ benefitId: benefit.id, ...used, recheck: recheck.active }, "이로운도우미 응답");
  return done({ customerText: question, usage: used });
}

export const helperPlainText = plain;

