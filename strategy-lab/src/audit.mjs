// strategy-lab/src/audit.mjs — 등록 매매법 정적 감사(오류·모순·기본값 함정·중복·룩어헤드 문구)
// 순수 함수만 둔다(네트워크·KV 없음). 모든 판정에는 코드·근거·수정 제안을 남긴다.
import { roundTripCostPct } from './config.mjs';

/** 결측 → 하한 클램프 지문(스캐너 strategy-guard.LOWER_BOUND_FINGERPRINT와 동일 기준) */
export const LOWER_BOUND_FINGERPRINT = Object.freeze({
  rsiMin: 5, rsiMax: 10, volumeRatio: 0.5, buyBandPct: 0.5,
  stopLossPct: 1, sellTargetPct: 1, takeProfitPct: 2,
});

export const SEVERITY_WEIGHT = Object.freeze({ critical: 10, high: 5, warn: 2, info: 1 });

/** 감사 규칙 레지스트리 — 코드·심각도·설명의 유일한 정본(테스트·Arena 프롬프트·문서가 이걸 참조) */
export const AUDIT_RULE_REGISTRY = Object.freeze({
  COLLAPSED_LOWER_BOUND: { severity: 'critical', desc: '결측이 하한으로 붕괴된 기본값 지문 3개 이상 일치(원문 근거 아님)' },
  STOP_LOSS_EQ_1: { severity: 'critical', desc: '손절 1% — 일봉 변동성 안에서 노이즈 손절' },
  DEFAULT_TRIAD_1_1_2: { severity: 'critical', desc: '손절 1%·1차 1%·최종 2% 기본 삼종 세트' },
  TARGET_EQ_STOP: { severity: 'high', desc: '1차 목표 = 손절 → 손익비 1:1' },
  RR_BELOW_1: { severity: 'critical', desc: '1차 목표 < 손절 → 손익비 1 미만' },
  RR_LOW: { severity: 'warn', desc: '1차 손익비 < 1.5' },
  TP_FINAL_BELOW_TP1: { severity: 'high', desc: '최종 익절 < 1차 목표 — 분할익절 순서 모순' },
  RSI_BAND_INVERTED: { severity: 'critical', desc: 'RSI 밴드 역전 — 진입 불가' },
  RSI_BAND_IMPOSSIBLE: { severity: 'critical', desc: 'RSI 밴드 폭<15 또는 rsiMax≤15 — 실현 RSI가 닿지 않아 신호 0건(죽은 전략)' },
  RSI_BAND_NARROW: { severity: 'warn', desc: 'RSI 밴드 폭 15~25 — 신호 과소' },
  RSI_MISSING: { severity: 'warn', desc: 'RSI 밴드 결측' },
  VOLUME_FILTER_FLOOR: { severity: 'warn', desc: '거래량 배수 ≤0.5 — 필터 무의미(하한 붕괴 지문)' },
  BUYBAND_FLOOR: { severity: 'warn', desc: '매수 밴드 ≤0.5% — 하한 붕괴 지문' },
  MA_RULE_DEFAULT_MISMATCH: { severity: 'high', desc: 'maRule=PRICE_NEAR_MA20 기본값인데 본문에 이평·눌림목 근거 없음' },
  ENTRY_RULES_MISSING: { severity: 'high', desc: '진입 조건 없음' },
  EXIT_RULES_MISSING: { severity: 'high', desc: '청산 조건 없음' },
  STOP_MISSING: { severity: 'high', desc: '손절 값 없음/0' },
  EXPLICIT_NO_STOP_CONFLICT: { severity: 'critical', desc: '본문이 무손절을 명시했는데 양수 고정 손절 파라미터가 저장됨(원문과 반대)' },
  INDICATOR_LOGIC_PROXY: { severity: 'warn', desc: '본문 핵심 트리거가 MACD·OBV·CCI 등 실험실 규칙(MA/RSI/거래량) 밖 지표 — 대리(proxy) 평가임' },
  DYNAMIC_EXIT_OVERWRITE: { severity: 'warn', desc: '동적 청산 규칙(저점 이탈·색상 전환 등)에 고정 손절·목표를 덮어씌워 근사 평가' },
  LOOKAHEAD_PHRASE: { severity: 'warn', desc: '룩어헤드·재도장 의심 문구' },
  INTRADAY_TIMEFRAME_DAILY_PROXY: { severity: 'warn', desc: '분봉·단타 전략을 일봉 프록시로만 평가' },
  TIMEFRAME_UNKNOWN: { severity: 'warn', desc: '타임프레임 미확인' },
  MARKET_ALL_DEFAULT: { severity: 'info', desc: 'market=ALL(기본값) — KR·US 혼합 유니버스로 평가' },
  CONFIDENCE_LOW: { severity: 'warn', desc: '추출 신뢰도 <50' },
  DUPLICATE_SOURCE_URL: { severity: 'warn', desc: '같은 유튜브 영상 URL에서 중복 추출' },
  DUPLICATE_NAME: { severity: 'warn', desc: '정규화 이름이 같은 전략 존재' },
  DUPLICATE_LOGIC: { severity: 'warn', desc: '동일 coreLogic 중복' },
});

