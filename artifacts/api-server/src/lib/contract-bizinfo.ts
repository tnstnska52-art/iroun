export const contractBizinfoStateKey = "bizinfo:contract-catalog";
export const bizinfoPageSize = 100;

// Only public notice fields used by the CRM leave this service.
const providerFields = {
  pblancId: "seq", pblancNm: "title", pblancUrl: "link", jrsdInsttNm: "author",
  excInsttNm: "excInsttNm", bsnsSumryCn: "description", trgetNm: "trgetNm",
  pldirSportRealmLclasCodeNm: "lcategory", reqstBeginEndDe: "reqstDt",
  hashTags: "hashTags", creatPnttm: "pubDate", reqstMthPapersCn: "reqstMthPapersCn",
} as const;

type Row = Partial<Record<keyof typeof providerFields, string>> & { pblancId: string };
type Snapshot = { rows: Row[]; checkedAt: string };
type Progress = Snapshot & { startedAt: string; total: number | null; consistent: boolean; nextPage: number };

export type ContractCatalogState = {
  snapshot?: Snapshot;
  progress?: Progress;
  failedAt?: string;
  fullAttemptFailedAt?: string;
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function count(value: unknown): number | null {
  if (!["number", "string"].includes(typeof value) || !/^\d+$/.test(String(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function notice(value: unknown): Row | undefined {
  const raw = object(value);
  const row: Partial<Row> = {};
  for (const [name, alias] of Object.entries(providerFields)) {
    const text = raw[name] || raw[alias];
    if (typeof text === "string" && text.trim()) row[name as keyof Row] = text.trim();
  }
  if (!row.pblancId || !/^PBLN_[A-Z0-9_]+$/i.test(row.pblancId) || !row.pblancNm || !row.pblancUrl) return;
  try {
    const url = new URL(row.pblancUrl, "https://www.bizinfo.go.kr");
    if (url.protocol !== "https:" || !["bizinfo.go.kr", "www.bizinfo.go.kr"].includes(url.host) || url.username || url.password) return;
    row.pblancUrl = url.href;
  } catch { return; }
  return row as Row;
}

// A page window may span multiple scheduled runs. Promote it only when every
// position and distinct notice ID agrees with the provider's full result count.
export function captureContractPage(state: ContractCatalogState, page: number, body: unknown, checkedAt: string, pageSize = bizinfoPageSize): number {
  const data = object(body);
  const rows = providerRows(data);
  const totals = [data.totCnt, ...rows.map(row => object(row).totCnt)].filter(value => value != null);
  const total = count(totals[0]);
  const prior = page === 1 ? undefined : state.progress;
  const aligned = (page === 1 || prior?.nextPage === page) && (!prior || prior.total === total);
  const merged = new Map((prior?.rows ?? []).map(row => [row.pblancId, row]));
  let consistent = aligned && (prior?.consistent ?? true) && total !== null
    && totals.every(value => count(value) === total) && rows.length <= pageSize;
  for (const value of rows) {
    const row = notice(value);
    if (!row || merged.has(row.pblancId)) consistent = false;
    if (row) merged.set(row.pblancId, row);
  }
  const seenPositions = (page - 1) * pageSize + rows.length;
  const last = rows.length < pageSize || total === null || seenPositions >= total;
  const progress = { rows: [...merged.values()], checkedAt, startedAt: prior?.startedAt ?? checkedAt, total, consistent, nextPage: last ? 1 : page + 1 };
  if (last && consistent && total === seenPositions && merged.size === total) {
    state.snapshot = { rows: progress.rows, checkedAt };
    delete state.progress;
    delete state.failedAt;
    return 1;
  }
  state.progress = progress;
  if (last) state.failedAt = checkedAt;
  return progress.nextPage;
}

export function contractCatalogResponse(state: ContractCatalogState, now: number, intervalMinutes: number, maxPages: number) {
  const snapshot = state.snapshot;
  if (snapshot) {
    // One approved window per interval; larger catalogs need several windows.
    const windows = Math.max(1, Math.ceil(snapshot.rows.length / bizinfoPageSize / maxPages));
    const age = now - Date.parse(snapshot.checkedAt);
    const complete = age >= 0 && age <= windows * intervalMinutes * 60000
      && (!state.failedAt || state.failedAt < snapshot.checkedAt);
    return { ...snapshot, complete };
  }
  const partial = state.progress;
  const freshPartial = !!partial && partial.consistent && partial.rows.length > 0
    && (!state.failedAt || state.failedAt < partial.startedAt)
    && now - Date.parse(partial.startedAt) <= Math.max(1, Math.ceil((partial.total ?? 0) / bizinfoPageSize / maxPages)) * intervalMinutes * 60000;
  return { rows: partial?.rows ?? [], checkedAt: partial?.checkedAt ?? new Date(now).toISOString(), complete: false,
    ...(freshPartial ? { freshPartial: true } : {}) };
}

export function providerRows(body: unknown): unknown[] {
  const data = object(body);
  const rows = data.jsonArray ?? data.item;
  if (!Array.isArray(rows)) throw new Error("기업마당 공고 목록 형식 확인 필요");
  return rows;
}

export function captureFullCatalog(state: ContractCatalogState, body: unknown, checkedAt: string) {
  const rows = providerRows(body);
  const candidate: ContractCatalogState = {};
  captureContractPage(candidate, 1, body, checkedAt, Math.max(rows.length, 1));
  if (!candidate.snapshot) return false;
  state.snapshot = candidate.snapshot;
  delete state.progress;
  delete state.failedAt;
  delete state.fullAttemptFailedAt;
  return true;
}

export function shouldReadFullCatalog(state: ContractCatalogState, intervalMinutes: number, now: number) {
  const interval = intervalMinutes * 60000;
  // After a failed full fetch give the bounded pager at least one whole pass.
  // With a one-call budget this prevents an unsupported bulk format from starving pagination.
  if (state.progress && state.progress.nextPage > 1) return false;
  if (state.fullAttemptFailedAt && now - Date.parse(state.fullAttemptFailedAt) < 2 * interval) return false;
  return !state.snapshot || now - Date.parse(state.snapshot.checkedAt) >= interval;
}

export async function readBoundedCatalogJson(response: Response, maximumBytes = 16 * 1024 * 1024): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error("기업마당 응답 실패");
  const reader = response.body.getReader();
  let size = 0;
  const decoder = new TextDecoder();
  let json = "";
  try {
    if (Number(response.headers.get("content-length")) > maximumBytes) throw new Error("기업마당 응답 크기 초과");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximumBytes) throw new Error("기업마당 응답 크기 초과");
      json += decoder.decode(value, {stream:true});
    }
    return JSON.parse(json + decoder.decode()) as unknown;
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
