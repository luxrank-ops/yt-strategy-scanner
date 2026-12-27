// strategy-lab/src/upgrade.mjs — 매매법 파라미터 복원(규칙 기반) + IS 한정 제약 탐색
// 원칙:
//  - baseline = 저장된 원본 파라미터(그대로). 결측 붕괴값이면 그대로 두면 신호 0건/1% 손절이 된다.
//  - repaired = 규칙으로 "기본값 함정"만 되돌린다(최적화 없음).
//  - upgraded = repaired를 출발점으로 In-Sample 데이터에서만 작은 이산 격자 탐색 → OOS는 건드리지 않는다.
import { UPGRADE_SPACE } from './config.mjs';

const r1 = (n) => Math.round(Number(n) * 10) / 10;
const r2 = (n) => Math.round(Number(n) * 100) / 100;

export function defaultParamsFor(strategy) {
  const day = Boolean(strategy.isDay);
  return day
    ? { stopLossPct: 2.5, sellTargetPct: 4.0, takeProfitPct: 7.0, rsiMin: 40, rsiMax: 62, volumeRatio: 1.0, buyBandPct: 1.5, maxHoldDays: 10 }
    : { stopLossPct: 5.0, sellTargetPct: 8.5, takeProfitPct: 16.0, rsiMin: 40, rsiMax: 65, volumeRatio: 1.0, buyBandPct: 2.0, maxHoldDays: 20 };
}

/** 기본값 함정·모순만 규칙으로 복원(최적화 아님) */
export function repairParams(strategy) {
  const st = strategy;
  const def = defaultParamsFor(st);
  const repairs = [];
  const p = {
    maRule: st.maRule,
    rsiMin: Number(st.rsiMin), rsiMax: Number(st.rsiMax),
    volumeRatio: Number(st.volumeRatio), buyBandPct: Number(st.buyBandPct),
    stopLossPct: Number(st.stopLossPct), sellTargetPct: Number(st.sellTargetPct), takeProfitPct: Number(st.takeProfitPct),
    filters: { maxHoldDays: def.maxHoldDays },
  };
  const set = (field, value, reason) => {
    if (p[field] !== value) { repairs.push({ field, from: p[field], to: value, reason }); p[field] = value; }
  };
  // 손절
  if (!(p.stopLossPct > 0) || p.stopLossPct === 1) set('stopLossPct', def.stopLossPct, p.stopLossPct === 1 ? 'STOP_LOSS_EQ_1 기본값' : 'STOP_MISSING');
  // 1차 목표
  if (!(p.sellTargetPct > 0) || p.sellTargetPct <= p.stopLossPct * 1.05) {
    set('sellTargetPct', r2(Math.max(def.sellTargetPct, p.stopLossPct * 1.7)), 'TARGET_EQ_STOP/RR_BELOW_1 → 손익비 1.7:1 이상');
  }
  // 최종 목표
  if (!(p.takeProfitPct > 0) || p.takeProfitPct < p.sellTargetPct * 1.05) {
    set('takeProfitPct', r2(Math.max(def.takeProfitPct, p.sellTargetPct * 1.8)), 'TP_FINAL_BELOW_TP1 → 최종 ≥ 1차×1.8');
  }
  // RSI 밴드
  if (!Number.isFinite(p.rsiMin) || !Number.isFinite(p.rsiMax) || p.rsiMin >= p.rsiMax || p.rsiMax - p.rsiMin < 15 || p.rsiMax <= 15) {
    repairs.push({ field: 'rsiMin/rsiMax', from: `${p.rsiMin}/${p.rsiMax}`, to: `${def.rsiMin}/${def.rsiMax}`, reason: 'RSI_BAND_IMPOSSIBLE/NARROW 복원' });
    p.rsiMin = def.rsiMin; p.rsiMax = def.rsiMax;
  }
  if (!(p.volumeRatio > 0.5)) { repairs.push({ field: 'volumeRatio', from: p.volumeRatio, to: def.volumeRatio, reason: 'VOLUME_FILTER_FLOOR 복원' }); p.volumeRatio = def.volumeRatio; }
  if (!(p.buyBandPct > 0.5)) { repairs.push({ field: 'buyBandPct', from: p.buyBandPct, to: def.buyBandPct, reason: 'BUYBAND_FLOOR 복원' }); p.buyBandPct = def.buyBandPct; }
  return { params: p, repairs, changed: repairs.length > 0 };
}

