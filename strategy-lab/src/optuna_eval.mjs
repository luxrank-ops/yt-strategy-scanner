// strategy-lab/src/optuna_eval.mjs — Optuna 탐색용 단일 후보 평가기(1회 백테스트 → JSON 1줄 출력)
// Optuna(optuna_search.py)가 후보 파라미터마다 이 스크립트를 호출한다(네트워크 0회).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSnapshot, LAB_ROOT } from './snapshot.mjs';
import { preparePriceData } from './backtest.mjs';
import { classifyRegimeSeries } from './regime.mjs';
import { buildRegimeMaps, computeSplit, backtestWindow } from './walkforward.mjs';
import { isObjective } from './upgrade.mjs';

export async function evaluateCandidate({ strategyId, params, snapshotPath, pricesPath, startDate, endDate, isRatio = 0.7 }) {
  const snap = await loadSnapshot(snapshotPath || undefined);
  const strategy = snap.strategies.find((s) => s.id === strategyId);
  if (!strategy) throw new Error(`strategy not found: ${strategyId}`);
  const priceJson = JSON.parse(await readFile(pricesPath || path.join(LAB_ROOT, 'data/prices/prices-3y.json'), 'utf8'));
  const priceData = preparePriceData(priceJson);
  const regimeBySymbol = buildRegimeMaps(priceData, {
    KR: classifyRegimeSeries(priceJson.series['^KS11'].bars),
    US: classifyRegimeSeries(priceJson.series['^GSPC'].bars),
  });
  let sd = startDate, ed = endDate;
  if (!sd || !ed) {
    const split = computeSplit(priceData.series['^KS11'].ind, { isRatio, warmupBars: 200 });
    sd = split.isStartDate; ed = split.isEndDate;
  }
  const res = backtestWindow({ strategy, params, priceData, startDate: sd, endDate: ed, regimeBySymbol });
  return { strategyId, metrics: res.metrics, objective: isObjective(res.metrics), trades: res.metrics.trades, window: { startDate: sd, endDate: ed } };
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const params = JSON.parse(get('--params-json', '{}'));
  const out = await evaluateCandidate({
    strategyId: get('--strategy', ''), params,
    snapshotPath: get('--snapshot', undefined), pricesPath: get('--prices', undefined),
    startDate: get('--start', undefined), endDate: get('--end', undefined),
    isRatio: Number(get('--is-ratio', '0.7')),
  });
  process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write(String(e?.stack || e)); process.exit(1); });
}
