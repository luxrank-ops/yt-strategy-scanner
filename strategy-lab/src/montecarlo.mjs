// strategy-lab/src/montecarlo.mjs — ② 몬테카를로 1,000회 레드팀 게이트
// "운빨(우연)·과최적화" 전략을 자동 탈락시키는 목적.
//  - 거래 수익률을 복원추출(부트스트랩) 1,000회
//  - 매 거래에 랜덤 추가 슬리피지 U(0, extraSlippageMaxPct%) 차감
//  - 거래 순서를 무작위 셔플해 최대낙폭(MDD) 분포를 추정
//  - pValue = P(기댓값 ≤ 0). pValue ≤ 0.05 이고 5백분위 기댓값 > 0 이어야 통과.
// 2026-12-27 추가(레드팀 지적 반영): clusterBy='entryMonth' 옵션 —
//   같은 달(같은 시장 충격·동시 진입 군집)을 한 묶음으로 복원추출하는 클러스터 부트스트랩.
//   거래 간 상관(동시 진입·시장 공통충격)을 보존해 iid 부트스트랩이 p를 과소평가하던 문제를 완화한다.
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
 * @param {Array} trades 거래 목록(retPct 사용, clusterBy 시 entryDate 사용)
 * @param {object} opts {runs, seed, extraSlippageMaxPct, positionWeight, clusterBy}
 */