/** IS 목적함수: 표본 부족 감점 + 기대수익(R)×PF(상한 3)×표본 가중 */
export function isObjective(m) {
  if (!m || m.trades < 10) return -100 + (m?.trades || 0);
  const pf = Math.min(Math.max(m.profitFactor, 0), 3);
  return (m.expectancyR * pf) * Math.log2(1 + Math.min(m.trades, 60));
}

/** 격자 후보 생성(제약: 작은 이산 격자만 → 과최적화 방지) */
export function candidateGrid(base) {
  const sp = UPGRADE_SPACE;
  const out = [];
  for (const maRule of sp.maRule) {
    for (const [rsiMin, rsiMax] of sp.rsiBands) {
      for (const stopLossPct of sp.stopLossPcts) {
        for (const rr of sp.rrTargets) {
          const sellTargetPct = r1(stopLossPct * rr);
          const rrFinal = sp.rrFinals.find((f) => f >= rr + 0.8) || sp.rrFinals[sp.rrFinals.length - 1];
          const takeProfitPct = r1(stopLossPct * rrFinal);
          out.push({
            maRule, rsiMin, rsiMax, stopLossPct,
            sellTargetPct, takeProfitPct,
            volumeRatio: base.volumeRatio, buyBandPct: base.buyBandPct,
            filters: { ...(base.filters || {}) },
          });
        }
      }
    }
  }
  return out;
}

/**
 * IS 한정 업그레이드 탐색.
 * @param {object} args {strategy, repairedParams, evaluateIs: (params)=>({trades, metrics})}
 */
export function searchUpgrade({ strategy, repairedParams, evaluateIs }) {
  const base = repairedParams;
  let best = null, evaluated = 0;
  const tryCandidate = (cand, stage) => {
    const r = evaluateIs(cand);
    evaluated++;
    const allScore = isObjective(r.metrics);
    // 내부 교차검증(IS를 2구간으로 나눠 둘 다 좋아야 함) — 최적화 편향(optimizer's curse) 억제
    let score = allScore;
    if (Array.isArray(r.halves) && r.halves.length === 2) {
      const h1 = isObjective(r.halves[0].metrics), h2 = isObjective(r.halves[1].metrics);
      score = allScore + 0.5 * Math.min(h1, h2);
    }
    if (!best || score > best.score + 1e-9) best = { params: cand, metrics: r.metrics, score, stage, trades: r.trades || [] };
    return { cand, score, metrics: r.metrics };
  };

  // 1단계: 격자(maRule×RSI밴드×손절×손익비)
  for (const cand of candidateGrid(base)) tryCandidate(cand, 'grid');
  const anchor = best ? best.params : base;

  // 2단계: 좌표 개선(거래량배수·매수밴드·최대보유일)
  for (const volumeRatio of UPGRADE_SPACE.volumeRatios) {
    tryCandidate({ ...anchor, volumeRatio }, 'volumeRatio');
  }
  for (const buyBandPct of UPGRADE_SPACE.buyBandPcts) {
    tryCandidate({ ...best.params, buyBandPct }, 'buyBandPct');
  }
  for (const maxHoldDays of UPGRADE_SPACE.maxHoldDays) {
    tryCandidate({ ...best.params, filters: { ...(best.params.filters || {}), maxHoldDays } }, 'maxHoldDays');
  }
  // 3단계: 필터 옵션 3종(추세확인·ADX·ATR동적)은 단독 추가만 허용(조합 폭발 방지)
  const optAnchor = best.params;
  const filterOptions = [
    { regime60: true }, { minAdx: 20 }, { atrDynamic: true }, { closeStop: true }, { splitBreakeven: true },
  ];
  for (const fo of filterOptions) {
    tryCandidate({ ...optAnchor, filters: { ...(optAnchor.filters || {}), ...fo } }, 'filter');
  }

  return {
    bestParams: best ? best.params : base,
    bestIsMetrics: best ? best.metrics : null,
    bestIsTrades: best ? best.trades : [],
    bestScore: best ? +best.score.toFixed(3) : null,
    bestStage: best ? best.stage : null,
    candidatesEvaluated: evaluated,
  };
}
