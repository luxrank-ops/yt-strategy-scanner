// strategy-lab/src/arena-fresh.mjs — Arena 상위모델 1차 설계 + 2차 레드팀 (신규 가설 3~5개, 2026-12-29)
// - 키: 환경변수 ARENA_API_KEY (Vault 주입, 값 절대 출력·기록 금지)
// - 이번 작업 예산 상한 $1.00 (run-scoped: run_id='arena-fresh-2026-12-29' 의 누적만 계산).
//   ledger.jsonl 에는 누적액이 이어지므로 budgetScope='run' · budgetUsd=1.00 을 쓴다.
// - 모드:
//     design  : claude-opus-5-6 1회 — 기존 1,819 테스트와 경제적 메커니즘이 다른 신규 가설 3~5개 설계
//     redteam : gpt-6.3-astra 1회 — 상위 1~2개 실측 결과의 통계·룩어헤드·생존편향·비용·실계좌 적합성 감사
// 사용:
//   ARENA_API_KEY="$ARENA_API_KEY" node src/arena-fresh.mjs --mode design
//   ARENA_API_KEY="$ARENA_API_KEY" node src/arena-fresh.mjs --mode redteam
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callArena, parseJsonLoose, readLedger, CreditsExhaustedError, BudgetExceededError } from './arena.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LAB_ROOT = path.resolve(HERE, '..');
export const RUN_ID = 'arena-fresh-2026-12-29';
export const ARENA_RUN_CAP_USD = 1.0;

const SYSTEM = '당신은 기관 퀀트 리서처·백테스트 레드팀이다. 룩어헤드·생존편향·체결 가정·과최적화·다중검정을 냉정하게 감사하며, 칭찬보다 결함과 반증을 먼저 적는다. 반드시 JSON 객체 하나만 출력한다.';

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith('--')) continue;
    const k = a.slice(2); const n = argv[i + 1];
    if (n === undefined || n.startsWith('--')) out[k] = true; else { out[k] = n; i++; }
  }
  return out;
}

async function loadBudget(ledgerPath) {
  const bPath = path.join(LAB_ROOT, 'out', 'arena', 'arena-fresh-budget.json');
  let doc = null;
  try { doc = JSON.parse(await readFile(bPath, 'utf8')); } catch { doc = null; }
  if (!doc) {
    const ledger = await readLedger(ledgerPath);
    doc = {
      runId: RUN_ID, startLedgerTotalUsd: ledger.totalCostUsd, startLedgerCalls: ledger.count,
      capUsd: ARENA_RUN_CAP_USD, budgetScope: 'run', createdAt: new Date().toISOString(),
    };
    await mkdir(path.dirname(bPath), { recursive: true });
    await writeFile(bPath, JSON.stringify(doc, null, 1));
  }
  return doc;
}

