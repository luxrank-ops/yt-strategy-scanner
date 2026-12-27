// strategy-lab/src/cleanup-manifest.mjs — 라이브 보관함 120개 정리 매니페스트(삭제는 절대 실행하지 않음)
// 사용자 지시(2026-12-27): "너가 검증해서 불필요한 매매법은 삭제시켜"
//  → 안전 원칙: 라이브 DELETE API 호출 금지. 백업 + keep/delete 후보 목록 + 검토용 스크립트/스펙만 제공한다.
//
// 사용: node src/cleanup-manifest.mjs --out out/cleanup-manifest-2026-12-27.json
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[k] = true;
    else out[k] = next, i++;
  }
  return out;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function buildManifest({ snapshot, snapshotRaw, baselineLedger, snapshotHash, backupPath, liveCount }) {
  const rows = baselineLedger.strategies;
  const byId = new Map(rows.map((r) => [r.strategyId, r]));
  const snapById = new Map(snapshot.strategies.map((s) => [s.id, s]));
  const order = new Map(snapshot.strategies.map((s, i) => [s.id, i]));

  // 거래열 지문 그룹(같은 신호로 붕괴한 중복 묶음)
  const groups = new Map();
  for (const r of rows) {
    const key = r.duplicateOf || r.strategyId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const keep = [];
  const deleteCandidates = [];
  const groupSummary = [];

  for (const [key, members] of groups) {
    const sorted = members.slice().sort((a, b) => (b.score || 0) - (a.score || 0) || (order.get(a.strategyId) ?? 1e9) - (order.get(b.strategyId) ?? 1e9));
    const rep = sorted[0];
    const isHoldRep = rep.status === 'HOLD';
    const reasonCode = isHoldRep ? 'HOLD_UNIQUE_GROUP_REPRESENTATIVE' : 'UNIQUE_RULE_QUARANTINE_ARCHIVE';
    const reason = isHoldRep
      ? `고유 거래열 그룹(${members.length}개)의 대표 — 하드 차단 0·HOLD(점수 ${rep.score}·등급 ${rep.grade}). 실노출은 0(보류)이고 관찰·재검증용으로만 유지.`
      : `고유 거래열 그룹(${members.length}개)의 유일한 대표 — 격리(QUARANTINE, 점수 ${rep.score}) 상태. 실노출 0, 규칙 자체는 고유하므로 보존용(사용자가 원하면 함께 삭제 가능).`;
    const repSnap = snapById.get(rep.strategyId);
    keep.push({
      id: rep.strategyId, name: rep.name, category: rep.category || repSnap?.category || '',
      status: rep.status, grade: rep.grade, score: rep.score,
      reasonCode, reason, groupSize: members.length, tradeStreamSignature: rep.tradeSignature || null,
      metrics: {
        wfOosTrades: rep.walkForward?.afterPooled?.trades ?? 0, wfWinRatePct: rep.walkForward?.afterPooled?.winRatePct ?? null,
        wfProfitFactor: rep.walkForward?.afterPooled?.profitFactor ?? null, wfExpectancyR: rep.walkForward?.afterPooled?.expectancyR ?? null,
        holdoutSwitchTrades: rep.holdout?.afterRegimePolicy?.trades ?? 0,
      },
      exposureWeight: 0,
    });
    for (let i = 1; i < sorted.length; i++) {
      const d = sorted[i];
      deleteCandidates.push({
        id: d.strategyId, name: d.name, category: d.category || snapById.get(d.strategyId)?.category || '',
        reasonCode: 'DUPLICATE_EXACT', duplicateOf: rep.strategyId, underlyingStatus: d.status, score: d.score,
        note: `대표 ${rep.strategyId}와 동일 거래열(같은 신호·같은 체결). 보관함에서 중복 제거 대상.`,
      });
    }
    groupSummary.push({
      representativeId: rep.strategyId, representativeName: rep.name, status: rep.status, score: rep.score,
      groupSize: members.length, keepCount: 1, deleteCount: members.length - 1,
      memberIds: sorted.map((m) => m.strategyId),
    });
  }

  const deadSignalCount = rows.filter((r) => (r.auditSummary?.codes || []).includes('RSI_BAND_IMPOSSIBLE')).length;
  const quarantineCount = rows.filter((r) => r.status === 'QUARANTINE').length;
  const duplicateCount = rows.filter((r) => r.duplicateOf).length;
  const summary = {
    total: rows.length, keepCount: keep.length, deleteCount: deleteCandidates.length,
    duplicateCount, deadSignalCount, quarantineCount,
    holdCount: rows.filter((r) => r.status === 'HOLD').length,
    keepHold: keep.filter((k) => k.status === 'HOLD').length,
    keepUniqueQuarantine: keep.filter((k) => k.status !== 'HOLD').length,
    adoptCount: rows.filter((r) => r.status === 'ADOPT').length,
    liveServerCountObserved: liveCount ?? null,
  };

  return {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    asOf: '2026-12-27',
    purpose: '라이브 보관함 120개 매매법 정리 후보 목록 — 사용자 승인용. 이 파일은 아무것도 삭제하지 않는다.',
    basis: 'strategy-lab/out/baseline-2026-12-27/grade-ledger.json (2026-12-27 120개 전수 실측: ADOPT 0·HOLD 23·QUARANTINE 97, 고유 거래열 16개) + 2026-12-27 진화 루프(1~6차) 검증 결과',
    backupSnapshotPath: backupPath,
    backupSnapshotSha256: snapshotHash,
    originalSnapshotPath: 'strategy-lab/data/strategies-snapshot-2026-12-27.json',
    liveStorageCountAtGeneration: liveCount ?? null,
    summary,
    reasonLegend: {
      HOLD_UNIQUE_GROUP_REPRESENTATIVE: '고유 거래열 그룹의 대표 HOLD — 유지(관찰 전용, 실노출 0)',
      UNIQUE_RULE_QUARANTINE_ARCHIVE: '고유 거래열 그룹의 유일한 대표 QUARANTINE — 규칙 보존용 유지(실노출 0), 원하면 삭제 가능',
      DUPLICATE_EXACT: '다른 유지 전략과 거래열이 완전히 동일한 중복 — 삭제 권장',
    },
    keep,
    deleteCandidates,
    groupSummary,
    safety: {
      liveDeleteExecuted: false, livePostExecuted: false, kvWrites: 0,
      note: '이 매니페스트 생성 과정에서 라이브 서버 쓰기(삭제·추가)는 한 번도 실행하지 않았습니다. 실제 삭제는 사용자가 백업을 확인한 뒤 scripts/cleanup-apply.mjs --apply 로 별도 실행해야 합니다.',
    },
    apiSpec: {
      list: 'GET https://yt-strategy-extractor.luxrank.workers.dev/api/strategies → { ok, strategies[120], storage:{count,bytes} }',
      delete: 'DELETE https://yt-strategy-extractor.luxrank.workers.dev/api/strategies/:id → { ok, deleted:true, id, count } (id는 [A-Za-z0-9_-]{1,48})',
      addOrUpdate: 'POST /api/strategies 본문 { strategy:{...}, id?:string, duplicatePolicy?:"warn"|"rejectExact"|"allow" } — 같은 id가 있으면 교체, 없으면 신규 추가(기존 항목은 잘리지 않음: 상한 무제한)',
      auth: 'GET /api/auth/status — 2026-12-27 20:00 KST 실측 { enabled:false, unlocked:true }. 보안 잠금이 켜지면 비GET 요청은 JWT 인증 필요.',
      backup: `먼저 ${backupPath}(sha256 ${snapshotHash})와 GET /api/strategies 응답을 저장한 뒤 진행하세요.`,
    },
    reviewScript: 'strategy-lab/scripts/cleanup-apply.mjs (기본 dry-run, --apply 시에만 실제 DELETE)',
    recommendedExecutor: '사용자 승인 후 메인 에이전트 또는 사용자가 직접 실행',
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.outDir || path.join(LAB_ROOT, 'out');
  const outPath = args.out || path.join(outDir, 'cleanup-manifest-2026-12-27.json');
  const snapPath = path.join(LAB_ROOT, 'data', 'strategies-snapshot-2026-12-27.json');
  const snapshotRaw = await readFile(snapPath);
  const snapshot = JSON.parse(snapshotRaw.toString('utf8'));
  const snapshotHash = sha256(snapshotRaw);
  const backupDir = path.join(outDir, 'backups');
  await mkdir(backupDir, { recursive: true });
  const backupPathRel = 'strategy-lab/out/backups/strategies-snapshot-2026-12-27.json';
  await copyFile(snapPath, path.join(LAB_ROOT, 'out', 'backups', 'strategies-snapshot-2026-12-27.json'));
  const baselineLedger = JSON.parse(await readFile(path.join(outDir, 'baseline-2026-12-27', 'grade-ledger.json'), 'utf8'));

  // 라이브 개수 확인(읽기 전용 GET 1회 — 실패해도 진행)
  let liveCount = null;
  try {
    const res = await fetch('https://yt-strategy-extractor.luxrank.workers.dev/api/strategies', { headers: { Accept: 'application/json' } });
    if (res.ok) { const j = await res.json(); liveCount = j?.storage?.count ?? (Array.isArray(j?.strategies) ? j.strategies.length : null); }
  } catch { /* 오프라인 허용 */ }

  const manifest = buildManifest({ snapshot, snapshotRaw, baselineLedger, snapshotHash, backupPath: backupPathRel, liveCount });
  await writeFile(outPath, JSON.stringify(manifest, null, 1));
  console.log(JSON.stringify({ outPath, summary: manifest.summary, backupSnapshotPath: manifest.backupSnapshotPath, sha256: snapshotHash }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
