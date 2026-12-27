// strategy-lab/src/loop-report.mjs — 진화 루프 최종 산출물 생성
// 1) out/verified-strategies-bundle.json (앱/Worker 반영용 표준 스키마, HOLD/BEST_CHECKPOINT 정직 표기)
// 2) out/evolution-loop-report-2026-12-27.md (루프별 표·추천 전략·해석 주의)
// 3) out/checkpoints/evolution-table.json (Before→Loop1..Loop6 지표 표 데이터)
//
// 사용: node src/loop-report.mjs
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE, COST_MODEL, GRADE_CUTS } from './config.mjs';
import { MARKET_GATE } from './regime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
const OUT = path.join(LAB_ROOT, 'out');

const f1 = (x) => (Number.isFinite(Number(x)) ? Number(x).toFixed(1) : '-');
const f2 = (x) => (Number.isFinite(Number(x)) ? Number(x).toFixed(2) : '-');
const f3 = (x) => (Number.isFinite(Number(x)) ? Number(x).toFixed(3) : '-');

function formatRule(p) {
  const bits = [];
  bits.push(`signalType ${p.signalType}`);
  if (p.trendFilter && p.trendFilter !== 'NONE') bits.push(`추세필터 ${p.trendFilter}`);
  if (p.signalType === 'MACD_CROSS') bits.push(`macdMode ${p.macdMode}`);
  if (['TREND_PULLBACK', 'MA_RSI'].includes(p.signalType)) bits.push(`${p.refMa}±${p.buyBandPct}%`);
  if (p.signalType === 'BB_REVERSION') bits.push(`볼린저 하단 터치 ${p.bbTouchPct}%${p.bbReclaim ? '·복귀 확인' : ''}`);
  if (['DONCHIAN_BREAKOUT', 'SQUEEZE_BREAKOUT'].includes(p.signalType)) bits.push(`돌파 ${p.breakoutDays}일${p.breakoutPct ? `+${p.breakoutPct}%` : ''}`);
  if (p.signalType === 'SQUEEZE_BREAKOUT') bits.push(`밴드폭 백분위≤${p.squeezePctile}`);
  if (p.signalType === 'MOMENTUM_52W') bits.push(`52주 고점 −${p.nearHighPct}% 이내·${p.momentumDays}일 모멘텀≥${p.momentumMinPct}%`);
  if (p.signalType === 'ENSEMBLE') bits.push(`${p.ensemble?.combine}: ${(p.ensemble?.members || []).map((m) => m.family).join('+')}`);
  if (p.signalType !== 'ENSEMBLE' || true) bits.push(`RSI ${p.rsiMin}~${p.rsiMax}`);
  if (p.volumeRatio > 0) bits.push(`거래량≥${p.volumeRatio}배`);
  if (p.stochMax > 0) bits.push(`StochK≤${p.stochMax}`);
  if (p.adxMin > 0) bits.push(`ADX≥${p.adxMin}`);
  if (p.bullCandle) bits.push('양봉 확인');
  if (p.requireEma20Above) bits.push('종가>EMA20');
  bits.push(`손절 ${p.stopLossPct}% / 1차 ${p.sellTargetPct}% / 최종 ${p.takeProfitPct}%`);
  bits.push(`최대보유 ${p.filters?.maxHoldDays}일`);
  if (p.filters?.trailPct) bits.push(`트레일 ${p.filters.trailPct}%`);
  if (p.filters?.splitBreakeven) bits.push('1차 후 본절');
  if (p.filters?.closeStop) bits.push('종가 손절');
  if (p.filters?.atrDynamic) bits.push('ATR 동적 손절');
  return bits.join(' · ');
}

function poolAvg(list, pick, key) {
  const vals = list.map(pick).filter((v) => Number.isFinite(Number(v)));
  return vals.length ? +(vals.reduce((a, b) => a + Number(b), 0) / vals.length).toFixed(3) : null;
}

