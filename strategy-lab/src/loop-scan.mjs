// strategy-lab/src/loop-scan.mjs — IS 전용 변이 탐색(최종 홀드아웃은 절대 보지 않음)
// 목적: 지금까지 Arena 루프에서 나온 상위 후보 주변의 "IS 내부 워크포워드" 성과를 빠르게 훑어,
//       다음 루프의 Arena 모델이 검토할 유망 영역(파라미터 지형)을 찾는다.
// 안전장치:
//  - evaluateCandidate({skipHoldout:true}) → 최종 홀드아웃 OOS는 계산조차 하지 않는다(선택 누수 0).
//  - 테스트한 모든 변이의 MC p-value를 evaluated-history.json에 'SCAN'으로 누적 → BH-FDR 다중검정에 포함.
//  - 어떤 변이도 자동 채택하지 않는다. 상위 변이는 다음 루프 후보 파일로 넣어 정식 게이트(홀드아웃 포함)로 재평가한다.
//
// 사용: node src/loop-scan.mjs --scan-loop 4 --n 240 --seed 20261227 --seed-checkpoints out/checkpoints/loop_1.json,out/checkpoints/loop_2.json,out/checkpoints/loop_3.json --out out/checkpoints/scan_4.json
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateCandidate, prepareMarketData } from './loop-eval.mjs';
import { normalizeParams, candidateSignature } from './signals-v2.mjs';
import { mulberry32 } from './montecarlo.mjs';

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
    else { out[k] = next; i++; }
  }
  return out;
}

const pick = (rand, arr) => arr[Math.floor(rand() * arr.length)];

