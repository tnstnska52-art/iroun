import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import type { Benefit } from "./benefit-domain";

type Client = Pick<typeof pool, "query">;
type SourceNotice = Pick<Benefit, "title" | "agency" | "summary" | "support" | "checks">;
export type AiCandidate = {
  benefit: Benefit;
  input: string;
  hash: string;
  kind: "new" | "unprocessed" | "changed";
};

const sources = ["bizinfo", "kstartup", "gov24", "welfareCentral", "welfareLocal"];
const eligible = `b.data->>'isTest' IS DISTINCT FROM 'true' AND b.data->>'audience' = '사업'
  AND split_part(b.id, '-', 1) = ANY($1::text[])`;
const candidateFrom = `FROM iroun_ai_notice_inputs n JOIN iroun_benefits b ON b.id = n.benefit_id
  WHERE ${eligible} AND (n.processed_hash <> n.input_hash OR
    (n.processed_hash IS NULL AND b.data #>> '{extraction,ai,model}' IS NULL))`;
const collectedToday = `(n.first_seen_at AT TIME ZONE 'Asia/Seoul')::date = (now() AT TIME ZONE 'Asia/Seoul')::date`;
const candidateKind = `CASE WHEN n.processed_hash IS NOT NULL THEN 'changed'
  WHEN ${collectedToday} THEN 'new' ELSE 'unprocessed' END`;
const auditIndexLock = 727008;