const NO_STOP_TEXT = /손절\s*(?:은|이|을|없이|하지\s*않|없음|없다)|손절[^\n]{0,6}없(?:음|다|이)|무손절|stop\s*loss\s*(?:none|없음)|손절\s*없이/i;
const INDICATOR_PROXY_RE = /MACD|OBV|CCI|MFI|스토캐스틱|윌리엄스|켈트너|일목|피보나치|하이킨|슈퍼트렌드|VWAP|TRIX|DMI|엔벨로프|이격도|볼린저|거래량\s*평균선|신고치|%R/i;
const DYNAMIC_EXIT_RE = /저점\s*(?:이탈|아래)|색상\s*전환|방향\s*전환|아래로\s*마감|이탈\s*시\s*청산|전환\s*시\s*청산|역전\s*시|이탈하면\s*청산/;

const LOOKAHEAD_PATTERNS = [
  { re: /(?:당일\s*)?종가(?:를|에)?\s*(?:확인|보고|체크)[^.\n]{0,20}(?:당일|즉시|바로)\s*(?:종가\s*)?(?:매수|매도|진입)/i, label: '종가 확인 후 당일 종가 체결(확정 종가 룩어헤드)' },
  { re: /종가(?:에|로)\s*(?:매수|매도|청산)(?!\s*신호)/i, label: '종가 체결 표현 — 봉 마감 동시 체결이면 룩어헤드' },
  { re: /(?:미래|앞으로의|향후)\s*(?:가격|캔들|봉)[^\n]{0,12}(?:보고|확인|예측)[^\n]{0,12}(?:매수|매도|진입)/i, label: '미래 가격 참조 표현' },
  { re: /리페인트|리페인팅|레페인팅|repaint/i, label: '리페인팅(신호 재도색) 지표 언급' },
];

const KOREAN_MA_HINT = /이평|이동평균|20일선|5일선|60일선|120일선|200일선|눌림목|정배열|골든\s*크로스|ma\s*\d|sma|ema/i;

export function normalizeKeyText(v) {
  return String(v || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export function youtubeIdOf(url) {
  const m = String(url || '').match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{6,20})/);
  return m ? m[1] : '';
}

const uniq = (a) => [...new Set(a)];
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);

