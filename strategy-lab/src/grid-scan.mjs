// strategy-lab/src/grid-scan.mjs — IS 전용 구조별 격자 탐색(최종 홀드아웃 미계산)
// 목적: "고승률·저분산(작은 손절·짧은 보유)" 영역에서 MC p→0 이 나오는지 체계적으로 확인.
// 안전장치: evaluateCandidate({skipHoldout:true}) → 홀드아웃 OOS 계산 없음. 테스트한 모든 config의 p를
//           evaluated-history.json('grid-<n>')에 누적해 BH-FDR 다중검정에 포함한다. 자동 채택 없음.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateCandidate, prepareMarketData } from './loop-eval.mjs';
import { normalizeParams, candidateSignature } from './signals-v2.mjs';
import { benjaminiHochberg } from './grading.mjs';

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

function cartesian(dims) {
  const keys = Object.keys(dims);
  let acc = [{}];
  for (const k of keys) {
    const next = [];
    for (const base of acc) for (const v of dims[k]) next.push({ ...base, [k]: v });
    acc = next;
  }
  return acc;
}

function baseParams(over = {}) {
  return normalizeParams({
    trendFilter: 'SMA200', rsiMin: 40, rsiMax: 65, volumeRatio: 0,
    stopLossPct: 4, sellTargetPct: 6, takeProfitPct: 10,
    filters: { maxHoldDays: 10, splitBreakeven: true, trailPct: 0, closeStop: false, atrDynamic: false },
    ...over,
  }).params;
}

