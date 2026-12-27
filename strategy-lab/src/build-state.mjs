// strategy-lab/src/build-state.mjs — 진화 루프 상태 파일(out/evolution-state.json) 생성
// - loop 0 기준점(기존 120개 저장 매매법, 11종목·3년) 요약 텍스트 + 확장 데이터 설명
// - 직전 루프 체크포인트(loop N-1) 결과를 Arena 설계 프롬프트용으로 압축
// 사용: node src/build-state.mjs --next-loop 1
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
    else { out[k] = next; i++; }
  }
  return out;
}

const fmt = (x, d = 2) => (Number.isFinite(Number(x)) ? Number(x).toFixed(d) : '-');

function compactBaseRow(r) {
  const wf = r.walkForward.afterPooled;
  return `${r.name}(${r.grade}/${r.status}·${r.score}) WF ${wf.trades}건 승률${fmt(wf.winRatePct, 1)}% PF${fmt(wf.profitFactor)} 기대${fmt(wf.expectancyR, 3)}R MDD${fmt(wf.mddPct)}% MCp${r.monteCarlo?.pValue} FDRq${r.fdrQ} 홀드아웃스위치후${r.holdout.afterRegimePolicy.trades}건`;
}

function compactLoopResult(r) {
  const wf = r.walkForward?.afterPooled || {};
  const h = r.holdout?.policy || {};
  return {
    id: r.strategyId, name: r.name, family: r.family, market: r.market, params: r.params,
    IS: { n: r.is?.metrics?.trades ?? 0, expR: r.is?.metrics?.expectancyR ?? 0, pf: r.is?.metrics?.profitFactor ?? null, wr: r.is?.metrics?.winRatePct ?? 0 },
    wf: { n: wf.trades ?? 0, wr: wf.winRatePct ?? 0, pf: wf.profitFactor ?? null, expR: wf.expectancyR ?? 0, mdd: wf.mddPct ?? 0, maxSym: wf.maxSymbolSharePct ?? 0, topShare: wf.profitConcentrationPct ?? 0, folds: `${r.walkForward?.summary?.positiveFolds ?? 0}/${r.walkForward?.summary?.folds ?? 0}` },
    holdoutPolicy: { n: h.trades ?? 0, wr: h.winRatePct ?? 0, pf: h.profitFactor ?? null, expR: h.expectancyR ?? 0 },
    mcP: r.monteCarlo?.pValue ?? 1, fdrQ: r.fdrQ ?? 1,
    verdict: r.verdict, status: r.status, grade: r.grade, score: r.score,
    blockers: (r.blockers || []).map((b) => `${b.soft ? 'SOFT' : 'HARD'}:${b.code}`),
  };
}

