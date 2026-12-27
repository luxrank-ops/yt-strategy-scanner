#!/usr/bin/env node
// strategy-lab/scripts/cleanup-apply.mjs — 보관함 정리 매니페스트 검토·실행 도구 (기본 dry-run)
//
// ⚠️ 이 스크립트는 2026-12-27 진화 루프에서 "실행하지 않았다". 사용자가 백업을 확인하고 승인한 뒤에만 실행한다.
// 안전장치:
//  - 기본은 DRY-RUN: 라이브 GET 1회 + 매니페스트 대조만 하고 아무것도 삭제하지 않는다.
//  - 실제 삭제는 `--apply --confirm DELETE-<deleteCount>` 를 정확히 넘겼을 때만.
//  - 백업 파일(strategy-lab/out/backups/strategies-snapshot-2026-12-27.json)이 없으면 거부.
//  - 실행 직전 라이브 목록을 다시 읽어, 매니페스트의 deleteCandidates id가 실제로 존재하는지 확인한 뒤에만 삭제.
//  - 삭제 응답이 ok:true·deleted:true가 아니면 즉시 중단(기존 항목 보존 로직은 Worker v22.3의 withStateMutation).
//
// 사용:
//   node strategy-lab/scripts/cleanup-apply.mjs                         # dry-run(기본)
//   node strategy-lab/scripts/cleanup-apply.mjs --apply --confirm DELETE-104
//   node strategy-lab/scripts/cleanup-apply.mjs --manifest <path> --endpoint <url> --delay-ms 300
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..'); // strategy-lab/
const WORKSPACE = path.resolve(ROOT, '..'); // repo root

function arg(name, def = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const hasFlag = (name) => process.argv.includes(name);

const ENDPOINT = arg('--endpoint', 'https://yt-strategy-extractor.luxrank.workers.dev');
const MANIFEST = arg('--manifest', path.join(ROOT, 'out', 'cleanup-manifest-2026-12-27.json'));
const DELAY_MS = Number(arg('--delay-ms', '300'));

async function getLive() {
  const res = await fetch(`${ENDPOINT}/api/strategies`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET /api/strategies HTTP ${res.status}`);
  const j = await res.json();
  return Array.isArray(j.strategies) ? j.strategies : [];
}

async function main() {
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  const del = manifest.deleteCandidates || [];
  const keep = manifest.keep || [];
  const live = await getLive();
  const liveIds = new Set(live.map((x) => String(x?.id)));
  const presentDel = del.filter((d) => liveIds.has(d.id));
  const missingDel = del.filter((d) => !liveIds.has(d.id));
  const keepPresent = keep.filter((k) => liveIds.has(k.id)).length;

  console.log('=== 보관함 정리 매니페스트 대조 (DRY-RUN) ===');
  console.log(`매니페스트: ${MANIFEST}`);
  console.log(`라이브 현재: ${live.length}건 · 유지(keep) ${keep.length}개 중 존재 ${keepPresent} · 삭제 권장 ${del.length}개 중 존재 ${presentDel.length} · 이미 없음 ${missingDel.length}`);
  console.log(`백업 경로: ${manifest.backupSnapshotPath} (sha256 ${manifest.backupSnapshotSha256})`);
  console.log('삭제 권장 상위 10개:');
  for (const d of presentDel.slice(0, 10)) console.log(`  - ${d.id} | ${d.name} | ${d.reasonCode} → 대표 ${d.duplicateOf}`);

  if (!hasFlag('--apply')) {
    console.log('\n[dry-run] 아무것도 삭제하지 않았습니다. 실제 실행: --apply --confirm DELETE-' + presentDel.length);
    return;
  }
  if (String(arg('--confirm', '')) !== `DELETE-${presentDel.length}`) {
    console.error(`\n[중단] --confirm 값이 DELETE-${presentDel.length} 와 일치하지 않습니다. 아무것도 삭제하지 않았습니다.`);
    process.exit(2);
  }
  const backupFull = path.join(WORKSPACE, manifest.backupSnapshotPath);
  try { await access(backupFull); } catch { console.error(`[중단] 백업 파일이 없습니다: ${backupFull}`); process.exit(3); }

  console.log(`\n[apply] 백업 확인 완료 — ${presentDel.length}개 순차 삭제 시작 (${DELAY_MS}ms 간격)`);
  let ok = 0, failed = [];
  for (const d of presentDel) {
    try {
      const res = await fetch(`${ENDPOINT}/api/strategies/${encodeURIComponent(d.id)}`, { method: 'DELETE', headers: { Accept: 'application/json' } });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.deleted === true) { ok++; }
      else if (res.ok && j.deleted === false) { console.log(`  (이미 없음) ${d.id}`); }
      else { failed.push({ id: d.id, status: res.status, error: j.error || null }); console.error(`  실패 ${d.id} HTTP ${res.status} ${j.error || ''}`); break; }
    } catch (e) { failed.push({ id: d.id, error: String(e.message || e) }); console.error(`  오류 ${d.id}: ${e.message}`); break; }
    if (DELAY_MS > 0) await new Promise((r) => setTimeout(r, DELAY_MS));
  }
  console.log(`\n완료: 삭제 성공 ${ok}건 · 실패 ${failed.length}건`);
  if (failed.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
