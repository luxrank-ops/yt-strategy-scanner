// strategy-lab/src/mtm-eval.mjs — END_OF_WINDOW 보강 감사 (FR-01·FR-04·FR-02)
// - 목적: WF 3폴드 경계 강제청산(END_OF_WINDOW, EOW)에 대한 정직한 보수적 진단.
//   1) EOW 연장 감사: 폴드 경계에서 강제청산된 거래를 청산신호가 나올 때까지 그대로 이어 가 본다(그 결과가 어땠는가).
//   2) 연속 시뮬레이션: WF 평가창 전체를 폴드 리셋 없이 한 번에 시뮬레이션 → 거래 지표(기존 computeMetrics 와 같은 20% 가중).
//   3) 일별 시가평가(MTM) 포트폴리오: 보유 중 포지션을 매일 종가로 평가손익 반영(포지션 이월, 폴드 경계 강제청산 없음).
//      동시보유 시 가중: cap20 = min(20%, 1/n), eqfull = 1/n (둘 다 보고, cap20 을 보수적 기준으로).
//      비용: 청산일에 왕복비용(KR 0.41% / US 0.23%) 1회 차감. 국면 정책(폴드별 train 적합성)은 진입일 폴드 기준으로 동일 적용.
// - 규칙·게이트·파라미터는 전혀 바꾸지 않는다(감사 전용, ADOPT 판정과 무관).
// 사용: node src/mtm-eval.mjs
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareMarketData, parseArgs } from './loop-eval.mjs';
import { attachCanonFeatures } from './signals-canon.mjs';
import { attachFreshFeatures, evalFreshExit } from './signals-fresh.mjs';
import { loadFreshCandidates } from './fresh-eval.mjs';
import { backtestWindow } from './walkforward.mjs';
import { regimeFitness, applyRegimePolicy, effectiveExposure } from './regime.mjs';
import { computeMetrics } from './backtest.mjs';
import { roundTripCostPct } from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const RUN_ID = 'arena-fresh-2026-12-29';

/** evaluateCandidate 와 동일한 폴드 정의 */
export function buildFoldDefs(benchKR, split, wfBlocks = 3, warmupBars = 200) {
  const evalDates = benchKR.ind.dates.slice(Math.min(warmupBars, Math.max(0, benchKR.ind.n - 60))).filter((d) => d <= split.isEndDate);
  const per = Math.floor(evalDates.length / (wfBlocks + 1));
  const defs = [];
  for (let k = 1; k <= wfBlocks; k++) {
    const testStartDate = evalDates[k * per];
    const testEndDate = k === wfBlocks ? evalDates[evalDates.length - 1] : evalDates[(k + 1) * per - 1];
    const trainStartDate = evalDates[0];
    const trainEndDate = evalDates[k * per - 1];
    if (!testStartDate || !testEndDate || testEndDate < testStartDate) continue;
    defs.push({ fold: k, trainStartDate, trainEndDate, testStartDate, testEndDate });
  }
  return { evalDates, per, defs };
}

/** 폴드 경계에서 END_OF_WINDOW 로 잘린 거래를 청산신호(또는 데이터 끝)까지 그대로 이어 간다 */
export function continueEowTrade({ trade, priceData, params }) {
  const s = priceData.series[trade.symbol];
  const ind = s.ind;
  const costPct = roundTripCostPct(s.market, 1);
  const state = { signalIdx: trade.signalIdx, entryIdx: trade.entryIdx, entryPrice: trade.entryPrice };
  let exitIdx = null, exitPrice = null, exitReason = null;
  for (let j = trade.exitIdx + 1; j < ind.n; j++) {
    const ex = evalFreshExit(ind, j, state, params);
    if (!ex) continue;
    if (ex.when === 'close') { exitIdx = j; exitPrice = ind.close[j]; exitReason = ex.reason; break; }
    if (j + 1 < ind.n) { exitIdx = j + 1; exitPrice = ind.open[j + 1]; exitReason = ex.reason; break; }
  }
  let naturalAtDataEnd = false;
  if (exitIdx === null) { exitIdx = ind.n - 1; exitPrice = ind.close[ind.n - 1]; exitReason = 'DATA_END'; naturalAtDataEnd = true; }
  const grossRetPct = ((exitPrice / trade.entryPrice) - 1) * 100;
  const netRetPct = grossRetPct - costPct;
  return {
    ...trade,
    exitIdx, exitPrice: +exitPrice.toFixed(4), exitDate: ind.dates[exitIdx], exitReason,
    grossRetPct: +grossRetPct.toFixed(3), retPct: +netRetPct.toFixed(3),
    retR: +(trade.stopPct > 0 ? netRetPct / trade.stopPct : 0).toFixed(3),
    holdDays: exitIdx - trade.entryIdx,
    extraHoldDays: exitIdx - trade.exitIdx,
    naturalAtDataEnd,
  };
}

