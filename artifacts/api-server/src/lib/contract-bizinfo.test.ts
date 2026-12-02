import assert from "node:assert/strict";
import { it } from "vitest";
import { captureContractPage, captureFullCatalog, contractCatalogResponse, readBoundedCatalogJson, shouldReadFullCatalog, type ContractCatalogState } from "./contract-bizinfo";

const at = "2026-12-02T01:00:00.000Z";
const now = Date.parse(at);
function rows(start: number, n: number, total: number) {
  return Array.from({ length: n }, (_, i) => ({
    pblancId: `PBLN_${i + start}`, pblancNm: `[경기] 사업 ${i + start}`,
    pblancUrl: "/sii/siia/selectSIIA200Detail.do?pblancId=PBLN_" + (i + start),
    pldirSportRealmLclasCodeNm: i % 2 ? "금융" : "경영", hashTags: "경기", trgetNm: "소상공인",
    totCnt: String(total), unknownProviderField: "private",
  }));
}

it("includes finance and regional rows, strips unmapped fields, and supports real per-row totCnt", () => {
  const state: ContractCatalogState = {};
  assert(captureFullCatalog(state, { jsonArray: rows(1, 201, 201) }, at));
  const result = contractCatalogResponse(state, now, 60, 1);
  assert.equal(result.complete, true);
  assert.equal(result.rows.length, 201);
  assert(result.rows.some(row => row.pldirSportRealmLclasCodeNm === "금융"));
  assert(result.rows.every(row => row.hashTags === "경기" && !("unknownProviderField" in row)));
});

it("publishes provisional first pages, resumes at page 2, and replaces the snapshot only when complete", () => {
  const state: ContractCatalogState = {};
  assert.equal(captureContractPage(state, 1, { item: rows(1, 100, 102) }, at), 2);
  const first = contractCatalogResponse(state, now, 60, 1);
  assert.equal(first.complete, false);
  assert("freshPartial" in first && first.freshPartial);
  assert.equal(shouldReadFullCatalog(state, 60, now), false);
  assert.equal(captureContractPage(state, 2, { jsonArray: rows(101, 2, 102) }, at), 1);
  assert.equal(contractCatalogResponse(state, now, 60, 1).rows.length, 102);
  assert(state.snapshot);
});

it("keeps last confirmed rows on truncated, duplicate, changed-total, or expired scans", () => {
  const state: ContractCatalogState = {};
  assert(captureFullCatalog(state, { item: rows(8, 1, 1) }, at));
  const later = new Date(now + 60000).toISOString();
  assert.equal(captureFullCatalog(state, { item: rows(1, 50, 500) }, later), false);
  captureContractPage(state, 1, { item: rows(1, 100, 103) }, later);
  captureContractPage(state, 2, { item: rows(100, 2, 102) }, later);
  const served = contractCatalogResponse(state, now + 60000, 60, 1);
  assert.equal(served.complete, false);
  assert.deepEqual(served.rows.map(r => r.pblancId), ["PBLN_8"]);
  assert.equal(served.checkedAt, at);
  assert(!("freshPartial" in served));
  assert.equal(contractCatalogResponse({snapshot: state.snapshot}, now + 3600001, 60, 1).complete, false);
});

it("requires valid count, identity, official link, and explicit provider evidence for zero", () => {
  for (const body of [{ item: [] }, { item: rows(2, 1, 2) }, { item: [...rows(1, 1, 2), ...rows(1, 1, 2)] },
    { item: [{ ...rows(1, 1, 1)[0], pblancUrl: "https://example.invalid/b" }] },
    { item: [{ ...rows(1, 1, 1)[0], pblancId: "not-notice" }] }]) {
    assert.equal(captureFullCatalog({}, body, at), false);
  }
  assert.equal(contractCatalogResponse({}, now, 60, 1).complete, false);
  const empty: ContractCatalogState = {};
  assert(captureFullCatalog(empty, { jsonArray: [], totCnt: "0" }, at));
  assert.equal(contractCatalogResponse(empty, now, 60, 1).complete, true);
});

it("bounds decompressed bytes, even if the provider omits or understates Content-Length", async () => {
  assert.deepEqual(await readBoundedCatalogJson(new Response('{"목록":[]}')), {목록: []});
  await assert.rejects(readBoundedCatalogJson(new Response("x".repeat(100), { headers: { "Content-Length": "1" } }), 3), /크기/);
  await assert.rejects(readBoundedCatalogJson(new Response("{}", { headers: { "Content-Length": "10000" } }), 3), /크기/);
  const pending: ContractCatalogState = { fullAttemptFailedAt: at };
  assert.equal(shouldReadFullCatalog(pending, 60, now + 3600000), false);
  assert.equal(shouldReadFullCatalog(pending, 60, now + 7200000), true);
});