/** Prepare the lookup index outside migrations so PostgreSQL keeps accepting audit writes. */
export async function ensureAiNoticeInputIndex(): Promise<void> {
  const client = await pool.connect();
  let locked = false;
  let releaseError: Error | undefined;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [auditIndexLock]);
    locked = true;
    const { rows } = await client.query(`
      SELECT indisvalid FROM pg_index
      WHERE indexrelid = to_regclass('public.iroun_audit_official_ai_source_idx')`);
    if (rows[0]?.indisvalid) return;
    if (rows.length) await client.query("DROP INDEX CONCURRENTLY IF EXISTS public.iroun_audit_official_ai_source_idx");
    await client.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS iroun_audit_official_ai_source_idx
      ON iroun_audit(subject, id DESC) WHERE actor LIKE 'official-%'`);
  } finally {
    if (locked) {
      await client.query("SELECT pg_advisory_unlock($1)", [auditIndexLock]).catch(() => {
        releaseError = new Error("AI notice audit index lock release failed");
      });
    }
    client.release(releaseError);
  }
}

// The hash covers exactly the UTF-8 user message sent to Claude.
export function aiNoticeInput(notice: SourceNotice): string {
  const { title, agency, summary, support, checks } = notice;
  const text = [summary, support !== summary ? support : "", checks.join("\n")].filter(Boolean).join("\n");
  const limit = 7000;
  const cut = text.charCodeAt(limit - 1);
  const body = text.slice(0, text.length > limit && cut >= 0xd800 && cut <= 0xdbff ? limit - 1 : limit);
  return `공고 제목: ${title}\n주관·소관 기관: ${agency}\n\n공고 원문:\n${body}`;
}

const inputHash = (input: string) => createHash("sha256").update(input, "utf8").digest("hex");

function sourceNotice(data: unknown): SourceNotice | undefined {
  if (!data || typeof data !== "object") return;
  const { title, agency, summary, support, checks } = data as Partial<SourceNotice>;
  if (typeof title !== "string" || typeof agency !== "string" || typeof summary !== "string" || typeof support !== "string" ||
      !Array.isArray(checks) || !checks.every((check) => typeof check === "string")) return;
  return { title, agency, summary, support, checks };
}

/** Save the parsed official proposal in the same transaction as collection. */
export async function recordAiNoticeInput(
  client: Client,
  notice: Benefit,
  prior?: Pick<Benefit, "extraction">,
): Promise<void> {
  if (notice.isTest || notice.audience !== "사업" || !sources.some((source) => notice.id.startsWith(`${source}-`))) return;
  const input = aiNoticeInput(notice);
  await client.query(`
    INSERT INTO iroun_ai_notice_inputs(benefit_id, input_text, input_hash, processed_hash, first_seen_at)
    VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN $3 END, CASE WHEN $5::boolean THEN now() END)
    ON CONFLICT (benefit_id) DO UPDATE
      SET input_text = EXCLUDED.input_text, input_hash = EXCLUDED.input_hash, observed_at = EXCLUDED.observed_at
      WHERE iroun_ai_notice_inputs.input_hash <> EXCLUDED.input_hash`,
  [notice.id, input, inputHash(input), Boolean(prior?.extraction?.ai), !prior]);
}

/** Establish legacy baselines from source proposals without writing to the benefit or calling Claude. */
export async function backfillAiNoticeInputs(): Promise<number> {
  let inserted = 0;
  let afterId = "";
  for (;;) {
    const { rows: page } = await pool.query<{ id: string }>(`
      SELECT id FROM iroun_benefits WHERE id > $1 ORDER BY id LIMIT 200`, [afterId]);
    if (!page.length) return inserted;
    afterId = page[page.length - 1]!.id;

    const { rows } = await pool.query(`
      WITH missing AS MATERIALIZED (
        SELECT b.id, b.data, b.updated_at, b.data #>> '{extraction,ai,model}' IS NOT NULL AS has_ai
        FROM iroun_benefits b
        LEFT JOIN iroun_ai_notice_inputs n ON n.benefit_id = b.id
        WHERE b.id = ANY($2::text[]) AND ${eligible} AND n.benefit_id IS NULL
      )
      SELECT m.id, m.has_ai, s.proposal, CASE WHEN NOT m.has_ai THEN m.data END AS unprocessed,
             f.created_at AS first_seen_at, coalesce(s.created_at, m.updated_at) AS observed_at
      FROM missing m
      LEFT JOIN LATERAL (
        SELECT a.data->'proposed' AS proposal, a.created_at FROM iroun_audit a
        WHERE a.subject = m.id AND a.actor LIKE 'official-%' AND jsonb_typeof(a.data->'proposed') = 'object'
          AND (a.action LIKE '공식 자료 신규 %'
            OR a.action IN ('공식 원문 최초 기준점·기존 자료 보존', '공식 자료 변경 검토대기'))
        ORDER BY a.id DESC LIMIT 1
      ) s ON true
      LEFT JOIN LATERAL (
        SELECT min(a.created_at) AS created_at FROM iroun_audit a
        WHERE a.subject = m.id AND a.actor LIKE 'official-%' AND jsonb_typeof(a.data->'proposed') = 'object'
          AND a.action LIKE '공식 자료 신규 %'
      ) f ON true
      ORDER BY m.id`, [sources, page.map(({ id }) => id)]);

    const values: { benefit_id: string; input_text: string; input_hash: string; processed_hash: string | null;
      first_seen_at: Date | null; observed_at: Date }[] = [];
    for (const row of rows) {
      const notice = sourceNotice(row.proposal) ?? sourceNotice(row.unprocessed);
      // Older published rows may no longer have an independent source copy. Their first
      // captured official proposal establishes the baseline instead of spending a call.
      if (!notice) continue;
      const input = aiNoticeInput(notice);
      const hash = inputHash(input);
      values.push({ benefit_id: row.id, input_text: input, input_hash: hash, processed_hash: row.has_ai ? hash : null,
        first_seen_at: row.first_seen_at, observed_at: row.observed_at });
    }
    if (!values.length) continue;
    const result = await pool.query(`
      INSERT INTO iroun_ai_notice_inputs(benefit_id, input_text, input_hash, processed_hash, first_seen_at, observed_at)
      SELECT v.* FROM jsonb_to_recordset($1::jsonb) AS v(
        benefit_id text, input_text text, input_hash text, processed_hash text, first_seen_at timestamptz, observed_at timestamptz
      )
      JOIN iroun_benefits b ON b.id = v.benefit_id
      ORDER BY b.id FOR KEY SHARE OF b
      ON CONFLICT (benefit_id) DO NOTHING`, [JSON.stringify(values)]);
    inserted += result.rowCount ?? 0;
  }
}

export async function getAiCandidates(limit = 50): Promise<AiCandidate[]> {
  const { rows } = await pool.query(`
    SELECT b.data AS benefit, n.input_text AS input, n.input_hash AS hash, ${candidateKind} AS kind
    ${candidateFrom}
    ORDER BY (n.processed_hash IS NOT NULL), (${collectedToday}) DESC NULLS LAST, n.observed_at DESC, n.benefit_id
    LIMIT $2`, [sources, Math.min(50, Math.max(0, Math.trunc(limit)))]);
  return rows as AiCandidate[];
}

export async function getAiCandidateCounts(): Promise<Record<AiCandidate["kind"], number>> {
  const { rows } = await pool.query(`SELECT ${candidateKind} AS kind, count(*)::int AS count ${candidateFrom} GROUP BY 1`, [sources]);
  const counts = { new: 0, unprocessed: 0, changed: 0 };
  for (const row of rows as { kind: AiCandidate["kind"]; count: number }[]) counts[row.kind] = row.count;
  return counts;
}

/** Reject a result when official collection has already recorded a different input. */
export async function markAiProcessed(client: Client, id: string, hash: string): Promise<boolean> {
  const result = await client.query(`
    UPDATE iroun_ai_notice_inputs SET processed_hash = $2
    WHERE benefit_id = $1 AND input_hash = $2 RETURNING benefit_id`, [id, hash]);
  return Boolean(result.rowCount);
}

export async function reserveAiDailyCall(limit: number, client: Client = pool): Promise<boolean> {
  if (!Number.isSafeInteger(limit) || limit < 1) return false;
  const result = await client.query(`
    INSERT INTO iroun_ai_notice_daily_usage(day, calls) VALUES ((now() AT TIME ZONE 'Asia/Seoul')::date, 1)
    ON CONFLICT (day) DO UPDATE SET calls = iroun_ai_notice_daily_usage.calls + 1
    WHERE iroun_ai_notice_daily_usage.calls < $1 RETURNING calls`, [limit]);
  return Boolean(result.rowCount);
}

export async function getAiDailyUsage(client: Client = pool): Promise<number> {
  const { rows } = await client.query(`
    SELECT calls FROM iroun_ai_notice_daily_usage WHERE day = (now() AT TIME ZONE 'Asia/Seoul')::date`);
  return rows[0]?.calls ?? 0;
}