/** 일별 시가평가(MTM) 포트폴리오 — 보유 중 포지션을 매일 종가로 평가. 거래의 entryIdx/exitIdx/entryPrice/exitPrice 사용.
 *  dates: 전체 거래일 축(벤치마크 달력). 주면 그 축 전체를 날짜 축으로 쓴다(무보유일 포함 → daysInMarketPct 정확). */
export function dailyMtm({ trades, priceData, startDate, endDate, cap = 0.20, dates: axisDates = null }) {
  const days = new Map();
  for (const t of trades) {
    const s = priceData.series[t.symbol];
    if (!s) continue;
    const ind = s.ind;
    const cost = roundTripCostPct(s.market, 1) / 100;
    const scale = Number.isFinite(t.regimeScaled) ? t.regimeScaled : 1;
    for (let j = t.entryIdx; j <= t.exitIdx; j++) {
      const d = ind.dates[j];
      if (d < startDate || d > endDate) continue;
      let r;
      if (j === t.entryIdx && j === t.exitIdx) r = t.exitPrice / t.entryPrice - 1;
      else if (j === t.entryIdx) r = ind.close[j] / t.entryPrice - 1;
      else if (j === t.exitIdx) r = t.exitPrice / ind.close[j - 1] - 1;
      else r = ind.close[j] / ind.close[j - 1] - 1;
      if (j === t.exitIdx) r = (1 + r) * (1 - cost) - 1; // 청산일 왕복비용 1회
      if (!days.has(d)) days.set(d, []);
      days.get(d).push({ scale, r });
    }
  }
  const dateSet = new Set(axisDates && axisDates.length ? axisDates : []);
  for (const d of days.keys()) dateSet.add(d);
  const dates = [...dateSet].filter((d) => d >= startDate && d <= endDate).sort();
  let equity = 1, peak = 1, mdd = 0;
  const dailyRets = [];
  let exposureSum = 0, daysInMarket = 0, maxConcurrent = 0, maxExposure = 0;
  const curve = [];
  for (const d of dates) {
    const arr = days.get(d) || [];
    const n = arr.length;
    if (n > maxConcurrent) maxConcurrent = n;
    const w0 = n > 0 ? Math.min(cap, 1 / n) : 0;
    let expo = 0, ret = 0;
    for (const p of arr) { const wi = w0 * p.scale; expo += wi; ret += wi * p.r; }
    if (expo > maxExposure) maxExposure = expo;
    exposureSum += expo;
    if (expo > 0) daysInMarket++;
    equity *= 1 + ret;
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity / peak - 1);
    dailyRets.push(ret);
    curve.push({ date: d, equity: +equity.toFixed(4), exposurePct: +(expo * 100).toFixed(1) });
  }
  const nd = dailyRets.length;
  const mean = nd ? dailyRets.reduce((a, b) => a + b, 0) / nd : 0;
  const sd = nd > 1 ? Math.sqrt(dailyRets.reduce((a, b) => a + (b - mean) ** 2, 0) / (nd - 1)) : 0;
  const annVolPct = sd * Math.sqrt(252) * 100;
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(252) : 0;
  const years = (new Date(endDate) - new Date(startDate)) / (365.25 * 86400000);
  const totalReturnPct = (equity - 1) * 100;
  const cagrPct = years > 0 ? ((equity ** (1 / years)) - 1) * 100 : 0;
  let negSum = 0, negN = 0;
  for (const r of dailyRets) if (r < 0) { negSum += r * r; negN++; }
  const dsd = negN ? Math.sqrt(negSum / negN) : 0;
  const sortino = dsd > 0 ? (mean / dsd) * Math.sqrt(252) : 0;
  return {
    capWeightPct: +(cap * 100).toFixed(0),
    days: nd,
    totalReturnPct: +totalReturnPct.toFixed(2),
    cagrPct: +cagrPct.toFixed(2),
    annVolPct: +annVolPct.toFixed(2),
    sharpe: +sharpe.toFixed(2),
    sortino: +sortino.toFixed(2),
    mddPct: +(mdd * 100).toFixed(2),
    calmar: mdd < 0 ? +(cagrPct / Math.abs(mdd * 100)).toFixed(2) : null,
    bestDayPct: nd ? +(Math.max(...dailyRets) * 100).toFixed(2) : 0,
    worstDayPct: nd ? +(Math.min(...dailyRets) * 100).toFixed(2) : 0,
    avgExposurePct: nd ? +((exposureSum / nd) * 100).toFixed(1) : 0,
    maxExposurePct: +(maxExposure * 100).toFixed(1),
    maxConcurrent: maxConcurrent,
    daysInMarketPct: nd ? +((daysInMarket / nd) * 100).toFixed(1) : 0,
    finalEquity: +equity.toFixed(4),
  };
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const r2 = (x) => +Number(x).toFixed(2);
const r3 = (x) => +Number(x).toFixed(3);