function mutateParams(base, rand) {
  const p = JSON.parse(JSON.stringify(base));
  const nMut = 1 + Math.floor(rand() * 4); // 1~4개 필드 변이
  for (let m = 0; m < nMut; m++) {
    const field = pick(rand, [
      'stopLossPct', 'rr1', 'rr2', 'maxHoldDays', 'trailPct', 'splitBreakeven', 'trendFilter',
      'rsi', 'volumeRatio', 'buyBandPct', 'refMa', 'breakoutDays', 'momentumDays', 'momentumMinPct',
      'nearHighPct', 'squeezePctile', 'bbTouchPct', 'macdMode', 'stochMax', 'adxMin', 'bullCandle', 'requireEma20Above', 'market', 'breakoutPct',
    ]);
    switch (field) {
      case 'stopLossPct': p.stopLossPct = pick(rand, [2.5, 3, 3.5, 4, 5, 6, 7, 8]); break;
      case 'rr1': p.sellTargetPct = +(p.stopLossPct * pick(rand, [1.3, 1.5, 1.7, 2.0])).toFixed(1); break;
      case 'rr2': p.takeProfitPct = +(p.sellTargetPct * pick(rand, [1.3, 1.5, 1.8, 2.2])).toFixed(1); break;
      case 'maxHoldDays': p.filters = { ...(p.filters || {}), maxHoldDays: pick(rand, [8, 10, 15, 20, 30, 40, 60]) }; break;
      case 'trailPct': p.filters = { ...(p.filters || {}), trailPct: pick(rand, [0, 0, 5, 8, 10, 12, 15]) }; break;
      case 'splitBreakeven': p.filters = { ...(p.filters || {}), splitBreakeven: rand() < 0.6 }; break;
      case 'trendFilter': p.trendFilter = pick(rand, ['NONE', 'SMA200', 'SMA50_200', 'EMA50', 'SMA20_50']); break;
      case 'rsi': { const lo = pick(rand, [30, 35, 40, 45, 50]); p.rsiMin = lo; p.rsiMax = pick(rand, [65, 70, 75, 80, 85].filter((x) => x - lo >= 15)); break; }
      case 'volumeRatio': p.volumeRatio = pick(rand, [0, 0.8, 1.0, 1.2, 1.5, 2.0]); break;
      case 'buyBandPct': p.buyBandPct = pick(rand, [1, 1.5, 2, 2.5, 3, 4]); break;
      case 'refMa': p.refMa = pick(rand, ['SMA20', 'EMA20', 'SMA50']); break;
      case 'breakoutDays': p.breakoutDays = pick(rand, [10, 20, 40, 55, 80, 120]); break;
      case 'breakoutPct': p.breakoutPct = pick(rand, [0, 0, 0.5, 1]); break;
      case 'momentumDays': p.momentumDays = pick(rand, [20, 40, 60, 90, 120]); break;
      case 'momentumMinPct': p.momentumMinPct = pick(rand, [0, 2, 4, 6, 8, 10]); break;
      case 'nearHighPct': p.nearHighPct = pick(rand, [3, 5, 8, 10, 15]); break;
      case 'squeezePctile': p.squeezePctile = pick(rand, [10, 15, 20, 30, 40]); break;
      case 'bbTouchPct': p.bbTouchPct = pick(rand, [0, 0.5, 1, 1.5, 2]); break;
      case 'macdMode': p.macdMode = pick(rand, ['CROSS_ZERO', 'TURN_UP', 'ABOVE_ZERO']); break;
      case 'stochMax': p.stochMax = pick(rand, [0, 0, 20, 30, 40]); break;
      case 'adxMin': p.adxMin = pick(rand, [0, 0, 0, 15, 20, 25]); break;
      case 'bullCandle': p.bullCandle = rand() < 0.25; break;
      case 'requireEma20Above': p.requireEma20Above = rand() < 0.25; break;
      case 'market': p.market = pick(rand, ['ALL', 'ALL', 'US', 'KR']); break;
      default: break;
    }
  }
  return p;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const scanLoop = Number(args['scan-loop'] || 4);
  const N = Number(args.n || 240);
  const seed = Number(args.seed || 20261227);
  const outDir = args.outDir || path.join(LAB_ROOT, 'out');
  const outPath = args.out || path.join(outDir, 'checkpoints', `scan_${scanLoop}.json`);
  const seedCkPaths = String(args['seed-checkpoints'] || 'out/checkpoints/loop_1.json,out/checkpoints/loop_2.json,out/checkpoints/loop_3.json').split(',').map((s) => path.resolve(LAB_ROOT, s));
  const pricesPath = args.prices || path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json');
  const wfBlocks = Number(args['wf-blocks'] || 3);
  const mcRuns = Number(args['mc-runs'] || 1000);

  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const { priceData, benchKR, regimeBySymbol, split } = prepareMarketData(priceJson);

  // seed: 이전 체크포인트 상위 후보(중복 거래열 제외) 최대 14개
  const seeds = [];
  const seenSig = new Set();
  for (const ckPath of seedCkPaths) {
    let ck;
    try { ck = JSON.parse(await readFile(ckPath, 'utf8')); } catch { continue; }
    const ranked = ck.results.filter((r) => (r.walkForward?.afterPooled?.trades || 0) >= 8).sort((a, b) => (b.score || 0) - (a.score || 0));
    for (const r of ranked) {
      if (seenSig.has(r.tradeSignature)) continue;
      seenSig.add(r.tradeSignature);
      seeds.push({ id: r.strategyId, name: r.name, market: r.market, params: r.params });
      if (seeds.length >= 14) break;
    }
  }
  if (!seeds.length) throw new Error('seed 후보 없음');

  const rand = mulberry32(seed);
  const evaluated = [];
  const seen = new Set();
  let attempts = 0;
  while (evaluated.length < N && attempts < N * 3) {
    attempts++;
    const base = seeds[Math.floor(rand() * seeds.length)];
    const mutated = mutateParams(base.params, rand);
    const market = mutated.market || base.market || 'ALL';
    delete mutated.market;
    const { params } = normalizeParams(mutated);
    const cand = { id: `S${scanLoop}-${evaluated.length + 1}`, name: `${base.id} 변이 ${evaluated.length + 1}`, market, params, family: params.signalType, thesis: `mutation of ${base.id}` };
    const sig = candidateSignature(cand);
    if (seen.has(sig)) continue;
    seen.add(sig);
    let res;
    try { res = evaluateCandidate({ candidate: cand, priceData, benchKR, regimeBySymbol, split, wfBlocks, mcRuns, skipHoldout: true }); } catch { continue; }
    const wf = res.walkForward.afterPooled;
    if ((wf.trades || 0) < 8) continue;
    evaluated.push({
      id: cand.id, seedId: base.id, name: cand.name, family: cand.family, market, params,
      isTrades: res.is.metrics.trades, isExpR: res.is.metrics.expectancyR,
      wfTrades: wf.trades, wfWinRatePct: wf.winRatePct, wfProfitFactor: wf.profitFactor, wfExpectancyR: wf.expectancyR, wfExpectancyPct: wf.expectancyPct, wfMddPct: wf.mddPct,
      wfMaxSymbolSharePct: wf.maxSymbolSharePct, wfProfitConcentrationPct: wf.profitConcentrationPct,
      folds: `${res.walkForward.summary.positiveFolds}/${res.walkForward.summary.folds}`,
      stressPf: res.walkForward.afterStress.profitFactor,
      mcP: res.monteCarlo.pValue, mcPass: res.monteCarlo.pass, tradeSignature: res.tradeSignature,
    });
  }

  // BH-FDR(누적) — evaluated-history.json 에 SCAN 기록을 누적하고 전체 q 계산
  const historyPath = path.join(outDir, 'checkpoints', 'evaluated-history.json');
  let history = [];
  try { history = JSON.parse(await readFile(historyPath, 'utf8')); } catch { history = []; }
  const keep = history.filter((h) => String(h.loop) !== `scan${scanLoop}`);
  const scanEntries = evaluated.map((e) => ({ id: e.id, loop: `scan${scanLoop}`, pValue: e.mcP, status: 'SCAN', score: null }));
  // 누적 BH-FDR
  const { benjaminiHochberg } = await import('./grading.mjs');
  const all = [...keep, ...scanEntries];
  const q = benjaminiHochberg(all.map((h) => (Number.isFinite(Number(h.pValue)) ? Math.max(0, Math.min(1, Number(h.pValue))) : 1)));
  all.forEach((h, i) => { h.cumFdrQ = q[i]; });
  evaluated.forEach((e, i) => { e.cumFdrQ = q[keep.length + i]; });

  const sorted = evaluated.slice().sort((a, b) => a.mcP - b.mcP || (b.wfExpectancyR || 0) - (a.wfExpectancyR || 0));
  const top = sorted.slice(0, 20);
  const out = {
    scanLoop, generatedAt: new Date().toISOString(), seed, nRequested: N, nEvaluated: evaluated.length,
    method: 'IS 내부 워크포워드 전용 변이 탐색(최종 홀드아웃 미계산) — 상위 변이는 정식 루프 후보로 재평가(홀드아웃 포함)',
    note: '테스트한 모든 변이의 MC p를 evaluated-history.json에 SCAN으로 누적해 BH-FDR 다중검정에 포함했다.',
    historyCount: all.length,
    top,
  };
  await writeFile(outPath, JSON.stringify(out, null, 1));
  await writeFile(historyPath, JSON.stringify(all, null, 1));
  console.log(JSON.stringify({ outPath, nEvaluated: evaluated.length, historyCount: all.length, top5: top.slice(0, 5).map((t) => ({ id: t.id, seed: t.seedId, family: t.family, market: t.market, wfTrades: t.wfTrades, wr: t.wfWinRatePct, pf: t.wfProfitFactor, expR: t.wfExpectancyR, mcP: t.mcP, cumQ: t.cumFdrQ, folds: t.folds, stressPf: t.stressPf })) }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