function buildGrids() {
  const out = [];
  const push = (family, market, dims) => {
    for (const d of cartesian(dims)) out.push({ family, market, d });
  };
  // 1) BB_REVERSION — 과매도 밴드 터치 후 회복(고승률 후보)
  push('BB_REVERSION', 'ALL', {
    trendFilter: ['SMA200', 'NONE'], rsiMin: [20, 25, 30, 35], rsiMax: [55, 65], bbTouchPct: [0, 1],
    stopLossPct: [3, 4, 5], rr1: [1.3, 1.5], maxHoldDays: [8, 12, 20],
  });
  // 2) RSI_REVERSAL — RSI 중심선 회복
  push('RSI_REVERSAL', 'ALL', {
    trendFilter: ['SMA200', 'NONE'], rsiMin: [30, 35, 40], rsiMax: [65, 75],
    stopLossPct: [3, 4, 5], rr1: [1.3, 1.5], maxHoldDays: [8, 12, 20],
  });
  // 3) MACD_CROSS — MACD 전환
  push('MACD_CROSS', 'ALL', {
    macdMode: ['CROSS_ZERO', 'TURN_UP', 'ABOVE_ZERO'], trendFilter: ['SMA200', 'EMA50'], rsiMin: [40, 45], rsiMax: [70, 75],
    stopLossPct: [3, 4, 5], rr1: [1.3, 1.5, 1.7], maxHoldDays: [10, 20],
  });
  // 4) TREND_PULLBACK — 상승추세 눌림
  push('TREND_PULLBACK', 'ALL', {
    trendFilter: ['SMA50_200', 'SMA200'], refMa: ['SMA20', 'EMA20'], rsiMin: [40, 45], rsiMax: [65, 70], buyBandPct: [1.5, 2.5],
    stopLossPct: [3, 4], rr1: [1.3, 1.5], maxHoldDays: [10, 15],
  });
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const scanLoop = Number(args['scan-loop'] || 4);
  const outDir = args.outDir || path.join(LAB_ROOT, 'out');
  const outPath = args.out || path.join(outDir, 'checkpoints', `grid_${scanLoop}.json`);
  const pricesPath = args.prices || path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json');
  const wfBlocks = Number(args['wf-blocks'] || 3);
  const mcRuns = Number(args['mc-runs'] || 1000);
  const limit = Number(args.limit || 0);

  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const { priceData, benchKR, regimeBySymbol, split } = prepareMarketData(priceJson);
  const grid = buildGrids();
  const configs = limit ? grid.slice(0, limit) : grid;

  const rand = Math.random; void rand;
  const evaluated = [];
  const seen = new Set();
  for (const g of configs) {
    const d = { ...g.d };
    const rr1 = d.rr1 ?? 1.5; delete d.rr1;
    const maxHold = d.maxHoldDays ?? 10; delete d.maxHoldDays;
    const p = baseParams({ signalType: g.family, ...d, filters: { maxHoldDays: maxHold, splitBreakeven: true, trailPct: 0, closeStop: false, atrDynamic: false } });
    p.sellTargetPct = +(p.stopLossPct * rr1).toFixed(1);
    p.takeProfitPct = +(p.sellTargetPct * 1.8).toFixed(1);
    const market = g.market || 'ALL';
    const { params: np } = normalizeParams(p);
    const cand = { id: `G${scanLoop}-${evaluated.length + 1}`, name: `${g.family} 격자 ${evaluated.length + 1}`, market, params: np, family: np.signalType };
    const sig = candidateSignature(cand);
    if (seen.has(sig)) continue;
    seen.add(sig);
    let res;
    try { res = evaluateCandidate({ candidate: cand, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns, skipHoldout: true }); } catch { continue; }
    const wf = res.walkForward.afterPooled;
    evaluated.push({
      id: cand.id, family: np.signalType, market, params: np,
      isTrades: res.is.metrics.trades, isExpR: res.is.metrics.expectancyR,
      wfTrades: wf.trades, wfWinRatePct: wf.winRatePct, wfProfitFactor: wf.profitFactor, wfExpectancyR: wf.expectancyR, wfExpectancyPct: wf.expectancyPct, wfMddPct: wf.mddPct,
      folds: `${res.walkForward.summary.positiveFolds}/${res.walkForward.summary.folds}`,
      stressPf: res.walkForward.afterStress.profitFactor, mcP: res.monteCarlo.pValue, mcPass: res.monteCarlo.pass, tradeSignature: res.tradeSignature,
    });
  }

  // BH-FDR(누적) — history 누적
  const historyPath = path.join(outDir, 'checkpoints', 'evaluated-history.json');
  let history = [];
  try { history = JSON.parse(await readFile(historyPath, 'utf8')); } catch { history = []; }
  const keep = history.filter((h) => String(h.loop) !== `grid${scanLoop}`);
  const entries = evaluated.map((e) => ({ id: e.id, loop: `grid${scanLoop}`, pValue: e.mcP, status: 'SCAN', score: null }));
  const all = [...keep, ...entries];
  const q = benjaminiHochberg(all.map((h) => (Number.isFinite(Number(h.pValue)) ? Math.max(0, Math.min(1, Number(h.pValue))) : 1)));
  all.forEach((h, i) => { h.cumFdrQ = q[i]; });
  evaluated.forEach((e, i) => { e.cumFdrQ = q[keep.length + i]; });

  const sorted = evaluated.slice().sort((a, b) => a.mcP - b.mcP || (b.wfExpectancyR || 0) - (a.wfExpectancyR || 0));
  const out = {
    scanLoop, generatedAt: new Date().toISOString(), nRequested: grid.length, nEvaluated: evaluated.length,
    method: 'IS 내부 워크포워드 격자 탐색(최종 홀드아웃 미계산). 모든 config의 MC p를 누적 BH-FDR에 포함.',
    historyCount: all.length,
    top: sorted.slice(0, 30),
    all: sorted.map(({ params, ...rest }) => rest),
  };
  await writeFile(outPath, JSON.stringify(out));
  await writeFile(historyPath, JSON.stringify(all, null, 1));
  console.log(JSON.stringify({ outPath, nEvaluated: evaluated.length, historyCount: all.length, top10: sorted.slice(0, 10).map((t) => ({ id: t.id, fam: t.family, n: t.wfTrades, wr: t.wfWinRatePct, pf: t.wfProfitFactor, expR: t.wfExpectancyR, expPct: t.wfExpectancyPct, p: t.mcP, q: t.cumFdrQ, folds: t.folds, stressPf: t.stressPf })) }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