export const DESIGN_SEMANTICS = {
  universe: '37종목 고정 유니버스: KR 27(대형주+KOSDAQ 성장주), US 10(메가캡). 일봉 OHLCV 5년(2021-12-24~2026-12-24, 약 1,250봉). 벤치마크 ^KS11, ^KQ11, ^GSPC. 주봉은 일봉을 리샘플해 계산.',
  noData: '펀더멘털(재무·이익·배당·PBR)·시가총액·PIT 유니버스·공매도·옵션·분봉 데이터 없음. 가격·거래량·달력·벤치마크만 사용.',
  execution: '롱 온리, 종목당 단일 포지션(순차·중복 보유 불가). 신호는 i봉 종가까지 정보 → i+1봉 시가 체결. 손절은 장중 터치(보수적; 같은 봉 손절·청산 동시면 손절 먼저, 갭은 시가). 청산 신호는 j봉 종가 판정 → j+1 시가 체결. 부분익절 없음(전량). 보유 중 창 끝은 그날 종가 청산(END_OF_WINDOW).',
  primitives: 'open/high/low/close/volume, SMA/EMA(임의 N), ROC(N), 실현변동성(일간수익률 표준편차 N일), ATR14, 거래량비(vol/평균거래량), 전 유니버스 37종목 교차단면 백분위 순위(기준일 이하 마지막 봉), 벤치마크 종가>SMA200, 벤치마크 실현변동성 직전 252일 백분위, 52주 고저, 달력 월말(거래소 달력 기준).',
  riskUnit: 'R 정규화(기대R): 규칙 손절폭=1R, 또는 신호일 ATR14%=1R, 또는 월간보유 무손절 ATR14%×√21=1R.',
  costs: 'KR 왕복 0.41%, US 0.23%. 비용 스트레스는 슬리피지 2배(거래당 +0.20%p).',
  evaluation: '워밍업 200봉 후 IS 70%(2022-10~2025-09) / 최종 홀드아웃 30%(2025-09~2026-12), IS 내부 확장 WF 3블록(고정 규칙 재적용). 진입월 클러스터 부트스트랩 MC 10,000회. 게이트(v1.1): WF OOS 거래≥8·전체≥24, 기대R>0, PF≥1.15, MC p≤0.05(소프트 0.05~0.20), 양(+)폴드≥50%, 비용스트레스 PF>1, 홀드아웃(스위치 후) 거래≥8이면 기대R>0·PF≥1.15, 단일거래 이익기여≤40%, BH-FDR q≤0.05(누적 가족 1,819+신규). 시장국면 스위치(BEAR·고변동 0% 노출, SIDEWAYS 75%, BULL 100% × train 거래로 판정한 전략 적합성)가 WF·홀드아웃에 적용됨.',
};

