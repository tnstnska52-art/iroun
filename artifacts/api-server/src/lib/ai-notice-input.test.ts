import { createHash, randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { backfillAiNoticeInputs, getAiCandidates, getAiDailyUsage, markAiProcessed, reserveAiDailyCall } from "./ai-notice-input";
import type { Benefit } from "./benefit-domain";
import { runMigrations } from "./migrate";
import { stageOfficialNotice } from "./official-ingestion";

const notices: Benefit[] = [];
function sourceNotice(): Benefit {
  const suffix = randomUUID();
  const benefit: Benefit = {
    id: `bizinfo-qa-${suffix}`, title: "시험 소상공인 지원", agency: "시험 기관",
    sourceId: `PBLN_QA_${suffix}`, sourceUrl: `https://www.bizinfo.go.kr/qa?id=${suffix}`,
    kind: "지원금", audience: "사업", category: "경영", region: "전국",
    summary: "공식 요약", support: "지원금 최대 100만원", calculation: "",
    checks: ["소상공인"], documents: [], startsAt: "", endsAt: "", checkedAt: new Date().toISOString(),
    budgetStatus: "확인 필요", status: "확인 필요", reviewStatus: "검토대기", rules: [], isTest: false,
  };
  notices.push(benefit);
  return benefit;
}

async function store(benefit: Benefit) {
  await pool.query("INSERT INTO iroun_benefits(id, source_key, data) VALUES ($1, $1, $2)",
    [benefit.id, JSON.stringify(benefit)]);
}

const processed = (source: Benefit): Benefit => ({
  ...source, summary: "기존 AI 요약", checks: ["기존 AI 조건"], reviewStatus: "공개",
  extraction: { at: source.checkedAt, confidence: 100, evidence: [], missing: [], cautions: [],
    ai: { model: "claude-haiku-4-5", version: 4 } },
});
const candidate = async (id: string) => (await getAiCandidates()).find((x) => x.benefit.id === id);

beforeAll(() => runMigrations());
afterAll(async () => {
  const ids = notices.map((n) => n.id);
  await pool.query("DELETE FROM iroun_benefits WHERE id = ANY($1::text[])", [ids]);
  await pool.query("DELETE FROM iroun_audit WHERE subject = ANY($1::text[])", [ids]);
  await pool.query("DELETE FROM iroun_feed_snapshots WHERE source_id = ANY($1::text[])", [notices.map((n) => n.sourceId)]);
  await pool.end();
});

it("기존 AI 결과는 보존하며 공식 원문 해시가 달라질 때만 다시 처리한다", async () => {
  const source = sourceNotice();
  const current = processed(source);
  await store(current);
  await pool.query("INSERT INTO iroun_audit(actor, action, subject, data) VALUES ($1, $2, $3, $4)", [
    "official-bizinfo-worker", "공식 자료 신규 검토대기", source.id, JSON.stringify({ proposed: source }),
  ]);
  const expected = "공고 제목: 시험 소상공인 지원\n주관·소관 기관: 시험 기관\n\n공고 원문:\n공식 요약\n지원금 최대 100만원\n소상공인";
  const hash = createHash("sha256").update(expected, "utf8").digest("hex");
  await backfillAiNoticeInputs();
  expect((await pool.query("SELECT data FROM iroun_benefits WHERE id = $1", [source.id])).rows[0]?.data).toEqual(current);
  expect((await pool.query("SELECT input_text, input_hash, processed_hash FROM iroun_ai_notice_inputs WHERE benefit_id = $1",
    [source.id])).rows[0]).toEqual({ input_text: expected, input_hash: hash, processed_hash: hash });
  expect(await candidate(source.id)).toBeUndefined();

  const checkedAt = new Date(Date.now() + 1000).toISOString();
  await stageOfficialNotice({ ...source, checkedAt }, "official-bizinfo-worker", { contentHash: "metadata-only" });
  await pool.query("UPDATE iroun_benefits SET data = jsonb_set(data, '{reviewStatus}', '\"검토대기\"') WHERE id = $1",
    [source.id]);
  expect(await candidate(source.id)).toBeUndefined();

  const changed = { ...source, checkedAt, support: "지원금 최대 200만원" };
  await stageOfficialNotice(changed, "official-bizinfo-worker", { contentHash: "source-body-changed" });
  const pending = await candidate(source.id);
  expect(pending).toMatchObject({
    kind: "changed", input: expected.replace("100만원", "200만원"),
    benefit: { summary: current.summary, checks: current.checks, extraction: current.extraction },
  });
  expect(pending?.hash).not.toBe(hash);
  expect(await markAiProcessed(pool, source.id, hash)).toBe(false);
  expect(await markAiProcessed(pool, source.id, pending!.hash)).toBe(true);
  expect(await candidate(source.id)).toBeUndefined();
});

it("처음 수집한 공고와 미정리 공고를 구분하고 원문이 없는 기존 결과는 첫 관측을 기준으로 삼는다", async () => {
  const old = sourceNotice();
  const legacy = sourceNotice();
  const latest = sourceNotice();
  await store(old);
  await store(processed(legacy));
  await backfillAiNoticeInputs();
  expect(await candidate(old.id)).toMatchObject({ kind: "unprocessed" });
  expect(await candidate(legacy.id)).toBeUndefined();
  await stageOfficialNotice(legacy, "official-bizinfo-worker", { contentHash: "first-observation" });
  expect(await candidate(legacy.id)).toBeUndefined();
  await stageOfficialNotice(latest, "official-bizinfo-worker", { contentHash: "new" });
  expect(await candidate(latest.id)).toMatchObject({ kind: "new" });
});

it("서울 기준 같은 날짜의 호출 수를 공유하고 예약을 원자적으로 제한한다", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE iroun_ai_notice_daily_usage (LIKE public.iroun_ai_notice_daily_usage INCLUDING ALL) ON COMMIT DROP");
    expect(await getAiDailyUsage(client)).toBe(0);
    expect(await Promise.all([reserveAiDailyCall(2, client), reserveAiDailyCall(2, client), reserveAiDailyCall(2, client)]))
      .toEqual([true, true, false]);
    expect(await getAiDailyUsage(client)).toBe(2);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