async function main() {
  const cks = [];
  for (let L = 0; L <= 6; L++) {
    try { cks.push(JSON.parse(await readFile(path.join(OUT, 'checkpoints', `loop_${L}.json`), 'utf8'))); } catch { /* skip */ }
  }
  const loopCks = cks.filter((c) => c.loop >= 1);
  const ledger = (await readFile(path.join(LAB_ROOT, 'ledger.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const evo = ledger.filter((e) => String(e.tag || '').startsWith('evolution'));
  const evoCost = +evo.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6);
  const ledgerTotal = +ledger.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6);
  const costByTag = {};
  for (const e of evo) { const t = e.tag; costByTag[t] = costByTag[t] || { calls: 0, cost: 0, models: {} }; costByTag[t].calls++; costByTag[t].cost += Number(e.cost_usd) || 0; costByTag[t].models[e.requested_model] = +(((costByTag[t].models[e.requested_model] || 0) + (Number(e.cost_usd) || 0))).toFixed(6); }

  let verify4 = null;
  try { verify4 = JSON.parse(await readFile(path.join(OUT, 'checkpoints', 'verification-loop4-prehardening.json'), 'utf8')); } catch { /* none */ }

  // ── 전체 정식 후보(루프 1~6) 집계 ──
  const all = [];
  for (const ck of loopCks) for (const r of ck.results) all.push({ ...r, loop: ck.loop });
  const holds = all.filter((r) => r.status === 'HOLD');
  const uniqSeen = new Set();
  const holdUniq = [];
  for (const r of holds.slice().sort((a, b) => b.score - a.score)) {
    if (uniqSeen.has(r.tradeSignature)) continue;
    uniqSeen.add(r.tradeSignature); holdUniq.push(r);
  }
  const top10 = holdUniq.slice(0, 10);
  const watch = holdUniq.slice(10, 16);

  // ── 루프별 표 데이터 ──
  const loopRows = loopCks.map((ck) => {
    const rs = ck.results;
    const pool = ck.summary.pool;
    const hcRows = rs.filter((r) => (r.holdout?.policy?.trades || 0) > 0);
    const holdsInLoop = rs.filter((r) => r.status === 'HOLD');
    const best = (holdsInLoop.length ? holdsInLoop : rs).slice().sort((a, b) => b.score - a.score)[0];
    const wf = best.walkForward.afterPooled; const hp = best.holdout.policy;
    const mcMedian = (() => { const a = rs.map((r) => r.monteCarlo?.pValue ?? 1).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; })();
    const tags = Object.keys(costByTag).filter((t) => t === `evolution-design-loop${ck.loop}`);
    const callCost = +tags.reduce((a, t) => a + costByTag[t].cost, 0).toFixed(6);
    const callCount = tags.reduce((a, t) => a + costByTag[t].calls, 0);
    return {
      loop: ck.loop, candidates: ck.candidateCount,
      arenaCalls: callCount, arenaCostUsd: callCost,
      adopt: ck.summary.counts.ADOPT, hold: ck.summary.counts.HOLD, quarantine: ck.summary.counts.QUARANTINE,
      fdrPass: ck.summary.fdrBelow, mcPass: ck.summary.mcPass,
      fdrTestsN: ck.fdrTestsN, fdrTestsNFormalOnly: ck.fdrTestsNFormalOnly,
      wf: { strategiesWithTrades: pool.strategiesWithTrades, totalTrades: pool.totalWfTrades, avgWinRatePct: pool.avgWinRatePct, avgProfitFactor: pool.avgProfitFactor, avgExpectancyR: pool.avgExpectancyR, avgMddPct: pool.avgMddPct, medianMcP: mcMedian },
      holdout: {
        strategiesWithTrades: hcRows.length,
        totalTrades: hcRows.reduce((a, r) => a + (r.holdout.policy.trades || 0), 0),
        avgWinRatePct: poolAvg(hcRows, (r) => r.holdout.policy.winRatePct),
        avgProfitFactor: poolAvg(hcRows, (r) => r.holdout.policy.profitFactor),
        avgExpectancyR: poolAvg(hcRows, (r) => r.holdout.policy.expectancyR),
      },
      best: { id: best.strategyId, name: best.name, score: best.score, grade: best.grade, status: best.status, family: best.family,
        wfTrades: wf.trades, wfWinRatePct: wf.winRatePct, wfProfitFactor: wf.profitFactor, wfExpectancyR: wf.expectancyR, wfMddPct: wf.mddPct,
        holdoutTrades: hp.trades, holdoutWinRatePct: hp.winRatePct, holdoutProfitFactor: hp.profitFactor, holdoutExpectancyR: hp.expectancyR,
        mcP: best.monteCarlo?.pValue ?? null, fdrQ: best.fdrQ ?? null, blockers: (best.blockers || []).map((b) => b.code) },
      hardBlockerCounts: ck.summary.hardBlockerCounts, softBlockerCounts: ck.summary.softBlockerCounts,
    };
  });

  const base0 = cks.find((c) => c.loop === 0);
  const tableDoc = {
    generatedAt: new Date().toISOString(),
    baselineLoop0: base0 ? { data: base0.data, summary: base0.summary, arena: base0.arena } : null,
    loops: loopRows,
    totals: { formalCandidates: all.length, adopt: all.filter((r) => r.status === 'ADOPT').length, hold: holds.length, quarantine: all.filter((r) => r.status === 'QUARANTINE').length, uniqueHoldStreams: holdUniq.length, fdrTestsN: loopCks.at(-1)?.fdrTestsN ?? null, fdrTestsNFormalOnly: loopCks.at(-1)?.fdrTestsNFormalOnly ?? null },
    arena: { calls: evo.length, costUsd: evoCost, ledgerTotalUsd: ledgerTotal, priorBuildUsd: +(ledgerTotal - evoCost).toFixed(6), capUsd: 14.77, byTag: costByTag },
  };
  await writeFile(path.join(OUT, 'checkpoints', 'evolution-table.json'), JSON.stringify(tableDoc, null, 1));

  // ── 번들 ──
  const fmtBlockers = (r) => (r.blockers || []).map((b) => ({ code: b.code, detail: b.detail, soft: Boolean(b.soft) }));
  const toBundleStrategy = (r, rank) => {
    const wf = r.walkForward.afterPooled; const hp = r.holdout.policy; const hr = r.holdout.raw;
    return {
      rank, id: r.strategyId, name: r.name, loop: r.loop, status: r.status, bundleTag: rank <= 5 ? 'BEST_CHECKPOINT_TOP5' : 'BEST_CHECKPOINT',
      grade: r.grade, score: r.score, verdict: r.verdict, exposureWeight: 0, observationOnly: true,
      family: r.family, signalType: r.params?.signalType, market: r.market,
      source: { candidateSource: r.source || null, sourceModel: r.sourceModel || null, thesis: r.thesis || '' },
      rule: {
        signal: r.params, exit: { stopLossPct: r.params?.stopLossPct, sellTargetPct: r.params?.sellTargetPct, takeProfitPct: r.params?.takeProfitPct, filters: r.params?.filters },
        regimePolicy: { marketGatePct: MARKET_GATE, note: '노출 = min(시장게이트, 전략적합성(IS 거래판정: SUITABLE 100%·NEUTRAL 50%·UNSUITABLE 0%))', statusOnHoldout: '국면 스위치 적용 후 지표 기준' },
      },
      riskReward: r.riskReward,
      metrics: {
        is: r.is, wfOos: r.walkForward.afterPooled, wfStress: r.walkForward.afterStress,
        wfFolds: { folds: r.walkForward.summary.folds, positiveFolds: r.walkForward.summary.positiveFolds, foldRate: r.walkForward.summary.positiveFoldRate },
        holdoutRaw: hr, holdoutPolicy: hp,
        monteCarlo: { runs: r.monteCarlo?.runs, pValueCluster: r.monteCarlo?.pValue, pValueIid: r.monteCarlo?.pValueIid, p5ExpectancyPct: r.monteCarlo?.p5ExpectancyPct, probPFlt1: r.monteCarlo?.probPFlt1, mddP95Pct: r.monteCarlo?.mddP95Pct, pass: r.monteCarlo?.pass },
      },
      statistics: { fdrQ: r.fdrQ, fdrQFormalOnly: r.fdrQFormalOnly, fdrTestsN: r.fdrTestsN, fdrTestsNFormalOnly: r.fdrTestsNFormalOnly, tradeSignature: r.tradeSignature, duplicateOf: r.duplicateOf },
      blockers: fmtBlockers(r), warnings: r.warnings || [],
      whyNotAdopt: r.status === 'ADOPT' ? null : (r.blockers || []).map((b) => `${b.soft ? 'SOFT' : 'HARD'}:${b.code}`),
      applyNotes: [
        '실노출 0 — 관찰 전용(HOLD). 스캐너 추천 목록에 "관찰" 태그로만 노출하고 자동 주문·비중 배분 금지.',
        '국면 게이트(BULL 100%·SIDEWAYS 75%·BEAR 0%·고변동성 0%) 적용 값이며, 시장 국면 판정은 벤치마크(^KS11/^GSPC) 일봉 종가 기준.',
        'ADOPT 전환 요건: 후속 독립 표본(신규 스냅샷·페이퍼 트레이딩 실적)에서 홀드아웃/포워드 수익성과 다중검정(FDR) 확증 통과.',
      ],
    };
  };
  const bundle = {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), asOf: '2026-12-27',
    title: '유튜브 매매법 고승률 검증·진화 루프 최종 번들 (Arena 상위모델 6루프)',
    source: { repository: 'luxrank-ops/yt-strategy-scanner', branch: 'feat/strategy-evolution-loop-2026-12-27', checkpoint: 'strategy-lab/out/checkpoints/loop_6.json', report: 'strategy-lab/out/evolution-loop-report-2026-12-27.md', baseline: 'strategy-lab/out/checkpoints/loop_0.json' },
    verdictSummary: {
      goalAchieved: false, stopReason: 'MAX_LOOPS_6', loopsRun: 6, arenaCreditsExhausted: false,
      finalGate: { adopt: 0, hold: 22, quarantine: 65 },
      uniqueHoldStreams: holdUniq.length,
      summary: '6루프·정식 후보 87개 실측 결과 강화된 레드팀 게이트를 모두 통과한 ADOPT는 0개다. 상위 HOLD 후보 10개를 BEST_CHECKPOINT(관찰 전용)로 번들에 담았다. 고승률(60%+) 주장은 데이터로 지지되지 않았고(승률 49~53%), 최종 교차검증(4차)도 needs_fix였다.',
    },
    safety: { liveOrders: 0, kvWrites: 0, autoMerge: false, liveDeploy: false, draftPrOnly: true },
    statusLegend: {
      ADOPT: '하드+소프트 게이트 전부 통과 — 실전 노출 가능(이번 루프에서는 0개)',
      HOLD: '하드 차단 0, 소프트 차단 존재 — 관찰 전용, 실노출 가중치 0',
      BEST_CHECKPOINT: '진화 루프 최종 체크포인트에서 선정된 상위 보류 후보(실노출 아님)',
    },
    gateConstants: { GATE, COST_MODEL, GRADE_CUTS, marketGate: MARKET_GATE },
    appliedRegimePolicy: {
      rule: '노출 = min(시장 게이트, 전략 적합성)',
      marketGate: MARKET_GATE,
      fitness: 'IS/train 거래로만 판정: SUITABLE(표본≥5·기대R>0·PF≥1) 100% · NEUTRAL 50% · UNSUITABLE 0%',
    },
    bestCheckpoint: { loop: loopCks.at(-1)?.loop ?? null, notes: '누적(loop 1~6) 최고점 HOLD 대표(중복 거래열 제외) 순위' },
    strategies: top10.map((r, i) => toBundleStrategy(r, i + 1)),
    observationWatchlist: watch.map((r, i) => toBundleStrategy(r, i + 11)),
    whatWouldBeNeededForAdopt: [
      '다중검정: 1차 BH-FDR 가족 = IS-WF 탐색 격자·변이 1,720개 + 정식 후보 누적(현재 1,807개). q≤0.05를 넘으려면 클러스터 부트스트랩 p가 1e-5 수준이어야 한다 — 새 구조의 엣지가 훨씬 커야 하거나, 사전 고정(pre-registered) 후보를 독립 표본에서 확증해야 한다.',
      '독립 표본 확증: 홀드아웃 구간이 1~3차 루프 설계 피드백에 일부 열람됐다는 레드팀 경고가 있으므로, 신규 기간 데이터(시간 진행) 또는 페이퍼 트레이딩 실적(paper-ledgers)으로 별도 확증이 필요하다.',
      '고승률 목표: 현 후보 승률 49~53%(손익분기 40~44%). 전통적 고승률(≥60%)을 주장하려면 고승률 구조(짧은 목표·강한 추세필터·거래비용 대비 엣지)의 신규 가설과 실측이 더 필요하다.',
      '생존편향: 37종목은 현재 대형주 기준(시점별 편입 이력 없음). 유니버스 시점 고정 데이터 확보가 필요하다.',
    ],
    disclaimer: '모든 수치는 공개 일봉(Yahoo Finance)+명시 비용 가정의 재현 가능한 시뮬레이션이며 미래 수익을 보장하지 않는다. 이 번들은 실주문·라이브 배포를 하지 않았고, 라이브 Worker 반영은 사용자/메인 판단이다.',
  };
  await writeFile(path.join(OUT, 'verified-strategies-bundle.json'), JSON.stringify(bundle, null, 1));

  // ── 리포트 MD ──
  const L = [];
  L.push('# 🔥 매매법 고승률 검증·진화 루프 리포트 — Arena 상위모델 6루프 (2026-12-27)');
  L.push('');
  L.push(`- 실행: **6루프 완주** (최대 6루프 한계 도달) · 종료 사유: \`MAX_LOOPS_6\` · Arena 크레딧 소진(402) 아님`);
  L.push(`- 모델: \`claude-opus-5-6\` + \`gpt-6.3-astra\` (매 루프 설계 교차 질의, 4차 ADOPT 후보 최종 교차검증 1회)`);
  L.push(`- Arena 호출: 이번 런 **${evo.length}회** · 실사용 **$${evoCost.toFixed(2)}** (ledger.jsonl 누적 $${ledgerTotal.toFixed(2)} / 상한 $14.77 = 기존 빌드 $0.77 + 이번 런 $14.00)`);
  L.push('- 데이터: 37종목(한국 27: KOSPI 21·KOSDAQ 6 / 미국 10) · 5년 일봉(2021-12-24~2026-12-24) · 워밍업 200봉 · IS 2022-10-24~2025-09-19(714봉) / 최종 홀드아웃 2025-09-22~2026-12-24(307봉) · IS:OOS=0.7');
  L.push('- 기준점(loop 0, 보존): 기존 120개 저장 매매법 · 11종목 · 3년 → ADOPT 0 · HOLD 23 · 격리 97 (고유 거래열 16개)');
  L.push('- 안전선: 실주문 0 · main 머지 0 · 라이브 배포 0 · KV 쓰기 0 · Draft PR 전용');
  L.push('');
  L.push('## 1. 결론 요약');
  L.push('');
  L.push(`- 6루프에서 정식 후보 **${all.length}개**(루프별 ${loopRows.map((r) => r.candidates).join('/')})를 실측 → 최종 게이트 기준 **ADOPT 0 · HOLD ${holds.length} · QUARANTINE ${all.length - holds.length}** (중복 거래열 제외 고유 HOLD ${holdUniq.length}개).`);
  L.push('- **목표(고승률·양(+)기댓값 ADOPT + 두 모델 최종 교차검증 ok) 미달성.** 종료 사유는 6루프 한계 도달이다.');
  L.push('- 4차에서 구(舊) 게이트로 **ADOPT 7개**가 나왔으나, 두 모델 교차검증이 **needs_fix**로 차단 → 지적대로 게이트를 강화(홀드아웃 수익성 하드 게이트, 클러스터 부트스트랩 MC, 슬리피지 2배 스트레스 정정, 수익집중도 버그 수정, BH-FDR 가족에 탐색 격자 포함) 후 전 루프를 재판정 → **ADOPT 0**.');
  L.push(`- 최선 후보(모두 HOLD·관찰 전용·실노출 0): ${top10.slice(0, 5).map((r) => `${r.name}(${r.strategyId}·${r.grade}·${r.score})`).join(', ')}.`);
  L.push('- **"고승률" 주장은 데이터로 지지되지 않았다**: 최종 후보 승률 49~53% (비용 반영 손익분기 승률 약 40~44% 대비 +6~9%p). 60%+ 전통적 고승률은 미달이며, 4차 교차검증에서 두 모델 모두 "고승률 주장 기각"으로 판정했다. 양(+) 기댓값·손익비 우위(PF 1.4~1.6)는 확인됐다.');
  L.push('');
  L.push('## 2. 루프별 실행 표 (Before → Loop 1 → … → Loop 6)');
  L.push('');
  L.push('| 루프 | 후보 | Arena 호출/비용 | ADOPT·HOLD·격리 | FDR 통과 | 최고 후보 | WF OOS 거래·승률·PF·기대R·MDD | 홀드아웃(스위치 후) 거래·승률·PF·기대R | MC p(클러스터) | 최고 후보 차단 사유 |');
  L.push('|---|---:|---|---:|---:|---|---|---|---:|---|');
  if (base0) {
    const s = base0.summary;
    L.push(`| **0 (기준)** | 120(기존) | 8회 / $0.77 | ${s.counts.ADOPT}·${s.counts.HOLD}·${s.counts.QUARANTINE} | ${s.fdrBelow} | (구 게이트) 임마누엘 스퀴즈 99점 | WF 45·51.1%·2.29·0.462R·-2.33% | 2건 | 0.014 | FDR q 0.54·홀드아웃 표본<8 |`);
  }
  for (const r of loopRows) {
    L.push(`| ${r.loop} | ${r.candidates} | ${r.arenaCalls}회 / $${r.arenaCostUsd.toFixed(2)} | ${r.adopt}·${r.hold}·${r.quarantine} | ${r.fdrPass} | ${r.best.name.slice(0, 22)} (${r.best.score}) | ${r.best.wfTrades}·${f1(r.best.wfWinRatePct)}%·${f2(r.best.wfProfitFactor)}·${f3(r.best.wfExpectancyR)}R·${f1(r.best.wfMddPct)}% | ${r.best.holdoutTrades}·${f1(r.best.holdoutWinRatePct)}%·${f2(r.best.holdoutProfitFactor)}·${f3(r.best.holdoutExpectancyR)}R | ${r.best.mcP ?? '-'} | ${r.best.blockers.slice(0, 3).join(', ')} |`);
  }
  L.push('');
  L.push('※ 1~4차는 4차 교차검증(needs_fix) 후 강화된 최종 게이트로 재판정한 수치다. 루프별 Arena 호출/비용은 설계 호출(2회/루프) 기준이며, 별도로 4차 교차검증 호출 4회(첫 호출은 응답 절단으로 재시도)·$0.62가 총액 $3.72에 포함된다.');
  L.push('');
  L.push('### 2-1. 같은 루프의 풀(pool) 지표 — Before vs Loop 별 평균');
  L.push('');
  L.push('| 루프 | 후보(거래발생) | WF 거래 합 | WF 승률 평균 | WF PF 평균 | WF 기대R 평균 | WF MDD 평균 | MC p 중앙값 | 홀드아웃(스위치 후) 거래 | 홀드아웃 승률 | 홀드아웃 PF | 홀드아웃 기대R |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  if (base0) {
    const wf = base0.summary.pool.wfPooled, hc = base0.summary.pool.holdoutAfterPolicy;
    L.push(`| 0(기준) | ${wf.strategiesWithTrades} | ${wf.totalTrades} | ${f1(wf.avgWinRatePct)}% | ${f2(wf.avgProfitFactor)} | ${f3(wf.avgExpectancyR)}R | ${f1(wf.avgMddPct)}% | 0.17 | ${hc.totalTrades} | ${f1(hc.avgWinRatePct)}% | ${f2(hc.avgProfitFactor)} | ${f3(hc.avgExpectancyR)}R |`);
  }
  for (const r of loopRows) {
    L.push(`| ${r.loop} | ${r.wf.strategiesWithTrades} | ${r.wf.totalTrades} | ${f1(r.wf.avgWinRatePct)}% | ${f2(r.wf.avgProfitFactor)} | ${f3(r.wf.avgExpectancyR)}R | ${f1(r.wf.avgMddPct)}% | ${r.wf.medianMcP ?? '-'} | ${r.holdout.totalTrades} | ${f1(r.holdout.avgWinRatePct)}% | ${f2(r.holdout.avgProfitFactor)} | ${f3(r.holdout.avgExpectancyR)}R |`);
  }
  L.push('');
  L.push('※ 홀드아웃 승률이 WF OOS보다 낮은 이유: 홀드아웃 구간(2025-09~2026-12)은 KOSPI 고변동성 175일·하락 79일로 국면 스위치가 대부분을 현금 처리했고, 남은 상승일 중심은 US BULL 181일이다. 홀드아웃 원시 거래(스위치 전) 기준 승률은 36~40%로 더 낮다(스위치가 손실을 걸러냄).');
  L.push('');
  L.push('## 3. 4차 교차검증 → 게이트 강화 (레드팀 지적과 조치)');
  L.push('');
  L.push('- 두 모델 판정: **claude-opus-5-6 needs_fix(blocking 4) · gpt-6.3-astra needs_fix(blocking 5)** — 요지는 "홀드아웃 손실 전략이 ADOPT로 통과, 탐색 격자 포함 다중검정 q>0.05, MC p의 거래 간 의존성 미보정, 수익집중도 0% 표기, 비용 스트레스 0.10%p만 감소".');
  L.push('');
  L.push('| 지적(blocking) | 조치 | 코드·검증 |');
  L.push('|---|---|---|');
  L.push('| 홀드아웃(국면 스위치 후) 기대/ PF 하한이 없어 L4-O1(홀드아웃 -0.043R·PF 0.93)도 ADOPT | `HOLDOUT_EXPECTANCY_NONPOSITIVE`·`HOLDOUT_PF_LOW`(PF≥1.15) 하드 게이트 추가(표본≥8일 때) | `src/redteam.mjs`, `src/config.mjs` GATE |');
  L.push('| BH-FDR 가족에서 IS-WF 탐색 격자(1,720개)를 제외해 선택편향 미보정 | 1차 BH-FDR 가족 = **모든 테스트(SCAN 1,720 + 정식 후보 누적)** 로 변경. 정식 후보만의 q는 `fdrQFormalOnly`로 참고 병기 | `src/loop-eval.mjs` (N 62→1,807) |');
  L.push('| MC p가 iid 거래 부트스트랩이라 동시 진입·시장 충격 상관 미반영 (실측 WF MDD가 MC 95% MDD보다 나쁨) | **클러스터 부트스트랩**(같은 진입월 묶음 복원추출)으로 p 재산출. 예: L4-O1 p 0.0015(iid)→0.0132(cluster), L4-S5 0.0009→0.0140 | `src/montecarlo.mjs` clusterBy=entryMonth |');
  L.push('| "비용 2배 스트레스"인데 거래당 0.10%p만 차감(실제 1.5배) | 거래당 **+0.20%p**(슬리피지 0.10→0.20%/측)로 정정 | `src/loop-eval.mjs stressTrades` |');
  L.push('| 수익집중도가 전 후보 0%로 기록(`t.retPct` 오참조 버그) | `computeMetrics` 수익집중도 계산 수정 → PROFIT_CONCENTRATION 게이트 실동작 | `src/backtest.mjs` |');
  L.push('| 탐색 설정 수 표기 불일치(1,728 vs 1,720) | 정확한 수(격자 1,480 + 변이 240 = 1,720)로 통일 | `evolution-table.json` |');
  L.push('| "고승률" 주장 근거 부족 | 리포트·번들에서 고승률 주장을 철회하고 "손익분기 대비 +6~9%p·손익비 우위형"으로 정직 표기 | 본 리포트 §1·§6 |');
  L.push('');
  L.push('강화 전후: ADOPT 7 → **0** / HOLD 9 → 22(전 루프 합산) — “게이트를 통과시키려고 기준을 낮추지 않고, 레드팀 지적대로 높인 뒤 재판정”한 결과다.');
  L.push('');
  L.push('## 4. 최종 추천 전략 Top 10 — 전부 HOLD(관찰 전용, 실노출 0)');
  L.push('');
  L.push('| 순위 | 후보 ID | 이름 | 루프 | 구조(시장) | WF OOS 거래·승률·PF·기대R·MDD | 홀드아웃(스위치 후) 거래·승률·PF·기대R | MC p(클러스터) | FDR q | 등급·점수 |');
  L.push('|---:|---|---|---:|---|---|---|---:|---:|---|');
  top10.forEach((r, i) => {
    const wf = r.walkForward.afterPooled, hp = r.holdout.policy;
    L.push(`| ${i + 1} | ${r.strategyId} | ${r.name.slice(0, 28)} | ${r.loop} | ${r.family}(${r.market}) | ${wf.trades}·${f1(wf.winRatePct)}%·${f2(wf.profitFactor)}·${f3(wf.expectancyR)}R·${f1(wf.mddPct)}% | ${hp.trades}·${f1(hp.winRatePct)}%·${f2(hp.profitFactor)}·${f3(hp.expectancyR)}R | ${r.monteCarlo.pValue} | ${r.fdrQ} | ${r.grade}·${r.score} |`);
  });
  L.push('');
  L.push('### 4-1. Top 10 실전 적용 메모');
  L.push('');
  for (const r of top10) {
    const p = r.params || {};
    L.push(`- **${r.strategyId} ${r.name}** — ${r.thesis || ''}`);
    L.push(`  - 규칙: ${formatRule(p)}`);
    L.push(`  - 국면: ${MARKET_GATE.BULL}% 상승 · ${MARKET_GATE.SIDEWAYS}% 횡보 · ${MARKET_GATE.BEAR}% 하락 · ${MARKET_GATE.HIGH_VOLATILITY}% 고변동성(현금) × 전략 적합성. 차단 사유: ${(r.blockers || []).map((b) => `${b.code}${b.soft ? '(소프트)' : '(하드)'}`).join(', ') || '없음'}.`);
  }
  L.push('');
  L.push('### 4-2. 관찰 확장 후보(11~16위, 홀드아웃 강세 위주 포함)');
  L.push('');
  L.push('| 순위 | ID | 이름 | WF 거래·승률·PF·기대R | 홀드아웃 거래·승률·PF·기대R | MC p | FDR q |');
  L.push('|---:|---|---|---|---|---:|---:|');
  watch.forEach((r, i) => {
    const wf = r.walkForward.afterPooled, hp = r.holdout.policy;
    L.push(`| ${i + 11} | ${r.strategyId} | ${r.name.slice(0, 26)} | ${wf.trades}·${f1(wf.winRatePct)}%·${f2(wf.profitFactor)}·${f3(wf.expectancyR)}R | ${hp.trades}·${f1(hp.winRatePct)}%·${f2(hp.profitFactor)}·${f3(hp.expectancyR)}R | ${r.monteCarlo.pValue} | ${r.fdrQ} |`);
  });
  L.push('');
  L.push('## 5. 적용 파일 · 라이브 POST /api/strategies 안전성 조사');
  L.push('');
  L.push('- 번들: `strategy-lab/out/verified-strategies-bundle.json` (스키마 1.0.0, `status: HOLD`·`bundleTag: BEST_CHECKPOINT`·`exposureWeight: 0`, 10개 전략 + 관찰 6개 + `whatWouldBeNeededForAdopt`).');
  L.push('- 라이브 조사(읽기 전용): `GET /api/strategies` → storage.count **120**, bytes 474,778 / 25MiB (상한 무제한). `GET /api/auth/status` → `enabled:false, unlocked:true` (2026-12-27 20:xx KST).');
  L.push('- `POST /api/strategies` (v22.3): 본문 `{strategy, id?, duplicatePolicy?}`. **같은 id가 없으면 신규 추가(unshift), 있으면 그 항목만 교체, 기존 다른 항목은 삭제되지 않음**(보관함 무제한). id 형식 `^[A-Za-z0-9_-]{1,48}$`. `duplicatePolicy` 기본 `warn`(중복 경고만 반환), `rejectExact`면 같은 영상 중복 시 409. DO 락 + 낙관적 CAS(`withStateMutation`)로 동시 쓰기 보호.');
  L.push('- 결론: **신규 추가(비파괴)는 안전하게 가능**하지만 이번 작업에서는 라이브 쓰기를 한 번도 하지 않았다(브리프 안전선). 반영하려면 번들의 `strategies[].rule.signal` + `exit`을 `strategy{...}` 형식으로 변환해 `POST /api/strategies`(새 id 예: `evo-l2-o1` 등)로 추가하면 된다 — 사용자/메인 판단.');
  L.push('- 참고: `DELETE /api/strategies/:id`는 해당 id 1개만 제거(`list.filter(x=>x.id!==id)`), 응답 `{ok, deleted, id, count}`. 비GET은 보안 잠금(`auth enabled`) 시 JWT 인증 필요(현재 disabled).');
  L.push('');
  L.push('## 6. 보관함 정리(삭제 후보) — 유지 16개 / 삭제 권장 104개');
  L.push('');
  const cmPath = path.join(OUT, 'cleanup-manifest-2026-12-27.json');
  let cm = null;
  try { cm = JSON.parse(await readFile(cmPath, 'utf8')); } catch { /* none */ }
  if (cm) {
    const s = cm.summary;
    L.push(`- 매니페스트: \`strategy-lab/out/cleanup-manifest-2026-12-27.json\` · 백업: \`${cm.backupSnapshotPath}\` (sha256 \`${cm.backupSnapshotSha256}\`)`);
    L.push(`- **유지 ${s.keepCount}개**(HOLD 고유 대표 ${s.keepHold} + 고유 규칙 보존(격리) ${s.keepUniqueQuarantine}) / **삭제 권장 ${s.deleteCount}개**`);
    L.push(`- 사유: \`DUPLICATE_EXACT\` ${s.duplicateCount} — 120개가 **고유 거래열 16개**로 붕괴(같은 신호·같은 체결). 살아있는 신호가 없던 죽은 신호(RSI 밴드 붕괴 등) ${s.deadSignalCount}개, 격리 ${s.quarantineCount}개.`);
    L.push('- 대표 예시:');
    for (const g of cm.groupSummary.slice().sort((a, b) => b.groupSize - a.groupSize).slice(0, 5)) {
      L.push(`  - \`${g.representativeId}\` 「${g.representativeName}」(${g.status}) 그룹 **${g.groupSize}개** — 유지 1 + 삭제 권장 ${g.deleteCount}`);
    }
    L.push('- 삭제 실행은 **하지 않았다**(되돌릴 수 없는 작업·사용자 승인 필요). 검토·실행 도구: `strategy-lab/scripts/cleanup-apply.mjs` — 기본이 dry-run(목록·개수만 출력), `--apply --confirm DELETE-${s.deleteCount}` 일 때만 GET으로 최신 목록 재확인 후 `DELETE /api/strategies/:id` 순차 호출. 백업 파일이 없으면 실행을 거부한다.');
    L.push('- API 스펙: `DELETE https://yt-strategy-extractor.luxrank.workers.dev/api/strategies/:id` (id `[A-Za-z0-9_-]{1,48}`) · 목록 `GET /api/strategies`.');
  } else {
    L.push('- (cleanup-manifest 없음)');
  }
  L.push('');
  L.push('## 7. 정직성 · 해석 주의');
  L.push('');
  L.push('- **ADOPT 0개** — 이번 루프에서 실전 노출 가능한 전략은 없다. 번들의 모든 전략은 HOLD(관찰 전용·실노출 가중치 0).');
  L.push('- 최종 승률 49~53%는 "고승률"이라 부르기 어렵다(손익분기 40~44% 대비 +6~9%p). 레드팀(두 모델)도 고승률 주장을 기각했다.');
  L.push('- 홀드아웃(2025-09~2026-12)은 1~3차 루프에서 지표 요약이 설계 피드백에 전달됐다(Opus 경고) → 4차 이후 후보에게는 완전한 미개봉 표본이 아니다. 홀드아웃은 선택에 쓰지 않았지만(새 후보의 홀드아웃은 평가 시에만 계산), 완전 독립 확증은 신규 기간·페이퍼 트레이딩으로 해야 한다.');
  L.push('- 생존편향: 유니버스 37종목은 2026-12 시점 대형주 기준(시점별 편입 이력 없음). 분봉·단타는 일봉 프록시. 슬리피지·유동성 가정은 명시된 고정 비용 모델.');
  L.push('- 클러스터 부트스트랩(진입월)도 월 간 독립을 가정한다. 실제 시장은 월 간 상관이 있어 p는 여전히 낙관적일 수 있다.');
  L.push('- 모든 테스트 수(탐색 격자 1,720 + 정식 후보 누적 87 = 1,807)를 BH-FDR 가족에 포함했다. 이 조건에서 q≤0.05는 클러스터 p≲1e-5를 요구한다.');
  L.push('');
  L.push('## 8. 산출물');
  L.push('');
  L.push('- `strategy-lab/out/verified-strategies-bundle.json` — 최종 번들(HOLD/BEST_CHECKPOINT)');
  L.push('- `strategy-lab/out/evolution-loop-report-2026-12-27.md` — 이 리포트');
  L.push('- `strategy-lab/out/cleanup-manifest-2026-12-27.json` · `strategy-lab/out/backups/strategies-snapshot-2026-12-27.json` — 보관함 정리 매니페스트·백업');
  L.push('- `strategy-lab/out/checkpoints/loop_0.json` ~ `loop_6.json` · `evolution-table.json` · `loop_N.summary.log` · `verification-loop4-prehardening.json` · `scan_4.json` · `grid_4.json` · `evaluated-history.json`');
  L.push('- `strategy-lab/out/candidates/loop_1.json` ~ `loop_6.json` (+ `.raw.json` Arena 원문)');
  L.push('- `strategy-lab/out/baseline-2026-12-27/` — 기존 120개·11종목·3년 기준점 산출물 보존본');
  L.push('');
  await writeFile(path.join(OUT, 'evolution-loop-report-2026-12-27.md'), L.join('\n') + '\n');

  console.log(JSON.stringify({ bundle: path.join(OUT, 'verified-strategies-bundle.json'), strategies: bundle.strategies.length, watchlist: bundle.observationWatchlist.length, report: path.join(OUT, 'evolution-loop-report-2026-12-27.md'), reportChars: L.join('\n').length, totals: tableDoc.totals, arena: tableDoc.arena }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