export function buildDesignPrompt({ baselineTop10, canonRows }) {
  const lines = [];
  lines.push('너는 기관 퀀트 리서처·백테스트 레드팀이다. 임무: 기존 1,819개 테스트와 "경제적 메커니즘이 다른" 신규 매매 가설 3~5개를 설계하라. 출력은 JSON 객체 하나만.');
  lines.push('');
  lines.push('## 왜 새 설계가 필요한가 (기존 1,819 테스트 = ADOPT 0·전부 HOLD/격리)');
  lines.push('- 기존 탐색 격자·변이 1,720 + 정식 후보 87: 8개 단기 기술적 패턴 계열(TREND_PULLBACK, MACD_CROSS, BB_REVERSION, DONCHIAN_BREAKOUT, RSI_REVERSAL, SQUEEZE_BREAKOUT, MOMENTUM_52W, ENSEMBLE). 고정 손절 2.5~7%, 목표 RR 1.5~4, 최대보유 10~40일, RSI·거래량·ADX 필터 조합.');
  lines.push('- 문헌 정통 원형 12개: Dual Momentum(GEM), Volatility Breakout(Williams), Connors RSI-2, Turtle System 2, Faber 10-month, TSMOM, IBS, TTM Squeeze, Minervini Trend Template+Pivot, Connors Double-7, ADX Pullback, Regime Ensemble.');
  lines.push('- 최선 HOLD(동일 게이트 실측): 아래 JSON. 전부 BH-FDR q>0.05(소프트)로 HOLD, 실노출 0. 고승률 계열(RSI-2·Double-7·IBS)도 PF 1.4~1.46에 그침. 장기 보유형(CQ05/CQ06)은 PF가 높지만 WF 블록말 강제청산 의존·MDD -51%.');
  lines.push('');
  lines.push('## 데이터·엔진 제약 (반드시 준수)');
  lines.push(JSON.stringify(DESIGN_SEMANTICS));
  lines.push('');
  lines.push('## 기존 기준선 (게이트 v1.1 실측, 전부 HOLD)');
  lines.push(JSON.stringify({ top10: baselineTop10, canon: canonRows }));
  lines.push('');
  lines.push('## 설계 요구사항');
  lines.push('1. 3~5개. 각각 서로 다른 경제적 메커니즘(위험 프리미엄 원천)이어야 하고, 기존 1,819 테스트와 기계적 규칙이 실질적으로 달라야 한다. 축 예시(이 예시에 갇히지 말 것): 저변동성 이상, 잔차 모멘텀(시장 베타 조정), 횡단면 상대강도 로테이션, 계절성·턴오브먼스(월말/월초·요일), 변동성 타깃팅·방어적 국면전환, 거래량/유동성·턴오버, 장기추세+단기반전 시간축 분해, 주봉 기반, 52주 고점 근접(앵커링).');
  lines.push('2. 모든 조건은 위 프리미티브(일봉 OHLCV·벤치마크·달력)만으로 계산 가능해야 한다. "강한 추세" 같은 모호한 표현 금지 — 숫자와 지표·부등호로 정확히. 진입·청산·손절·순위·리밸런스 빈도를 모두 명시.');
  lines.push('3. 파라미터는 문헌 대표값·라운드 넘버로 고정(이 데이터로 최적화 금지, 5개 초과 금지).');
  lines.push('4. 표본이 너무 적은 설계(연 10건 미만), 기존 패턴의 이름만 바꾼 설계, 과도한 조건 조합은 피하라.');
  lines.push('5. 정직하게: 이 데이터(37종목·5년·생존편향 유니버스·롱온리)에서 기대가 낮을 설계라면 그 이유도 적어라.');
  lines.push('');
  lines.push('## 출력 (JSON 객체 하나, 코드블록 금지, 문장 간결):');
  lines.push('{"candidates":[{"id":"FR-01","name_kr":"...","mechanism":"low_vol|residual_momentum|cross_sectional_rotation|seasonality|vol_target_regime|volume_liquidity|timeframe_decomposition|other","thesis":"경제적 근거 2문장","source":"문헌(저자 연도) 또는 자체 합성","signalType":"FRESH_<UPPER_SNAKE>","market":"ALL|KR|US","rebalance":"daily|month_end|week_end","entry":["기계적으로 정확한 조건1(프리미티브·숫자 명시)","조건2"],"ranking":"교차단면 순위 조건(없으면 빈 문자열)","exit":["청산 조건1","..."],"maxHoldDays":0,"stop":{"mode":"none|pct|atr|signal_low","value":0},"riskUnit":"stop|atr1|atr21","params":{"...":"고정 숫자"},"expectedTradesPerYear":20,"distinctness":"기존 1,819 테스트와 무엇이 다른가 1문장","falsifiablePrediction":"어떤 결과면 가설 기각인지 1문장","limitations":"1문장"}],"why_these":"3문장","commonTraps":["주의 3~4개"],"expectedBestId":"FR-01"}');
  return lines.join('\n');
}

function compactResult(r) {
  return {
    id: r.id, name: r.name, status: r.status, grade: r.grade, score: r.score,
    IS: r.is ? { n: r.is.trades, wr: r.is.winRatePct, pf: r.is.profitFactor, expR: r.is.expectancyR } : null,
    wfOos: r.wfOos ? { n: r.wfOos.trades, wr: r.wfOos.winRatePct, pf: r.wfOos.profitFactor, expR: r.wfOos.expectancyR, mdd: r.wfOos.mddPct, avgHold: r.wfOos.avgHoldDays, avgWin: r.wfOos.avgWinPct, avgLoss: r.wfOos.avgLossPct, conc: r.wfOos.profitConcentrationPct, maxSym: r.wfOos.maxSymbolSharePct, exitReasons: r.wfOos.exitReasons } : null,
    wfStressPf: r.wfStress?.profitFactor ?? null,
    wfFolds: r.wfSummary ? { positive: r.wfSummary.positiveFolds, folds: r.wfSummary.folds, worst: r.wfSummary.worstExpectancyR } : null,
    holdoutPolicy: r.holdoutPolicy ? { n: r.holdoutPolicy.trades, wr: r.holdoutPolicy.winRatePct, pf: r.holdoutPolicy.profitFactor, expR: r.holdoutPolicy.expectancyR } : null,
    holdoutRaw: r.holdoutRaw ? { n: r.holdoutRaw.trades, wr: r.holdoutRaw.winRatePct, pf: r.holdoutRaw.profitFactor, expR: r.holdoutRaw.expectancyR } : null,
    monteCarlo: r.monteCarlo ? { runs: r.monteCarlo.runs, clusters: r.monteCarlo.clusters, p: r.monteCarlo.pValue, pIid: r.monteCarlo.pValueIid, p5Exp: r.monteCarlo.p5ExpectancyPct, probPFlt1: r.monteCarlo.probPFlt1 } : null,
    fdrQ: r.fdrQ ?? null, fdrQLocal: r.fdrQLocalLoop ?? null,
    blockers: (r.blockers || []).map((b) => `${b.soft ? 'SOFT' : 'HARD'}:${b.code}`),
  };
}