/** 손익비·손익분기 승률. verified = 숫자 산술 가능 && 진입/청산 규칙 존재 && 무손절 명시 아님 */
export function riskRewardOf(st, market = 'KR') {
  const costPct = roundTripCostPct(market);
  const sl = Number(st.stopLossPct), tp1 = Number(st.sellTargetPct), tp2 = Number(st.takeProfitPct);
  const hasCtx = Array.isArray(st.entryConditions) || Array.isArray(st.exitConditions);
  const hasRules = Array.isArray(st.entryConditions) && st.entryConditions.length > 0 && Array.isArray(st.exitConditions) && st.exitConditions.length > 0;
  const noStop = NO_STOP_TEXT.test(`${st.coreLogic || ''} ${(st.exitConditions || []).join(' ')}`);
  const applicable = hasCtx ? Boolean(hasRules && !noStop) : null;
  if (!(sl > 0) || !(tp1 > 0)) {
    return { computed: false, verified: false, applicable, rr1: null, rr2: null, breakevenWinRatePct: null, costPct, missing: true };
  }
  const rr1 = r2(tp1 / sl);
  const rr2 = tp2 > 0 ? r2(tp2 / sl) : null;
  // 비용 반영 손익분기 승률: 승리 시 +tp1 − 비용, 패배 시 −sl − 비용 → p*(tp1−c) = (1−p)*(sl+c)
  const be = ((sl + costPct) / (sl + tp1)) * 100;
  return { computed: true, verified: applicable !== false, applicable, rr1, rr2, breakevenWinRatePct: r1(be), costPct, missing: false };
}

/** 하한 붕괴(결측 기본값) 지문 */
export function collapsedFingerprint(st) {
  const meta = st?.paramMeta && typeof st.paramMeta === 'object' ? st.paramMeta : {};
  const matched = [];
  for (const [k, lower] of Object.entries(LOWER_BOUND_FINGERPRINT)) {
    const v = Number(st[k]);
    if (Number.isFinite(v) && Math.abs(v - lower) < 1e-9 && meta[k]?.origin !== 'source') matched.push(k);
  }
  return { collapsed: matched.length >= 3, matched, count: matched.length };
}

