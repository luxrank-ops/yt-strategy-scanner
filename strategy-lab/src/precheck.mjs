// strategy-lab/src/precheck.mjs — 0토큰 프리체크(정기 실행 전 변경 감지)
// 변경이 없으면(스냅샷 해시·시세 최신일·커밋 SHA 모두 그대로) evolve를 건너뛴다 → LLM(Arena) 비용 0.
// 출력: 한 줄 JSON {"changed":true|false,"reasons":[...]}  (워크플로는 GITHUB_OUTPUT에 기록)
// 사용: node src/precheck.mjs [--snapshot data/strategies-snapshot-2026-12-27.json] [--prices data/prices/prices-3y.json]
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { compactStrategyItem, sha256, LIVE_STRATEGIES_URL, LAB_ROOT } from './snapshot.mjs';
import { fetchYahooDaily } from './fetch-prices.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

async function latestSnapshotPath() {
  const dir = path.join(LAB_ROOT, 'data');
  const files = (await readdir(dir)).filter((f) => /^strategies-snapshot-.*\.json$/.test(f)).sort();
  return path.join(dir, files[files.length - 1] || 'strategies-snapshot.json');
}

export async function precheck({ snapshotPath, pricesPath, fetchImpl = fetch, fetchBenchmark = fetchYahooDaily } = {}) {
  const reasons = [];
  const snapPath = snapshotPath || await latestSnapshotPath();
  let snap;
  try { snap = JSON.parse(await readFile(snapPath, 'utf8')); } catch { snap = { meta: {}, strategies: [] }; }
  // 1) 라이브 보관함 해시 비교
  try {
    const res = await fetchImpl(LIVE_STRATEGIES_URL, { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const data = await res.json();
      const liveHash = sha256(JSON.stringify((data.strategies || []).map(compactStrategyItem)));
      const snapHash = snap?.meta?.hash || sha256(JSON.stringify(snap.strategies || []));
      if (liveHash !== snapHash) reasons.push(`snapshot_hash_changed:${snapHash.slice(0, 8)}→${liveHash.slice(0, 8)}`);
    }
  } catch (e) { reasons.push('live_fetch_failed:' + String(e?.message || e).slice(0, 80)); }
  // 2) 시세 신규 거래일 확인(벤치마크 ^KS11 마지막 봉 날짜 비교)
  try {
    const pj = JSON.parse(await readFile(pricesPath || path.join(LAB_ROOT, 'data/prices/prices-3y.json'), 'utf8'));
    const lastCached = (pj.series?.['^KS11']?.bars || []).at(-1)?.[0] || '';
    const fresh = await fetchBenchmark('^KS11', '5d', '1d');
    const lastFresh = fresh.at(-1)?.[0] || '';
    if (lastFresh && lastCached && lastFresh > lastCached) reasons.push(`new_price_date:${lastCached}→${lastFresh}`);
  } catch (e) { reasons.push('price_fetch_failed:' + String(e?.message || e).slice(0, 80)); }
  // 3) 마지막 실행 커밋 SHA 비교
  try {
    const head = execSync('git rev-parse HEAD', { cwd: LAB_ROOT, encoding: 'utf8' }).trim();
    let prev = null;
    try { prev = JSON.parse(await readFile(path.join(LAB_ROOT, 'out/run-meta.json'), 'utf8')).sourceCommit || null; } catch { /* 첫 실행 */ }
    if (prev && prev !== head) reasons.push(`commit_changed:${prev.slice(0, 7)}→${head.slice(0, 7)}`);
    if (!prev) reasons.push('no_previous_run_meta');
  } catch { /* git 없음 → 무시 */ }

  const changed = reasons.some((r) => !r.startsWith('price_fetch_failed')); // 시세 조회 실패만으로는 강제 실행하지 않음(스냅샷·커밋 변경은 실행)
  return { changed, reasons, snapshotPath: snapPath, checkedAt: new Date().toISOString() };
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const r = await precheck({ snapshotPath: get('--snapshot'), pricesPath: get('--prices') });
  console.log(JSON.stringify(r));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