/** 정규분포 p값 → 근사 z (Abramowitz–Stegun erf) */
function zFromP(p) {
  const x = Math.min(0.999999, Math.max(1e-7, Number(p) || 0));
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425, phigh = 1 - plow;
  let q, r;
  if (x < plow) { q = Math.sqrt(-2 * Math.log(x)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (x > phigh) { q = Math.sqrt(-2 * Math.log(1 - x)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  q = x - 0.5; r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export function improvementFocus(summary) {
  const hints = [];
  const soft = summary.softBlockerCounts || {}, hard = summary.hardBlockerCounts || {};
  if (hard.SAMPLE_TOO_SMALL) hints.push(`SAMPLE_TOO_SMALL ${hard.SAMPLE_TOO_SMALL}건 → 신호 빈도가 부족: RSI밴드 폭을 넓히고(≥25) volumeRatio를 낮춰(≤1.2) 거래 수를 늘려라.`);
  if (hard.OOS_EXPECTANCY_NONPOSITIVE) hints.push(`OOS_EXPECTANCY_NONPOSITIVE ${hard.OOS_EXPECTANCY_NONPOSITIVE}건 → 기대수익이 0 이하: 추세필터·손익비를 개선하라.`);
  if (hard.OOS_PF_LOW) hints.push(`OOS_PF_LOW ${hard.OOS_PF_LOW}건 → PF<1.15: 손절을 너무 타이트하게 두지 말고(≥3%) 목표를 구조에 맞게.`);
  if (hard.MONTE_CARLO_LUCK) hints.push(`MONTE_CARLO_LUCK ${hard.MONTE_CARLO_LUCK}건 → 우연 의존: 표본을 늘리고 수익 왜곡(단일거래 집중)을 줄여라.`);
  if (hard.OVERFIT_DEGRADATION) hints.push(`OVERFIT_DEGRADATION ${hard.OVERFIT_DEGRADATION}건 → IS 대비 WF OOS 열화>90%: 파라미터를 특정 구간에 맞추지 말고 단순하게.`);
  if (hard.COST_STRESS_FAIL) hints.push(`COST_STRESS_FAIL ${hard.COST_STRESS_FAIL}건 → 슬리피지 2배에서 PF≤1: 거래당 기대 엣지가 비용보다 커야 함(목표 최소 1.5R).`);
  if (hard.FOLD_CONSISTENCY_LOW) hints.push(`FOLD_CONSISTENCY_LOW ${hard.FOLD_CONSISTENCY_LOW}건 → 블록별 부호가 갈림: 시장 국면 의존을 줄여라.`);
  if (hard.PROFIT_CONCENTRATION) hints.push(`PROFIT_CONCENTRATION ${hard.PROFIT_CONCENTRATION}건 → 단일 거래 이익기여 40% 초과.`);
  if (soft.MULTIPLE_TESTING_FDR) hints.push(`MULTIPLE_TESTING_FDR ${soft.MULTIPLE_TESTING_FDR}건 → BH-FDR q≤0.05 미달: MC p를 0.01 미만으로 낮추려면 표본·기대R을 키워라.`);
  if (soft.HOLDOUT_SAMPLE_TOO_SMALL) hints.push(`HOLDOUT_SAMPLE_TOO_SMALL ${soft.HOLDOUT_SAMPLE_TOO_SMALL}건 → 국면 스위치 후 홀드아웃 거래<8: KR은 홀드아웃 구간 상승장 일수가 52일뿐이므로 US(181일)나 ALL 시장을 고려하고 신호 빈도를 늘려라.`);
  if (soft.OVERFIT_DEGRADATION) hints.push(`소프트 열화(75~90%) ${soft.OVERFIT_DEGRADATION}건.`);
  if (soft.MONTE_CARLO_LUCK) hints.push(`소프트 MC p(0.05~0.20) ${soft.MONTE_CARLO_LUCK}건.`);
  const bestZ = (summary.best || []).map((b) => ({ id: b.id, p: b.mcP, z: +zFromP(b.mcP).toFixed(2) })).filter((x) => x.p > 0);
  if (bestZ.length) hints.push(`직전 최고 후보의 MC 신호대잡음 z≈${bestZ[0].z}(p=${bestZ[0].p}). p=0.000(z≥3.3)이 나와야 누적 BH-FDR q≤0.05를 통과한다. z≈기대%(expPct)×√n/표준편차 이므로 (a) 거래 수 n을 2~3배(300~500)로 늘리고 (b) 손절을 3~5%로 쪼여 거래별 수익률 분산을 낮추고 (c) 평균 기대%를 키워라.`);
  return hints.join(' ') || '직전 루프 차단 사유를 해소하고, 이미 나온 후보와 다른 구조·파라미터로 새 가설을 제시하라.';
}

export function buildBaselineText(baseline) {
  const s = baseline.summary;
  const L = [];
  L.push('## 기준점(loop 0) — 기존 120개 저장 매매법(11종목·3년 일봉, 2026-12-27)');
  L.push(`- 결과: ADOPT ${s.verdicts.ADOPT} · HOLD ${s.verdicts.HOLD} · QUARANTINE ${s.quarantineCount} · 관찰등급 A${s.grades.A}/B${s.grades.B}/C${s.grades.C}/격리${s.grades.QUARANTINE} · BH-FDR 통과 ${s.fdrBelow}/120 · MC p≤0.05 ${s.mcPass}`);
  L.push('- 실패 원인 5가지:');
  L.push('  1) 거래열 중복: 120개 중 104개가 같은 거래열(고유 거래열 16개뿐). 기존 엔진이 maRule 3종×RSI밴드×거래량만 지원해 신호가 붕괴.');
  L.push('  2) 죽은 신호 75개: RSI 밴드 5~10·손절 1% 등 기본값 붕괴로 저장 원본으로 신호 0건(규칙 복원 후에야 거래 발생).');
  L.push('  3) 3년 홀드아웃(2026-05~12)은 KOSPI −29% 하락장 → 국면 스위치(하락장·고변동성 0%) 후 거래 2~4건뿐 → HOLDOUT_SAMPLE_TOO_SMALL 소프트 차단으로 상위 HOLD 전원 보류.');
  L.push('  4) IS 격자탐색 업그레이드는 WF OOS에서 규칙 복원보다 나빴다(기대 0.05% vs 0.94%/거래) → 과최적화로 폐기.');
  L.push('  5) 다중검정 BH-FDR q 최소 0.54 → 통과 0(MC p≤0.05는 7개뿐).');
  const ranked = baseline.strategies.filter((r) => r.priorityRank && !r.duplicateOf).sort((a, b) => a.priorityRank - b.priorityRank).slice(0, 10);
  L.push('- 상위 HOLD 대표(고유 거래열 10개, 실측): ' + ranked.map(compactBaseRow).join(' | '));
  return L.join('\n');
}

export function buildDataText(ck) {
  const d = ck.data;
  const r = d.regime;
  return [
    '## 확장 데이터(이번 루프 평가 기준 — 이전 11종목/3년 기준점은 보존)',
    `- 유니버스 ${d.universeCount}종목(한국 27: KOSPI 21·KOSDAQ 6 / 미국 10) · 일봉 ${d.priceRange}(Yahoo Finance 공개 시세)`,
    `- 워밍업 200봉 후 IS ${d.split.isStartDate}~${d.split.isEndDate}(${d.split.isBars}봉) / 최종 홀드아웃 OOS ${d.split.oosStartDate}~${d.split.oosEndDate}(${d.split.oosBars}봉), IS:OOS=0.7`,
    `- 벤치마크 국면 분포(일수): KOSPI IS ${JSON.stringify(d.regimeIs?.KR || {})} / KOSPI OOS ${JSON.stringify(d.regimeOos?.KR || {})}`,
    `- S&P500 IS ${JSON.stringify(d.regimeIs?.US || {})} / S&P500 OOS ${JSON.stringify(d.regimeOos?.US || {})}`,
    '- 워크포워드: IS 내부 확장 3블록(고정 규칙을 미래 블록에 그대로 적용, 재탐색 없음); 몬테카를로 1,000회(부트스트랩+랜덤 슬리피지 U(0,0.2%)+순서셔플, 시드 고정).',
    '- 국면 스위치 시장게이트: BULL 100% · SIDEWAYS 75% · BEAR 0% · HIGH_VOLATILITY 0% (고정). 전략 적합성은 train 거래로 판정.',
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const nextLoop = Number(args['next-loop'] || 1);
  const outDir = args.out || path.join(LAB_ROOT, 'out');
  const baseline = JSON.parse(await readFile(path.join(outDir, 'baseline-2026-12-27', 'grade-ledger.json'), 'utf8'));

  // loop_0 체크포인트가 없으면 생성
  let loop0;
  try { loop0 = JSON.parse(await readFile(path.join(outDir, 'checkpoints', 'loop_0.json'), 'utf8')); } catch {
    const ledgerLines = (await readFile(path.join(LAB_ROOT, 'ledger.jsonl'), 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    const priorCalls = ledgerLines.filter((e) => String(e.tag || '').startsWith('strategy-lab'));
    const s = baseline.summary;
    loop0 = {
      loop: 0, label: 'baseline-120-strategies-11symbols-3y',
      generatedAt: baseline.meta.generatedAt, sourceRunId: baseline.meta.runId,
      data: { pricesPath: 'data/prices/prices-3y.json', priceRange: '3y', universeCount: 11, split: baseline.meta.split, snapshotHash: baseline.meta.snapshotHash },
      arena: { models: ['claude-opus-5-6', 'gpt-6.3-astra'], calls: priorCalls.length, costUsd: +priorCalls.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6), ledgerCumulativeUsd: priorCalls.at(-1)?.cumulative_usd ?? 0 },
      summary: { total: s.total, counts: s.statusCounts, verdicts: s.verdicts, grades: s.grades, fdrBelow: s.fdrBelow, mcPass: s.mcPass, duplicateStreams: s.duplicateStreams, hardBlockerCounts: s.hardBlockerCounts, softBlockerCounts: s.softBlockerCounts, pool: { holdoutAfterPolicy: s.holdoutAfterPolicy, wfPooled: s.wfPooled, wfRepairedPolicyPooled: s.wfRepairedPolicyPooled } },
      note: '기존 120개 매매법·11종목·3년 일봉 기준점(보존). 이번 진화 루프는 37종목·5년 확장 데이터에서 새 후보를 실측한다.',
    };
    await writeFile(path.join(outDir, 'checkpoints', 'loop_0.json'), JSON.stringify(loop0, null, 1));
  }

  const state = { generatedAt: new Date().toISOString(), nextLoop, baselineText: buildBaselineText(baseline), loop0: { summary: loop0.summary, arena: loop0.arena } };

  if (nextLoop > 1) {
    const prev = JSON.parse(await readFile(path.join(outDir, 'checkpoints', `loop_${nextLoop - 1}.json`), 'utf8'));
    let prevCandDoc = null;
    try { prevCandDoc = JSON.parse(await readFile(path.join(outDir, 'candidates', `loop_${nextLoop - 1}.json`), 'utf8')); } catch { /* 없음 */ }
    const sorted = prev.results.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
    const top = sorted.slice(0, 14);
    state.prevLoop = {
      loop: prev.loop, candidateCount: prev.candidateCount, summary: prev.summary,
      top, rejected: prevCandDoc?.rejected || [],
      improvementFocus: improvementFocus(prev.summary),
    };
    state.dataText = buildDataText(prev);
    state.data = prev.data;
    try {
      const hist = JSON.parse(await readFile(path.join(outDir, 'checkpoints', 'evaluated-history.json'), 'utf8'));
      if (Array.isArray(hist) && hist.length) state.fdrTestsN = hist.length;
    } catch { state.fdrTestsN = prev.fdrTestsN || null; }
  } else {
    // loop 1: 데이터 설명을 위해 임시로 확장 데이터의 split/regime을 계산
    const { prepareMarketData } = await import('./loop-eval.mjs');
    const pj = JSON.parse(await readFile(path.join(LAB_ROOT, 'data', 'prices', 'prices-5y-expanded.json'), 'utf8'));
    const md = prepareMarketData(pj);
    const dates = md.benchKR.ind.dates;
    const inRange = (rows, a, b) => rows.filter((x) => x.date >= a && x.date <= b);
    const cnt = (rows) => { const c = { BULL: 0, SIDEWAYS: 0, BEAR: 0, HIGH_VOLATILITY: 0 }; for (const x of rows) c[x.regime] = (c[x.regime] || 0) + 1; return c; };
    const fakeCk = {
      data: {
        universeCount: md.priceData.universe.length, priceRange: pj.meta.range, priceFetchedAt: pj.meta.fetchedAt,
        split: { isStartDate: md.split.isStartDate, isEndDate: md.split.isEndDate, isBars: md.split.isBars, oosStartDate: md.split.oosStartDate, oosEndDate: md.split.oosEndDate, oosBars: md.split.oosBars },
        regime: { KR: { counts: md.regimeKR.summary.counts, current: md.regimeKR.summary.current }, US: { counts: md.regimeUS.summary.counts, current: md.regimeUS.summary.current } },
        regimeOos: { KR: cnt(inRange(md.regimeKR.rows, md.split.oosStartDate, md.split.oosEndDate)), US: cnt(inRange(md.regimeUS.rows, md.split.oosStartDate, md.split.oosEndDate)) },
        regimeIs: { KR: cnt(inRange(md.regimeKR.rows, md.split.isStartDate, md.split.isEndDate)), US: cnt(inRange(md.regimeUS.rows, md.split.isStartDate, md.split.isEndDate)) },
      },
      datesCount: dates.length,
    };
    state.dataText = buildDataText(fakeCk);
    state.data = fakeCk.data;
  }

  // IS 전용 탐색(SCAN) 지형 요약 — 다음 루프 모델이 참고(홀드아웃은 계산하지 않았음)
  try {
    const grid = JSON.parse(await readFile(path.join(outDir, 'checkpoints', `grid_${nextLoop}.json`), 'utf8'));
    const scan = JSON.parse(await readFile(path.join(outDir, 'checkpoints', `scan_${nextLoop}.json`), 'utf8')).top;
    const topGrid = grid.top.slice(0, 6).map((t) => ({ id: t.id, family: t.family, market: t.market, wfTrades: t.wfTrades, wfWinRatePct: t.wfWinRatePct, wfProfitFactor: t.wfProfitFactor, wfExpectancyR: t.wfExpectancyR, wfExpectancyPct: t.wfExpectancyPct, folds: t.folds, stressPf: t.stressPf, mcP: t.mcP, params: t.params }));
    const lines = [
      `## IS 내부 워크포워드 전용 탐색 지형(최종 홀드아웃 미계산 — 선택 누수 없음; 테스트 ${grid.nEvaluated}개 격자 + ${scan.length ? '무작위 변이 240' : ''} — 1차 BH-FDR 가족(정식 루프 후보)에는 넣지 않고 민감도로 병기)`,
      `- 이 탐색은 최종 홀드아웃(마지막 30%)을 보지 않고 IS 내부 워크포워드만으로 찾은 영역이다. 상위 설정들은 MACD_CROSS(ALL, macdMode CROSS_ZERO/ABOVE_ZERO, trendFilter EMA50·SMA200, RSI 40~75, stop 4~5%, 1차 6~8.5%, 최종 10.8~15.3%, maxHold 20, splitBreakeven)이 뚜렷한 고원(plateau)을 형성했다(WF 226~459건, 승률 51~53%, PF 1.44~1.59, 기대 0.20~0.29R, 전부 3/3 폴드 양(+)).`,
      `- 격자 상위(IS-WF 전용, mcP는 1,000회 기준 — 0은 해상도 한계로, 2만·10만회 재계산 시 약 0.0008~0.002): ` + JSON.stringify(topGrid.map(({ params, ...r }) => r)),
      `- 상위 격자 파라미터 예시: ` + JSON.stringify(topGrid.slice(0, 3).map((t) => ({ id: t.id, params: { signalType: t.params.signalType, trendFilter: t.params.trendFilter, macdMode: t.params.macdMode, rsiMin: t.params.rsiMin, rsiMax: t.params.rsiMax, stopLossPct: t.params.stopLossPct, sellTargetPct: t.params.sellTargetPct, takeProfitPct: t.params.takeProfitPct, filters: t.params.filters } }))),
      '- 주의: 이 고원의 평균 승률은 51~53%로 “고승률(≥55~60%)”에는 아직 못 미친다. 이 고원을 더 높은 승률·손익비로 진화시키거나 구조적으로 다른 가설을 추가하라. 다만 같은 거래열로 붕괴하는 후보는 중복으로 제거된다.',
    ];
    state.scanText = lines.join('\n');
  } catch { /* 스캔 없음 */ }

  // 직전 루프 교차검증 결과(있으면) 첨부
  try {
    const vf = JSON.parse(await readFile(path.join(outDir, 'checkpoints', `verification-loop${nextLoop - 1}-prehardening.json`), 'utf8'));
    state.prevVerify = { loop: vf.loop || nextLoop - 1, allOk: vf.allOk, verdicts: vf.verdicts };
  } catch { /* 검증 문서 없음 */ }

  await writeFile(path.join(outDir, 'evolution-state.json'), JSON.stringify(state, null, 1));
  console.log(JSON.stringify({ ok: true, nextLoop, statePath: path.join(outDir, 'evolution-state.json'), hasPrev: Boolean(state.prevLoop), baselineTextChars: state.baselineText.length, dataTextChars: (state.dataText || '').length }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