function pickMtm(m) {
  if (!m) return null;
  return { totalReturnPct: m.totalReturnPct, cagrPct: m.cagrPct, annVolPct: m.annVolPct, sharpe: m.sharpe, mddPct: m.mddPct, avgExposurePct: m.avgExposurePct, maxConcurrent: m.maxConcurrent, daysInMarketPct: m.daysInMarketPct };
}

function compactMtmAudit(doc) {
  if (!doc || !Array.isArray(doc.perStrategy)) return null;
  return {
    note: doc.method?.dailyMtm,
    window: doc.method?.window,
    perStrategy: doc.perStrategy.map((r) => ({
      id: r.id,
      wfFoldReconstruction: { n: r.wfReconstruction.trades, wr: r.wfReconstruction.winRatePct, pf: r.wfReconstruction.profitFactor, expR: r.wfReconstruction.expectancyR, mdd: r.wfReconstruction.mddPct, ret: r.wfReconstruction.totalReturnPct },
      eowContinuation: {
        nEow: r.eowAudit.nEowPolicyTrades, shareOfPolicyTradesPct: r.eowAudit.shareOfPolicyTradesPct,
        forced: r.eowAudit.forced, natural: r.eowAudit.natural, deltaNaturalMinusForcedMeanRetPct: r.eowAudit.deltaNaturalMinusForcedMeanRetPct,
        extendedAudit: { n: r.eowAudit.extendedAudit.trades, wr: r.eowAudit.extendedAudit.winRatePct, pf: r.eowAudit.extendedAudit.profitFactor, expR: r.eowAudit.extendedAudit.expectancyR, mdd: r.eowAudit.extendedAudit.mddPct, ret: r.eowAudit.extendedAudit.totalReturnPct },
      },
      continuousNoFoldReset: {
        raw: { n: r.continuous.raw.trades, wr: r.continuous.raw.winRatePct, pf: r.continuous.raw.profitFactor, expR: r.continuous.raw.expectancyR, mdd: r.continuous.raw.mddPct, ret: r.continuous.raw.totalReturnPct },
        policy: { n: r.continuous.policy.trades, wr: r.continuous.policy.winRatePct, pf: r.continuous.policy.profitFactor, expR: r.continuous.policy.expectancyR, mdd: r.continuous.policy.mddPct, ret: r.continuous.policy.totalReturnPct, excludedByRegime: r.continuous.policy.excludedByRegime, scaledByRegime: r.continuous.policy.scaledByRegime },
      },
      dailyMtm: { policyCap20: pickMtm(r.mtm.policyCap20), policyEqFull: pickMtm(r.mtm.policyEqFull), rawCap20: pickMtm(r.mtm.rawCap20) },
      holdout: { policy: { n: r.holdout.policy.trades, pf: r.holdout.policy.profitFactor, expR: r.holdout.policy.expectancyR, mdd: r.holdout.policy.mddPct, ret: r.holdout.policy.totalReturnPct }, mtmPolicyCap20: pickMtm(r.holdout.mtmPolicyCap20), mtmPolicyEqFull: pickMtm(r.holdout.mtmPolicyEqFull) },
    })),
  };
}

