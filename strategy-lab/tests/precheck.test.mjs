// strategy-lab/tests/precheck.test.mjs — 0토큰 프리체크(변경 없으면 skip)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { precheck } from '../src/precheck.mjs';
import { compactStrategyItem, sha256 } from '../src/snapshot.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FIXTURES } from './helpers.mjs';

test('precheck: 라이브 해시·시세 최신일이 같으면 changed=false(단, 직전 run-meta 없음/커밋 다름은 사유)', async () => {
  const snap = JSON.parse(readFileSync(path.join(FIXTURES, 'mini-snapshot.json'), 'utf8'));
  const liveHash = sha256(JSON.stringify(snap.strategies.map(compactStrategyItem)));
  const snapWithHash = { meta: { hash: liveHash }, strategies: snap.strategies };
  const tmp = path.join(FIXTURES, '_precheck_snap.json');
  const { writeFileSync, rmSync } = await import('node:fs');
  writeFileSync(tmp, JSON.stringify(snapWithHash));
  const fetchImpl = async () => ({ ok: true, json: async () => ({ strategies: snap.strategies }) });
  const pricesPath = path.join(FIXTURES, 'mini-prices.json');
  const lastCached = JSON.parse(readFileSync(pricesPath, 'utf8')).series['^KS11'].bars.at(-1)[0];
  // 같은 날짜만 있는 신선 시세 → 신규 거래일 없음
  const fetchBenchmark = async () => [['2000-01-01', 1, 1, 1, 1, 1].map((x, i) => (i === 0 ? lastCached : x))];
  const r = await precheck({ snapshotPath: tmp, pricesPath, fetchImpl, fetchBenchmark });
  assert.ok(!r.reasons.some((x) => x.startsWith('snapshot_hash_changed')), JSON.stringify(r.reasons));
  assert.ok(!r.reasons.some((x) => x.startsWith('new_price_date')));
  // 시세가 더 새로우면 changed=true
  const fetchBenchmark2 = async () => [[lastCached.replace(/\d+$/, '28'), 1, 1, 1, 1, 1]];
  const r2 = await precheck({ snapshotPath: tmp, pricesPath, fetchImpl, fetchBenchmark: fetchBenchmark2 });
  assert.equal(r2.changed, true);
  assert.ok(r2.reasons.some((x) => x.startsWith('new_price_date')));
  // 라이브 해시가 다르면 changed=true
  const fetchImpl2 = async () => ({ ok: true, json: async () => ({ strategies: [...snap.strategies, { id: 'new', name: 'n', strategy: { stopLossPct: 5 } }] }) });
  const r3 = await precheck({ snapshotPath: tmp, pricesPath, fetchImpl: fetchImpl2, fetchBenchmark });
  assert.equal(r3.changed, true);
  assert.ok(r3.reasons.some((x) => x.startsWith('snapshot_hash_changed')));
  rmSync(tmp, { force: true });
});