export function auditCandidate({ candidate, priceData, benchKR, regimeBySymbol, split, foldDefs, wfBlocks = 3, warmupBars = 200 }) {
  const strategy = { id: candidate.id, name: candidate.name, market: candidate.market || 'ALL' };
  const params = candidate.params;
  const wfStartDate = foldDefs[0].testStartDate;
  const wfEndDate = split.isEndDate;
  const wfAxis = benchKR.ind.dates.filter((d) => d >= wfStartDate && d <= wfEndDate);
  const hoAxis = benchKR.ind.dates.filter((d) => d >= split.oosStartDate && d <= split.oosEndDate);

  // ── A) 폴드 기반 WF 재구성(기존 표와 동일해야 함) + 폴드별 train 적합성
  const foldPolicyTrades = [];
  const foldRawTrades = [];
  const foldFitness = [];
  let wfExcluded = 0, wfScaled = 0;
  for (const f of foldDefs) {
    const trainRes = backtestWindow({ strategy, params, priceData, startDate: f.trainStartDate, endDate: f.trainEndDate, regimeBySymbol });
    const fit = regimeFitness(trainRes.trades);
    const testRes = backtestWindow({ strategy, params, priceData, startDate: f.testStartDate, endDate: f.testEndDate, regimeBySymbol });
    const applied = applyRegimePolicy(testRes.trades, fit);
    wfExcluded += applied.excluded; wfScaled += applied.scaled;
    foldFitness.push({ fold: f.fold, testStartDate: f.testStartDate, testEndDate: f.testEndDate, fitness: fit, excluded: applied.excluded, scaled: applied.scaled });
    for (const t of testRes.trades) foldRawTrades.push({ ...t, fold: f.fold });
    for (const t of applied.trades) foldPolicyTrades.push({ ...t, fold: f.fold });
  }
  const wfRecon = computeMetrics(foldPolicyTrades, { startDate: wfStartDate, endDate: wfEndDate });
  const wfRawRecon = computeMetrics(foldRawTrades, { startDate: wfStartDate, endDate: wfEndDate });

  // ── B) EOW 연장 감사: 폴드 정책 거래 중 END_OF_WINDOW 거래만 이어서 본다
  const eowRows = [];
  for (const t of foldPolicyTrades) {
    if (t.exitReason !== 'END_OF_WINDOW') continue;
    const raw = foldRawTrades.find((r) => r.symbol === t.symbol && r.entryDate === t.entryDate);
    if (!raw) continue;
    const cont = continueEowTrade({ trade: raw, priceData, params });
    const k = Number.isFinite(t.regimeScaled) ? t.regimeScaled : 1;
    eowRows.push({
      symbol: t.symbol, entryDate: t.entryDate, fold: t.fold, regime: t.regime || null, scale: k,
      forcedExitDate: t.exitDate, forcedRetPct: r3(t.retPct), forcedRetR: r3(t.retR),
      naturalExitDate: cont.exitDate, naturalExitReason: cont.exitReason, naturalExtraHoldDays: cont.extraHoldDays,
      naturalRetPct: r3(cont.retPct * k), naturalRetR: r3(cont.retR * k),
      naturalWin: cont.retPct > 0,
    });
  }
  const eowAudit = {
    nEowPolicyTrades: eowRows.length,
    shareOfPolicyTradesPct: foldPolicyTrades.length ? r2((eowRows.length / foldPolicyTrades.length) * 100) : 0,
    forced: { winRatePct: eowRows.length ? r2((eowRows.filter((r) => r.forcedRetPct > 0).length / eowRows.length) * 100) : 0, meanRetPct: eowRows.length ? r3(mean(eowRows.map((r) => r.forcedRetPct))) : 0, meanRetR: eowRows.length ? r3(mean(eowRows.map((r) => r.forcedRetR))) : 0 },
    natural: {
      winRatePct: eowRows.length ? r2((eowRows.filter((r) => r.naturalRetPct > 0).length / eowRows.length) * 100) : 0,
      meanRetPct: eowRows.length ? r3(mean(eowRows.map((r) => r.naturalRetPct))) : 0,
      meanRetR: eowRows.length ? r3(mean(eowRows.map((r) => r.naturalRetR))) : 0,
      meanExtraHoldDays: eowRows.length ? r2(mean(eowRows.map((r) => r.naturalExtraHoldDays))) : 0,
      exitReasons: eowRows.reduce((m, r) => { m[r.naturalExitReason] = (m[r.naturalExitReason] || 0) + 1; return m; }, {}),
    },
    deltaNaturalMinusForcedMeanRetPct: eowRows.length ? r3(mean(eowRows.map((r) => r.naturalRetPct)) - mean(eowRows.map((r) => r.forcedRetPct))) : 0,
    // 참고: EOW 거래를 자연 청산으로 바꿔 끼운 감사용 거래열(폴드 경계 넘는 포지션 중복 가능 — 감사 전용)
    extendedAudit: (() => {
      const list = [];
      for (const t of foldPolicyTrades) {
        if (t.exitReason !== 'END_OF_WINDOW') { list.push(t); continue; }
        const raw = foldRawTrades.find((r) => r.symbol === t.symbol && r.entryDate === t.entryDate);
        if (!raw) { list.push(t); continue; }
        const cont = continueEowTrade({ trade: raw, priceData, params });
        const k = Number.isFinite(t.regimeScaled) ? t.regimeScaled : 1;
        list.push({ ...t, exitReason: cont.exitReason, retPct: r3(cont.retPct * k), retR: r3(cont.retR * k), holdDays: cont.holdDays });
      }
      return computeMetrics(list, { startDate: wfStartDate, endDate: wfEndDate });
    })(),
    rows: eowRows,
  };

  // ── C) 연속 시뮬레이션(WF 평가창 전체, 폴드 리셋 없음)
  const contRawRes = backtestWindow({ strategy, params, priceData, startDate: wfStartDate, endDate: wfEndDate, regimeBySymbol });
  const contRawTrades = contRawRes.trades;
  const contPolicyTrades = [];
  let contExcluded = 0, contScaled = 0;
  const foldFitByDate = (d) => foldFitness.find((f) => d >= f.testStartDate && d <= f.testEndDate) || null;
  for (const t of contRawTrades) {
    const ff = foldFitByDate(t.entryDate);
    if (!ff) continue;
    const reg = t.regime || 'SIDEWAYS';
    const ex = effectiveExposure(reg, ff.fitness[reg]);
    if (ex <= 0) { contExcluded++; continue; }
    if (ex < 100) { const k = ex / 100; contScaled++; contPolicyTrades.push({ ...t, retPct: r3(t.retPct * k), retR: r3(t.retR * k), regimeScaled: k }); }
    else contPolicyTrades.push(t);
  }
  const contRawMetrics = computeMetrics(contRawTrades, { startDate: wfStartDate, endDate: wfEndDate });
  const contPolicyMetrics = computeMetrics(contPolicyTrades, { startDate: wfStartDate, endDate: wfEndDate });

  // ── D) 일별 시가평가(MTM)
  const mtmPolicyCap20 = dailyMtm({ trades: contPolicyTrades, priceData, startDate: wfStartDate, endDate: wfEndDate, cap: 0.20, dates: wfAxis });
  const mtmPolicyEqFull = dailyMtm({ trades: contPolicyTrades, priceData, startDate: wfStartDate, endDate: wfEndDate, cap: 1.0, dates: wfAxis });
  const mtmRawCap20 = dailyMtm({ trades: contRawTrades, priceData, startDate: wfStartDate, endDate: wfEndDate, cap: 0.20, dates: wfAxis });
  const mtmRawEqFull = dailyMtm({ trades: contRawTrades, priceData, startDate: wfStartDate, endDate: wfEndDate, cap: 1.0, dates: wfAxis });

  // ── E) 홀드아웃(이미 연속 구간): 같은 MTM 지표
  const isRes = backtestWindow({ strategy, params, priceData, startDate: split.isStartDate, endDate: split.isEndDate, regimeBySymbol });
  const holdoutFitness = regimeFitness(isRes.trades);
  const oosRes = backtestWindow({ strategy, params, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, regimeBySymbol });
  const holdoutApplied = applyRegimePolicy(oosRes.trades, holdoutFitness);
  const holdoutPolicyMetrics = computeMetrics(holdoutApplied.trades, { startDate: split.oosStartDate, endDate: split.oosEndDate });
  const holdoutRawMetrics = computeMetrics(oosRes.trades, { startDate: split.oosStartDate, endDate: split.oosEndDate });
  const mtmHoldoutPolicyCap20 = dailyMtm({ trades: holdoutApplied.trades, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, cap: 0.20, dates: hoAxis });
  const mtmHoldoutPolicyEqFull = dailyMtm({ trades: holdoutApplied.trades, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, cap: 1.0, dates: hoAxis });
  const mtmHoldoutRawEqFull = dailyMtm({ trades: oosRes.trades, priceData, startDate: split.oosStartDate, endDate: split.oosEndDate, cap: 1.0, dates: hoAxis });

  const pickM = (m) => ({ trades: m.trades, winRatePct: m.winRatePct, profitFactor: m.profitFactor, expectancyPct: m.expectancyPct, expectancyR: m.expectancyR, totalReturnPct: m.totalReturnPct, mddPct: m.mddPct, sharpe: m.sharpe, avgHoldDays: m.avgHoldDays, exitReasons: m.exitReasons });

  return {
    id: candidate.id, name: candidate.name,
    wfReconstruction: { ...pickM(wfRecon), excludedByRegime: wfExcluded, scaledByRegime: wfScaled, rawNoPolicy: pickM(wfRawRecon) },
    eowAudit,
    continuous: {
      window: { startDate: wfStartDate, endDate: wfEndDate },
      raw: pickM(contRawMetrics),
      policy: { ...pickM(contPolicyMetrics), excludedByRegime: contExcluded, scaledByRegime: contScaled },
    },
    mtm: {
      policyCap20: mtmPolicyCap20, policyEqFull: mtmPolicyEqFull,
      rawCap20: mtmRawCap20, rawEqFull: mtmRawEqFull,
    },
    holdout: {
      window: { startDate: split.oosStartDate, endDate: split.oosEndDate },
      raw: pickM(holdoutRawMetrics), policy: pickM(holdoutPolicyMetrics),
      mtmPolicyCap20: mtmHoldoutPolicyCap20, mtmPolicyEqFull: mtmHoldoutPolicyEqFull, mtmRawEqFull: mtmHoldoutRawEqFull,
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const candidatesPath = args.candidates || path.join(LAB_ROOT, 'candidates', 'arena-fresh-2026-12-29.json');
  const pricesPath = args.prices || path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json');
  const outPath = args.out || path.join(LAB_ROOT, 'out', 'mtm-audit.json');
  const ids = String(args.ids || 'FR-01,FR-04,FR-02').split(',').map((s) => s.trim());

  const doc = JSON.parse(await readFile(candidatesPath, 'utf8'));
  const { candidates } = loadFreshCandidates(doc);
  const sel = candidates.filter((c) => ids.includes(c.id));
  const priceJson = JSON.parse(await readFile(pricesPath, 'utf8'));
  const { priceData, benchKR, regimeBySymbol, split } = prepareMarketData(priceJson);
  attachCanonFeatures(priceData);
  attachFreshFeatures(priceData);
  const { per, defs } = buildFoldDefs(benchKR, split, 3, 200);

  const perStrategy = sel.map((c) => auditCandidate({ candidate: c, priceData, benchKR, regimeBySymbol, split, foldDefs: defs }));
  const out = {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), runId: RUN_ID,
    title: 'END_OF_WINDOW 의존 보강 감사 — 연속 시뮬레이션 + 일별 시가평가(MTM)',
    method: {
      folds: defs, perBars: per,
      window: { startDate: defs[0].testStartDate, endDate: split.isEndDate, holdoutStartDate: split.oosStartDate, holdoutEndDate: split.oosEndDate },
      eowContinuation: '폴드 경계에서 END_OF_WINDOW 로 강제청산된 정책 거래를 같은 진입가·같은 청산신호(evalFreshExit)로 폴드 이후까지 이어 가 자연 청산(또는 데이터 끝)까지 보유했을 때의 수익률. 국면 스케일(0.5) 동일 적용.',
      continuous: 'WF 평가창(폴드1 시작~IS 끝) 전체를 폴드 리셋 없이 1회 시뮬레이션. 국면 정책은 진입일이 속한 폴드의 train 적합성으로 동일 적용(진입 시점에 알 수 있는 정보만).',
      dailyMtm: '보유 중 포지션을 매일 종가로 평가(포지션 이월·폴드 경계 강제청산 없음). 일별 수익률의 가중합으로 자본곡선을 만들고 청산일에만 왕복비용 1회 차감. 가중 cap20 = min(20%, 1/n_open) (총노출 ≤100%), eqfull = 1/n_open (항상 100% 노출). Sharpe·Sortino 는 rf=0, √252 연환산. mdd 는 일별 자본곡선 기준.',
      caveat: '연속 시뮬레이션은 폴드 시작 시점에 새 진입이 가능한 폴드 기반 WF 와 진입 시점이 다를 수 있다(포지션 이월 때문). 두 수치는 함께 봐야 하며, MTM 이 EOW 왜곡을 제거한 정직한 평가다.',
    },
    perStrategy,
  };
  await writeFile(outPath, JSON.stringify(out, null, 1));

  // 콘솔 요약
  for (const r of perStrategy) {
    console.log('\n===', r.id, r.name);
    console.log('wf(재구성) policy:', JSON.stringify({ n: r.wfReconstruction.trades, wr: r.wfReconstruction.winRatePct, pf: r.wfReconstruction.profitFactor, expR: r.wfReconstruction.expectancyR, mdd: r.wfReconstruction.mddPct, ret: r.wfReconstruction.totalReturnPct }));
    console.log('wf(재구성) raw   :', JSON.stringify({ n: r.wfReconstruction.rawNoPolicy.trades, pf: r.wfReconstruction.rawNoPolicy.profitFactor, expR: r.wfReconstruction.rawNoPolicy.expectancyR }));
    console.log('EOW:', JSON.stringify({ n: r.eowAudit.nEowPolicyTrades, share: r.eowAudit.shareOfPolicyTradesPct, forced: r.eowAudit.forced, natural: r.eowAudit.natural, delta: r.eowAudit.deltaNaturalMinusForcedMeanRetPct }));
    console.log('EOW extended audit:', JSON.stringify({ n: r.eowAudit.extendedAudit.trades, wr: r.eowAudit.extendedAudit.winRatePct, pf: r.eowAudit.extendedAudit.profitFactor, expR: r.eowAudit.extendedAudit.expectancyR, mdd: r.eowAudit.extendedAudit.mddPct, ret: r.eowAudit.extendedAudit.totalReturnPct }));
    console.log('continuous raw   :', JSON.stringify({ n: r.continuous.raw.trades, pf: r.continuous.raw.profitFactor, expR: r.continuous.raw.expectancyR, mdd: r.continuous.raw.mddPct, ret: r.continuous.raw.totalReturnPct, exitReasons: r.continuous.raw.exitReasons }));
    console.log('continuous policy:', JSON.stringify({ n: r.continuous.policy.trades, pf: r.continuous.policy.profitFactor, expR: r.continuous.policy.expectancyR, mdd: r.continuous.policy.mddPct, ret: r.continuous.policy.totalReturnPct, ex: r.continuous.policy.excludedByRegime, sc: r.continuous.policy.scaledByRegime, exitReasons: r.continuous.policy.exitReasons }));
    console.log('MTM policy cap20 :', JSON.stringify(r.mtm.policyCap20));
    console.log('MTM policy eqfull:', JSON.stringify(r.mtm.policyEqFull));
    console.log('MTM raw cap20    :', JSON.stringify(r.mtm.rawCap20));
    console.log('holdout policy   :', JSON.stringify({ n: r.holdout.policy.trades, pf: r.holdout.policy.profitFactor, expR: r.holdout.policy.expectancyR, mdd: r.holdout.policy.mddPct, ret: r.holdout.policy.totalReturnPct }));
    console.log('holdout MTM cap20:', JSON.stringify(r.holdout.mtmPolicyCap20));
    console.log('holdout MTM eqfull:', JSON.stringify(r.holdout.mtmPolicyEqFull));
  }
  console.log('\nwritten:', outPath);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
