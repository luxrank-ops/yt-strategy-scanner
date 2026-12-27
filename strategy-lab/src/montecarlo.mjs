// strategy-lab/src/montecarlo.mjs — ② 몬테카를로 1,000회 레드팀 게이트
// "운빨(우연)·과최적화" 전략을 자동 탈락시키는 목적.
//  - 거래 수익률을 복원추출(부트스트랩) 1,000회
//  - 매 거래에 랜덤 추가 슬리피지 U(0, extraSlippageMaxPct%) 차감
//  - 거래 순서를 무작위 셔플해 최대낙폭(MDD) 분포를 추정
//  - pValue = P(기댓값 ≤ 0). pValue ≤ 0.05 이고 5백분위 기댓값 > 0 이어야 통과.
import { MC_DEFAULTS } from './config.mjs';

/** 결정론적 PRNG (mulberry32) */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  const v = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  return v;
}

function runStats(rets, weight) {
  let sumWin = 0, sumLoss = 0, wins = 0;
  let eq = 1, peak = 1, mdd = 0;
  for (const r of rets) {
    if (r > 0) { sumWin += r; wins++; } else sumLoss += r;
    eq *= 1 + weight * (r / 100);
    peak = Math.max(peak, eq);
    mdd = Math.min(mdd, eq / peak - 1);
  }
  const n = rets.length;
  const exp = rets.reduce((a, b) => a + b, 0) / n;
  const pf = sumLoss < 0 ? sumWin / Math.abs(sumLoss) : (sumWin > 0 ? 99 : 0);
  return { exp, pf, mdd, winRate: (wins / n) * 100, finalEq: eq };
}

/**
 * @param {Array} trades 거래 목록(retPct 사용)
 * @param {object} opts {runs, seed, extraSlippageMaxPct, positionWeight}
 */
export function monteCarloGate(trades, opts = {}) {
  const cfg = { ...MC_DEFAULTS, ...opts };
  const rets = (trades || []).map((t) => Number(t.retPct)).filter(Number.isFinite);
  const n = rets.length;
  if (n < 2) {
    return {
      runs: cfg.runs, seed: cfg.seed, trades: n, valid: false, pass: false,
      pValue: 1, probPFlt1: 1, p5ExpectancyPct: 0, p50ExpectancyPct: 0, p95ExpectancyPct: 0,
      p50ProfitFactor: 0, p5ProfitFactor: 0, mddP95Pct: 0, luckRiskPct: 100,
      observed: n ? runStats(rets, cfg.positionWeight) : null,
      reason: '표본 2건 미만 — 몬테카를로 불가',
    };
  }
  const rand = mulberry32(cfg.seed);
  const exps = [], pfs = [], mdds = [], eqs = [], wrs = [];
  for (let r = 0; r < cfg.runs; r++) {
    const sample = new Array(n);
    for (let k = 0; k < n; k++) {
      const pick = rets[Math.floor(rand() * n)];
      const extraSlip = rand() * cfg.extraSlippageMaxPct;
      sample[k] = pick - extraSlip;
    }
    // 피셔-예이츠 셔플(낙폭 순서 무작위화)
    for (let k = n - 1; k > 0; k--) {
      const j = Math.floor(rand() * (k + 1));
      [sample[k], sample[j]] = [sample[j], sample[k]];
    }
    const st = runStats(sample, cfg.positionWeight);
    exps.push(st.exp); pfs.push(st.pf); mdds.push(st.mdd * 100); eqs.push((st.finalEq - 1) * 100); wrs.push(st.winRate);
  }
  const sort = (a) => a.slice().sort((x, y) => x - y);
  const sExp = sort(exps), sPf = sort(pfs), sMdd = sort(mdds), sEq = sort(eqs), sWr = sort(wrs);
  const pValue = exps.filter((e) => e <= 0).length / cfg.runs;
  const probPFlt1 = pfs.filter((p) => p < 1).length / cfg.runs;
  const p5Exp = quantile(sExp, 0.05), p50Exp = quantile(sExp, 0.5), p95Exp = quantile(sExp, 0.95);
  const p5Pf = quantile(sPf, 0.05), p50Pf = quantile(sPf, 0.5);
  const mddP95 = quantile(sMdd, 0.05); // MDD는 음수 → 5% 분위가 더 나쁜 값
  const observed = runStats(rets, cfg.positionWeight);
  const pass = pValue <= 0.05 && p5Exp > 0 && probPFlt1 <= 0.10;

  return {
    runs: cfg.runs, seed: cfg.seed, trades: n, valid: true, pass,
    pValue: +pValue.toFixed(4),
    probPFlt1: +probPFlt1.toFixed(4),
    luckRiskPct: +(pValue * 100).toFixed(1),
    p5ExpectancyPct: +p5Exp.toFixed(3), p50ExpectancyPct: +p50Exp.toFixed(3), p95ExpectancyPct: +p95Exp.toFixed(3),
    p5ProfitFactor: +Math.min(99, p5Pf).toFixed(2), p50ProfitFactor: +Math.min(99, p50Pf).toFixed(2),
    p50WinRatePct: +quantile(sWr, 0.5).toFixed(1),
    mddP95Pct: +mddP95.toFixed(2),
    p5FinalReturnPct: +quantile(sEq, 0.05).toFixed(2), p50FinalReturnPct: +quantile(sEq, 0.5).toFixed(2), p95FinalReturnPct: +quantile(sEq, 0.95).toFixed(2),
    observed: {
      expectancyPct: +observed.exp.toFixed(3), profitFactor: +Math.min(99, observed.pf).toFixed(2),
      mddPct: +(observed.mdd * 100).toFixed(2), winRatePct: +observed.winRate.toFixed(1), finalReturnPct: +((observed.finalEq - 1) * 100).toFixed(2),
    },
    thresholds: { maxPValue: 0.05, maxProbPFlt1: 0.10, extraSlippageMaxPct: cfg.extraSlippageMaxPct, positionWeight: cfg.positionWeight },
  };
}