/** 전략 1건 정적 감사 */
export function auditStrategy(st, ctx = {}) {
  const issues = [];
  const add = (code, severity, field, message, fix) => issues.push({ code, severity, field, message, fix: fix || '' });
  const market = String(st.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const collapsed = collapsedFingerprint(st);
  const rr = riskRewardOf(st, market);
  const sl = Number(st.stopLossPct), tp1 = Number(st.sellTargetPct), tp2 = Number(st.takeProfitPct);
  const rsiMin = Number(st.rsiMin), rsiMax = Number(st.rsiMax);
  const core = [st.coreLogic, ...(st.entryConditions || []), ...(st.exitConditions || [])].join(' ');
  const isDay = Boolean(st.isDay);

  // 1) 기본값 함정
  if (collapsed.collapsed) {
    add('COLLAPSED_LOWER_BOUND', 'critical', collapsed.matched.join(','),
      `결측이 하한으로 붕괴된 기본값 지문 ${collapsed.count}개 일치(${collapsed.matched.join(', ')}) — 원문에 없는 수치가 기본값으로 채워짐`,
      '하한값 대신 원문 근거 수치 복원 또는 ATR·손익비 기반 기본 파라미터로 교체');
  }
  if (sl === 1) add('STOP_LOSS_EQ_1', 'critical', 'stopLossPct', '손절 1% — 일봉 변동성(ATR 2~5%) 안에서 노이즈 손절로 승률 왜곡', 'ATR 기반 2.5~7% 범위로 재설정');
  if (sl === 1 && tp1 === 1 && tp2 === 2) add('DEFAULT_TRIAD_1_1_2', 'critical', 'stopLossPct/sellTargetPct/takeProfitPct', '손절 1%·1차 1%·최종 2% 기본 삼종 세트', '손절·목표 재산정(1차 ≥1.5R, 최종 ≥3R)');
  if (rr.verified && Math.abs(tp1 - sl) < 1e-9) add('TARGET_EQ_STOP', 'high', 'sellTargetPct', `1차 목표(${tp1}%) = 손절(${sl}%) → 손익비 1:1, 비용 반영 손익분기 승률 ${rr.breakevenWinRatePct}%`, '1차 목표를 손절의 1.5~2.5배로 분리');
  if (rr.verified && tp1 < sl) add('RR_BELOW_1', 'critical', 'sellTargetPct', `1차 목표(${tp1}%) < 손절(${sl}%) → 손익비 1 미만(승률 50%여도 적자)`, '손익비 ≥1.5가 되도록 목표·손절 재설계');
  else if (rr.verified && rr.rr1 < 1.5) add('RR_LOW', 'warn', 'sellTargetPct', `1차 손익비 ${rr.rr1}:1 (권장 ≥1.5), 손익분기 승률 ${rr.breakevenWinRatePct}%`, '1차 목표 상향 또는 손절 축소');
  if (tp2 > 0 && tp1 > 0 && tp2 < tp1) add('TP_FINAL_BELOW_TP1', 'high', 'takeProfitPct', `최종 익절(${tp2}%)이 1차 목표(${tp1}%)보다 낮음 — 분할익절 순서 모순`, '최종 목표 ≥ 1차 목표 × 1.5');

  // 2) RSI 밴드 붕괴/모순
  if (Number.isFinite(rsiMin) && Number.isFinite(rsiMax)) {
    if (rsiMin >= rsiMax) add('RSI_BAND_INVERTED', 'critical', 'rsiMin/rsiMax', `RSI 밴드 역전(${rsiMin} ~ ${rsiMax}) — 진입 불가`, 'rsiMin < rsiMax 로 교정');
    else if (rsiMax - rsiMin < 15 || rsiMax <= 15) add('RSI_BAND_IMPOSSIBLE', 'critical', 'rsiMin/rsiMax', `RSI 밴드 ${rsiMin}~${rsiMax} — 실현 RSI(14)가 거의 닿지 않아 진입 신호 0건(죽은 전략)`, '30~70 등 실현 가능한 밴드로 복원');
    else if (rsiMax - rsiMin < 25) add('RSI_BAND_NARROW', 'warn', 'rsiMin/rsiMax', `RSI 밴드 폭 ${rsiMax - rsiMin}로 좁음 — 신호 과소`, '밴드 폭 25 이상 권장');
  } else {
    add('RSI_MISSING', 'warn', 'rsiMin/rsiMax', 'RSI 밴드 결측', '기본 밴드(30~70) 설정');
  }
  if (Number(st.volumeRatio) <= 0.5) add('VOLUME_FILTER_FLOOR', 'warn', 'volumeRatio', `거래량 배수 ${st.volumeRatio} — 사실상 필터 없음(하한 붕괴 지문)`, '1.0~1.5로 복원');
  if (Number(st.buyBandPct) <= 0.5) add('BUYBAND_FLOOR', 'warn', 'buyBandPct', `매수 밴드 ${st.buyBandPct}% — 하한 붕괴 지문`, '1~2%로 복원');

  // 3) maRule 기본값 강제 여부
  if (String(st.maRule) === 'PRICE_NEAR_MA20' && !KOREAN_MA_HINT.test(core)) {
    add('MA_RULE_DEFAULT_MISMATCH', 'high', 'maRule', 'maRule=PRICE_NEAR_MA20 기본값이 강제됨 — 본문 로직에 이평·눌림목 근거 없음', '본문 트리거(지표 돌파/청산)에 맞는 규칙으로 재매핑 또는 평가 보류');
  }

  // 4) 진입/청산 규칙 결측
  if (!st.entryConditions || st.entryConditions.length === 0) add('ENTRY_RULES_MISSING', 'high', 'entryConditions', '진입 조건 없음', '원문에서 진입 규칙 복원');
  if (!st.exitConditions || st.exitConditions.length === 0) add('EXIT_RULES_MISSING', 'high', 'exitConditions', '청산 조건 없음', '원문에서 청산 규칙 복원');
  if (!(sl > 0)) add('STOP_MISSING', 'high', 'stopLossPct', '손절 없음(또는 0)', '손절 규칙 명시');

  // 5) 룩어헤드·재도장 문구
  for (const p of LOOKAHEAD_PATTERNS) {
    if (p.re.test(core)) add('LOOKAHEAD_PHRASE', 'warn', 'entryConditions/exitConditions', `룩어헤드 의심 문구: ${p.label}`, '신호는 봉 마감 기준, 체결은 다음 봉 시가로 명시');
  }

  // 5-b) 원문과 파라미터의 명시적 모순(Arena 레드팀 지적 반영)
  const exitText = (st.exitConditions || []).join(' ');
  const explicitNoStop = NO_STOP_TEXT.test(`${st.coreLogic} ${exitText}`);
  if (explicitNoStop && sl > 0 && sl !== 1) add('EXPLICIT_NO_STOP_CONFLICT', 'critical', 'stopLossPct', '본문이 손절 없음(지표·동적 청산)을 명시했는데 양수 고정 손절 파라미터가 저장됨 — 원문과 반대 규칙', '손절 없음으로 표시하거나 원문 청산 규칙(지표 이탈)을 구현');
  else if (explicitNoStop && sl === 1) add('EXPLICIT_NO_STOP_CONFLICT', 'critical', 'stopLossPct', '본문은 무손절인데 기본값 손절 1%가 저장됨 — 원문과 반대 규칙', '무손절 표시 + 동적 청산 규칙으로 평가');
  if (INDICATOR_PROXY_RE.test(`${st.coreLogic} ${(st.entryConditions || []).join(' ')}`)) add('INDICATOR_LOGIC_PROXY', 'warn', 'coreLogic/entryConditions', '본문 핵심 트리거가 실험실 규칙(MA/RSI/거래량) 밖 지표(MACD·OBV·CCI 등) — 실험실 백테스트는 대리(proxy) 평가', '해당 지표를 별도 구현하거나 결과를 참고용으로만 사용');
  if (DYNAMIC_EXIT_RE.test(exitText) && sl > 0) add('DYNAMIC_EXIT_OVERWRITE', 'warn', 'exitConditions', '동적 청산(저점 이탈·색상 전환 등)에 고정 손절·목표를 덮어써 근사 평가', '동적 청산 거래별 손익 구현 전까지 참고용');

  // 6) 시간프레임 범위
  if (isDay) add('INTRADAY_TIMEFRAME_DAILY_PROXY', 'warn', 'timeframe', `분봉·단타(${st.timeframe || '단타'}) 전략 — 실험실 검증은 일봉 프록시(당일 시가·종가)만 가능, 분봉 실측 아님`, '분봉 데이터로 별도 검증 필요');
  if (!st.timeframe || /미확인|unknown/i.test(st.timeframe)) add('TIMEFRAME_UNKNOWN', 'warn', 'timeframe', '타임프레임 미확인', '원문 타임프레임 확인');
  if (st.market === 'ALL') add('MARKET_ALL_DEFAULT', 'info', 'market', 'market=ALL(기본값) — KR·US 혼합 유니버스로 평가', '원문 시장 확인');

  // 7) 신뢰도
  if (Number.isFinite(st.confidenceScore) && st.confidenceScore < 50) add('CONFIDENCE_LOW', 'warn', 'confidenceScore', `추출 신뢰도 ${st.confidenceScore}점(<50)`, '원문 재추출 검토');

  // 8) 중복(라이브러리 문맥)
  if (ctx.duplicateUrl) add('DUPLICATE_SOURCE_URL', 'warn', 'sourceUrl', `같은 유튜브 영상 URL에서 ${ctx.duplicateUrl}건 중복 추출`, '중복 통합(대표 1건 유지)');
  if (ctx.duplicateName) add('DUPLICATE_NAME', 'warn', 'name', '정규화 이름이 같은 전략 존재', '중복 통합');
  if (ctx.duplicateLogic) add('DUPLICATE_LOGIC', 'warn', 'coreLogic', `동일 coreLogic ${ctx.duplicateLogic}건 — 같은 규칙의 다른 제목`, '중복 통합');

  const score = issues.reduce((a, x) => a + SEVERITY_WEIGHT[x.severity], 0);
  return {
    strategyId: st.id, name: st.name, issues, severityScore: score,
    collapsed: collapsed.collapsed, collapsedFields: collapsed.matched,
    riskReward: rr,
    counts: {
      critical: issues.filter((x) => x.severity === 'critical').length,
      high: issues.filter((x) => x.severity === 'high').length,
      warn: issues.filter((x) => x.severity === 'warn').length,
      info: issues.filter((x) => x.severity === 'info').length,
    },
    highestSeverity: ['critical', 'high', 'warn', 'info'].find((s) => issues.some((x) => x.severity === s)) || null,
  };
}

/** 라이브러리 전수 감사 + 중복 그룹 */
export function auditLibrary(strategies) {
  const urlCount = new Map(), nameCount = new Map(), logicCount = new Map(), paramSigCount = new Map();
  for (const st of strategies) {
    const url = youtubeIdOf(st.sourceUrl);
    if (url) urlCount.set(url, (urlCount.get(url) || 0) + 1);
    const nk = normalizeKeyText(st.name);
    if (nk) nameCount.set(nk, (nameCount.get(nk) || 0) + 1);
    const lk = normalizeKeyText(st.coreLogic);
    if (lk && lk.length >= 12) logicCount.set(lk, (logicCount.get(lk) || 0) + 1);
    const sig = [st.maRule, st.rsiMin, st.rsiMax, st.volumeRatio, st.buyBandPct, st.stopLossPct, st.sellTargetPct, st.takeProfitPct].join('|');
    paramSigCount.set(sig, (paramSigCount.get(sig) || 0) + 1);
  }
  const duplicates = { bySourceUrl: [], byName: [], byLogic: [], byParamSignature: [] };
  const group = (map, label) => [...map.entries()].filter(([, v]) => v > 1).map(([k, v]) => ({ key: label === 'param' ? k : k.slice(0, 80), count: v }));
  duplicates.bySourceUrl = group(urlCount, 'url');
  duplicates.byName = group(nameCount, 'name');
  duplicates.byLogic = group(logicCount, 'logic');
  // 파라미터 시그니처: 붕괴 기본값 1종에 몰리는지 확인(상위 5개 그룹만)
  duplicates.byParamSignature = [...paramSigCount.entries()].filter(([, v]) => v > 1)
    .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => ({ key: k, count: v }));

  const dupCtx = (map, key) => { const c = map.get(key) || 0; return c > 1 ? c : 0; };
  const reports = strategies.map((st) => auditStrategy(st, {
    duplicateUrl: dupCtx(urlCount, youtubeIdOf(st.sourceUrl)),
    duplicateName: dupCtx(nameCount, normalizeKeyText(st.name)),
    duplicateLogic: dupCtx(logicCount, normalizeKeyText(st.coreLogic)),
  }));

  const codeCounts = {};
  const severityTotals = { critical: 0, high: 0, warn: 0, info: 0 };
  for (const r of reports) {
    for (const i of r.issues) { codeCounts[i.code] = (codeCounts[i.code] || 0) + 1; }
    for (const k of Object.keys(severityTotals)) severityTotals[k] += r.counts[k];
  }
  const clean = reports.filter((r) => r.counts.critical === 0 && r.counts.high === 0).length;
  const dead = reports.filter((r) => r.issues.some((i) => i.code === 'RSI_BAND_IMPOSSIBLE' || i.code === 'RSI_BAND_INVERTED')).length;

  const unknownCodes = Object.keys(codeCounts).filter((c) => !AUDIT_RULE_REGISTRY[c]);
  const severityMismatch = Object.keys(codeCounts).filter((c) => AUDIT_RULE_REGISTRY[c] && !reports.some((r) => r.issues.some((i) => i.code === c && i.severity === AUDIT_RULE_REGISTRY[c].severity)));
  const totalsMatch = Object.values(severityTotals).reduce((a, b) => a + b, 0) === Object.values(codeCounts).reduce((a, b) => a + b, 0);
  return {
    total: strategies.length,
    codeCounts, severityTotals,
    registryCheck: { unknownCodes, severityMismatch, totalsMatch, ok: unknownCodes.length === 0 && severityMismatch.length === 0 && totalsMatch },
    ruleCount: Object.keys(AUDIT_RULE_REGISTRY).length,
    strategiesWithAnyIssue: reports.filter((r) => r.issues.some((i) => i.severity !== 'info')).length,
    strategiesWithoutCriticalOrHigh: clean,
    deadSignalStrategies: dead,
    duplicates,
    reports,
  };
}