export function buildRedteamPrompt({ resultsDoc, reportExcerpt, mtmAudit }) {
  const rows = (resultsDoc.freshResults || []).map(compactResult);
  const lines = [];
  lines.push('너는 독립 교차검증자(레드팀)다. 아래는 "기존 1,819 테스트와 경제적 메커니즘이 다른 신규 매매 가설"을 전략 실험실 강화 게이트(v1.1)에 동일 조건(37종목×5년 일봉·동일 비용·WF 3블록·홀드아웃 30%·진입월 클러스터 부트스트랩 MC 10,000회·BH-FDR 가족 N=1,819+신규)으로 실측한 결과다.');
  lines.push('임무: (1) 상위 1~2개 결과의 통계적 타당성(표본·MC·FDR·과최적화), (2) 룩어헤드·생존편향·체결 가정(익일 시가·손절 순서)의 결함, (3) 비용 스트레스·실계좌 적합성(유동성·노출·동시보유), (4) ADOPT 가능 후보가 있는지, (5) 없다면 최선 후보와 다음 단계를 냉정하게 판정하라.');
  lines.push('주의: 이번 실측은 규칙 파라미터를 이 데이터로 최적화하지 않았다(문헌 대표값/설계 고정). 단, 유니버스 37종목은 2026-12 시점 대형주(생존편향)이며 PIT 유니버스가 아니다. 모든 후보 ALL은 KR 왕복비용 0.41% 적용.');
  lines.push('blocking(실질 결함)이 하나라도 있으면 verdict="needs_fix", 없으면 "ok". 출력은 짧게: blocking 최대 5개·warnings 최대 5개·beatsBaseline 최대 2개, 각 25단어 이내. focus 답은 각 120단어 이내·구체적으로.');
  lines.push('');
  lines.push('## 신규 가설 실측 결과');
  lines.push(JSON.stringify(rows));
  lines.push('');
  lines.push('## 보강 감사(신규 후보별 국면 스위치 전 raw WF·END_OF_WINDOW 제외·동시보유)');
  lines.push(JSON.stringify(resultsDoc.corroboration || null));
  lines.push('');
  lines.push('## 일별 시가평가(MTM)·EOW 연장 보강 감사 (신규 src/mtm-eval.mjs — 폴드 경계 강제청산 제거)');
  lines.push(JSON.stringify(compactMtmAudit(mtmAudit)));
  lines.push('');
  lines.push('## 기존 최선 기준선 (동일 조건·10,000회 MC 재평가)');
  lines.push(JSON.stringify(resultsDoc.baselineRerun || null));
  lines.push('');
  lines.push('## 보고서 요약 (발췌)');
  lines.push(String(reportExcerpt || '').slice(0, 6000));
  lines.push('');
  lines.push('## 집중 질문 3개 (반드시 각각 답하라 — 숫자와 조건으로 구체적으로)');
  lines.push('1) END_OF_WINDOW 의존 해결을 위한 일별 시가평가 설계: 현재 WF 3폴드가 폴드 경계에서 열린 포지션을 그날 종가로 강제청산(END_OF_WINDOW)하고, EOW 제외 시 PF가 FR-01 1.11·FR-04 1.05로 붕괴한다. 위 MTM 감사(연속 시뮬레이션+일별 평가손익)를 포함해, 폴드 리셋 없는 정직한 평가 설계(일별 평가손익 계산, 동시보유 가중·노출 상한, 비용 귀속, 폴드/구간 경계 처리, 보고 지표)를 구체화하고 이 감사 설계의 결함이 있으면 지적하라.');
  lines.push('2) BH-FDR 누적 가족(N=1,824) 하의 정당한 검증 경로: 10,000회 MC 최소 p=1e-4 → q 하한 0.1824라 q≤0.05 통과는 구조적으로 불가(p≤2.74e-5 필요). 규칙 완화 없이 실전으로 가는 정직한 경로(전진 관찰·페이퍼 원장)는 무엇인가 — 최소 표본·기간·판정 기준, 사전 등록 항목, 새 가족(family) 정의가 정당한 조건과 남는 함정을 적어라.');
  lines.push('3) 실전 투입 전 최우선 1~2개 후보 판정: FR-01(98.4) vs FR-04(90.5) vs FR-02(87.6) — MTM·연속 시뮬레이션 결과까지 반영해 먼저 페이퍼 전진 관찰에 올릴 1순위·2순위와 근거(생존편향·표본·EOW 의존·동시보유·회전율·등가중 B&H 대비)를 판정하고, 실전 자본 투입 전 반드시 통과해야 할 조건을 적어라.');
  lines.push('');
  lines.push('## 출력 — JSON 객체 하나만(코드블록 금지):');
  lines.push('{"verdict":"ok|needs_fix","blocking":[{"id":"FR-..|전체","area":"lookahead|survivorship|execution|statistics|cost|fdr|fit","finding":"...","fix":"..."}],"warnings":["..."],"bestCandidateId":"FR-..","beatsBaseline":[{"id":"FR-..","vs":"L2-O1|CQ09|CQ03|L5-O5","why":"...","caveat":"..."}],"adoptCount":0,"recommendedStatus":"HOLD|QUARANTINE|ADOPT","summary":"한 줄","whatWouldChangeVerdict":"...","focus":{"dailyMtmDesign":"...","dailyMtmAuditCritique":"...","fdrValidationPath":"...","paperRanking":["FR-..","FR-.."],"paperPick1Reason":"...","gatesBeforeLive":["...","..."]}}');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'design');
  const ledgerPath = args['arena-ledger'] || path.join(LAB_ROOT, 'ledger.jsonl');
  const outDir = path.join(LAB_ROOT, 'out', 'arena');
  const budget = await loadBudget(ledgerPath);
  if (!process.env.ARENA_API_KEY) throw new Error('ARENA_API_KEY 환경변수가 없습니다');
  const ledger = await readLedger(ledgerPath);
  const spentBefore = +(ledger.calls || []).filter((e) => e && e.run_id === RUN_ID).reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6);
  if (spentBefore >= ARENA_RUN_CAP_USD) throw new BudgetExceededError(`이번 작업 Arena 상한 도달: 누적 $${spentBefore.toFixed(4)} ≥ 상한 $${ARENA_RUN_CAP_USD.toFixed(2)}`);

  let prompt, model, maxTokens, outName, tag;
  if (mode === 'design') {
    let baselineTop10 = [];
    try {
      const b = JSON.parse(await readFile(path.join(LAB_ROOT, 'out', 'verified-strategies-bundle.json'), 'utf8'));
      baselineTop10 = (b.strategies || []).slice(0, 6).map((s) => ({ id: s.id, name: s.name, score: s.score, grade: s.grade, wf: s.metrics?.wfOos ? { n: s.metrics.wfOos.trades, pf: s.metrics.wfOos.profitFactor, expR: s.metrics.wfOos.expectancyR, mdd: s.metrics.wfOos.mddPct } : null, ho: s.metrics?.holdoutPolicy ? { n: s.metrics.holdoutPolicy.trades, pf: s.metrics.holdoutPolicy.profitFactor, expR: s.metrics.holdoutPolicy.expectancyR } : null }));
    } catch { /* ignore */ }
    let canonRows = [];
    try {
      const q = JSON.parse(await readFile(path.join(LAB_ROOT, 'out', 'quant-canon-results.json'), 'utf8'));
      canonRows = (q.canonResults || []).map((r) => ({ id: r.id, name: r.name, status: r.status, score: r.score, wf: r.wfOos ? { n: r.wfOos.trades, pf: r.wfOos.profitFactor, expR: r.wfOos.expectancyR, mdd: r.wfOos.mddPct } : null, ho: r.holdoutPolicy ? { n: r.holdoutPolicy.trades, pf: r.holdoutPolicy.profitFactor } : null, mcP: r.monteCarlo?.pValue, fdrQ: r.fdrQ }));
    } catch { /* ignore */ }
    prompt = buildDesignPrompt({ baselineTop10, canonRows });
    model = args.model || 'claude-opus-5-6';
    maxTokens = Number(args['max-tokens'] || 3600);
    outName = 'arena-fresh-design'; tag = 'arena-fresh-design';
  } else if (mode === 'redteam') {
    const resultsDoc = JSON.parse(await readFile(args.results || path.join(LAB_ROOT, 'out', 'arena-fresh-results.json'), 'utf8'));
    let reportExcerpt = '';
    try { reportExcerpt = await readFile(args.report || path.join(LAB_ROOT, 'out', 'arena-fresh-report-2026-12-29.md'), 'utf8'); } catch { /* ignore */ }
    let mtmAudit = null;
    try { mtmAudit = JSON.parse(await readFile(args.mtm || path.join(LAB_ROOT, 'out', 'mtm-audit.json'), 'utf8')); } catch { /* ignore */ }
    prompt = buildRedteamPrompt({ resultsDoc, reportExcerpt, mtmAudit });
    model = args.model || 'gpt-6.3-astra';
    maxTokens = Number(args['max-tokens'] || 2400);
    outName = args['out-name'] || 'arena-fresh-redteam'; tag = 'arena-fresh-redteam';
  } else throw new Error(`unknown mode ${mode}`);

  let res;
  try {
    res = await callArena({
      model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
      maxTokens, tag, runId: RUN_ID, ledgerPath, budgetUsd: ARENA_RUN_CAP_USD, budgetScope: 'run',
    });
  } catch (e) {
    const kind = e instanceof CreditsExhaustedError ? 'CREDITS_EXHAUSTED' : e instanceof BudgetExceededError ? 'BUDGET_EXCEEDED' : 'ERROR';
    const doc = { mode, generatedAt: new Date().toISOString(), runId: RUN_ID, model, promptChars: prompt.length, error: String(e.message || e).slice(0, 400), errorKind: kind };
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, `${outName}.json`), JSON.stringify(doc, null, 1));
    console.log(JSON.stringify(doc, null, 1));
    process.exitCode = 1; return;
  }
  let parsed = null, parseError = null;
  try { parsed = parseJsonLoose(res.content); } catch (e) { parseError = String(e.message || e); }
  const after = await readLedger(ledgerPath);
  const spentNow = +(after.calls || []).filter((e) => e && e.run_id === RUN_ID).reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(6);
  const doc = {
    mode, generatedAt: new Date().toISOString(), runId: RUN_ID, model, returnedModel: res.model, finishReason: res.finishReason,
    promptChars: prompt.length, costUsd: res.cost, runSpentUsd: spentNow, capUsd: ARENA_RUN_CAP_USD,
    usage: res.usage, parsed, parseError,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, `${outName}.json`), JSON.stringify(doc, null, 1));
  await writeFile(path.join(outDir, `${outName}.raw.json`), JSON.stringify({ model, raw: res.content, usage: res.usage }, null, 1));
  console.log(JSON.stringify({ mode, out: path.join(outDir, `${outName}.json`), model, finishReason: res.finishReason, costUsd: res.cost, runSpentUsd: spentNow, capUsd: ARENA_RUN_CAP_USD, parsedKeys: parsed ? Object.keys(parsed) : null, parseError, contentChars: (res.content || '').length }, null, 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