export function monteCarloGate(trades, opts = {}) {
  const cfg = { ...MC_DEFAULTS, ...opts };
  const list = (trades || []).filter((t) => Number.isFinite(Number(t.retPct)));
  const rets = list.map((t) => Number(t.retPct));
  const n = rets.length;
  if (n < 2) {
    return {
      runs: cfg.runs, seed: cfg.seed, trades: n, valid: false, pass: false,
      pValue: 1, pValueIid: 1, pValueCluster: null, probPFlt1: 1, p5ExpectancyPct: 0, p50ExpectancyPct: 0, p95ExpectancyPct: 0,
      p50ProfitFactor: 0, p5ProfitFactor: 0, mddP95Pct: 0, luckRiskPct: 100, clusterBy: cfg.clusterBy || null, clusters: 0,
      observed: n ? runStats(rets, cfg.positionWeight) : null,
      reason: '표본 2건 미만 — 몬테카를로 불가',
    };
  }
  const rand = mulberry32(cfg.seed);
  const sampleStats = () => {
    const exps = [], pfs = [], mdds = [], eqs = [], wrs = [];
    for (let r = 0; r < cfg.runs; r++) {
      const sample = new Array(n);
      for (let k = 0; k < n; k++) {
        const src = Math.floor(rand() * n);
        sample[k] = rets[src] - rand() * cfg.extraSlippageMaxPct;
      }
      for (let k = n - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); [sample[k], sample[j]] = [sample[j], sample[k]]; }
      const st = runStats(sample, cfg.positionWeight);
      exps.push(st.exp); pfs.push(st.pf); mdds.push(st.mdd * 100); eqs.push((st.finalEq - 1) * 100); wrs.push(st.winRate);
    }
    return { exps, pfs, mdds, eqs, wrs };
  };
  // iid 부트스트랩(기존 방식)
  const iid = sampleStats();
  const summarize = (s) => {
    const sort = (a) => a.slice().sort((x, y) => x - y);
    const sExp = sort(s.exps), sPf = sort(s.pfs), sMdd = sort(s.mdds), sEq = sort(s.eqs), sWr = sort(s.wrs);
    return {
      pValue: +(s.exps.filter((e) => e <= 0).length / cfg.runs).toFixed(4),
      probPFlt1: +(s.pfs.filter((p) => p < 1).length / cfg.runs).toFixed(4),
      p5ExpectancyPct: +quantile(sExp, 0.05).toFixed(3), p50ExpectancyPct: +quantile(sExp, 0.5).toFixed(3), p95ExpectancyPct: +quantile(sExp, 0.95).toFixed(3),
      p5ProfitFactor: +Math.min(99, quantile(sPf, 0.05)).toFixed(2), p50ProfitFactor: +Math.min(99, quantile(sPf, 0.5)).toFixed(2),
      p50WinRatePct: +quantile(sWr, 0.5).toFixed(1), mddP95Pct: +quantile(sMdd, 0.05).toFixed(2),
      p5FinalReturnPct: +quantile(sEq, 0.05).toFixed(2), p50FinalReturnPct: +quantile(sEq, 0.5).toFixed(2), p95FinalReturnPct: +quantile(sEq, 0.95).toFixed(2),
    };
  };
  const iidSum = summarize(iid);

  // 클러스터 부트스트랩(entryMonth 등) — 클러스터 단위로 통째로 복원추출
  let clusterSum = null, clusterCount = 0;
  if (cfg.clusterBy) {
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const d = String(list[i].entryDate || list[i].entryIdx || i);
      const key = cfg.clusterBy === 'entryMonth' ? d.slice(0, 7) : cfg.clusterBy === 'entryDate' ? d.slice(0, 10) : d;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(rets[i]);
    }
    const clusters = [...groups.values()];
    clusterCount = clusters.length;
    if (clusterCount >= 2) {
      // 클러스터 수가 거래 수보다 훨씬 적을 수 있으므로 시드 기반의 별도 PRNG를 쓴다
      const rand2 = mulberry32((cfg.seed ^ 0x9e3779b9) >>> 0);
      const exps = [], pfs = [], mdds = [], eqs = [], wrs = [];
      for (let r = 0; r < cfg.runs; r++) {
        const sample = [];
        for (let c = 0; c < clusterCount; c++) {
          const cl = clusters[Math.floor(rand2() * clusterCount)];
          for (const v of cl) sample.push(v - rand2() * cfg.extraSlippageMaxPct);
        }
        for (let k = sample.length - 1; k > 0; k--) { const j = Math.floor(rand2() * (k + 1)); [sample[k], sample[j]] = [sample[j], sample[k]]; }
        const st = runStats(sample, cfg.positionWeight);
        exps.push(st.exp); pfs.push(st.pf); mdds.push(st.mdd * 100); eqs.push((st.finalEq - 1) * 100); wrs.push(st.winRate);
      }
      clusterSum = summarize({ exps, pfs, mdds, eqs, wrs });
    }
  }

  // 게이트가 보는 pValue: clusterBy 가 있으면 클러스터 부트스트랩 p(더 보수적), 없으면 iid p
  const primary = clusterSum || iidSum;
  const observed = runStats(rets, cfg.positionWeight);
  const pass = primary.pValue <= 0.05 && primary.p5ExpectancyPct > 0 && primary.probPFlt1 <= 0.10;

  return {
    runs: cfg.runs, seed: cfg.seed, trades: n, valid: true, pass,
    clusterBy: cfg.clusterBy || null, clusters: clusterCount,
    pValue: primary.pValue,
    pValueIid: iidSum.pValue,
    pValueCluster: clusterSum ? clusterSum.pValue : null,
    probPFlt1: primary.probPFlt1,
    luckRiskPct: +(primary.pValue * 100).toFixed(1),
    p5ExpectancyPct: primary.p5ExpectancyPct, p50ExpectancyPct: primary.p50ExpectancyPct, p95ExpectancyPct: primary.p95ExpectancyPct,
    p5ProfitFactor: primary.p5ProfitFactor, p50ProfitFactor: primary.p50ProfitFactor,
    p50WinRatePct: primary.p50WinRatePct,
    mddP95Pct: primary.mddP95Pct,
    p5FinalReturnPct: primary.p5FinalReturnPct, p50FinalReturnPct: primary.p50FinalReturnPct, p95FinalReturnPct: primary.p95FinalReturnPct,
    iid: iidSum,
    cluster: clusterSum,
    observed: {
      expectancyPct: +observed.exp.toFixed(3), profitFactor: +Math.min(99, observed.pf).toFixed(2),
      mddPct: +(observed.mdd * 100).toFixed(2), winRatePct: +observed.winRate.toFixed(1), finalReturnPct: +((observed.finalEq - 1) * 100).toFixed(2),
    },
    thresholds: { maxPValue: 0.05, maxProbPFlt1: 0.10, extraSlippageMaxPct: cfg.extraSlippageMaxPct, positionWeight: cfg.positionWeight, clusterBy: cfg.clusterBy || null },
  };
}
