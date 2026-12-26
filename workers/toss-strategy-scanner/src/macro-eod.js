// ==========================================
// src/macro-eod.js — 미국 금융 이벤트 민감도 분석 & 장마감 수급·시황 엔진 (v7.0)
// GitHub 검증 오픈소스 장착: simple-statistics/simple-statistics (v8.0.1)
// 1. 미국 금융 이벤트(FOMC/CPI/NFP/PCE/GDP/빅테크 실적)별 종목 상관계수·Beta·충격폭 실측
// 2. 역대 거시 민감도를 반영한 매매전략 자동 보정 (비중·손절·목표가·타이밍)
// 3. 장마감 글로벌 8대 시황 지수 + 국내 외국인·기관·개인 수급(네이버 증권 공개 API + OBV 폴백)
// ==========================================

import * as ss from 'simple-statistics';

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json,text/plain,*/*',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
};

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

/** 미국 주요 금융 이벤트 카탈로그 */
export const MACRO_EVENTS = {
  fomc: {
    id: 'fomc',
    label: 'FOMC 기준금리 결정 · 점도표',
    primaryDriver: 'rate',
    rateSensitiveSectors: ['반도체', 'AI 반도체', '2차전지', '바이오', '제약', '인터넷', '플랫폼', '빅테크', '소프트웨어', '전기차', '로봇', '게임'],
    rateBeneficiarySectors: ['금융', '은행', '보험'],
    typicalImpactDesc: '금리 인하/비둘기파 시 성장주·기술주·2차전지·바이오 강세, 매파적 동결/인상 시 국채금리 급등과 함께 고밸류 성장주 하방 압력 및 금융주 상대 강세',
  },
  cpi: {
    id: 'cpi',
    label: '미국 CPI (소비자물가지수)',
    primaryDriver: 'inflation',
    rateSensitiveSectors: ['반도체', 'AI 반도체', '2차전지', '바이오', '빅테크', '전기차', '플랫폼', '인터넷'],
    rateBeneficiarySectors: ['금융', '에너지', '에너지기계'],
    typicalImpactDesc: 'CPI 예상 하회(둔화) 시 금리 인하 기대 확산으로 나스닥·코스닥 급반등, 예상 상회(핫 CPI) 시 10년물 금리 급등 및 성장주 변동성 확대',
  },
  nfp: {
    id: 'nfp',
    label: '미국 비농업 고용지표 (NFP · 실업률)',
    primaryDriver: 'growth_rate',
    rateSensitiveSectors: ['반도체', 'AI 반도체', '자동차', '빅테크', '전기차', '2차전지', '금융'],
    rateBeneficiarySectors: ['자동차', '금융', '이커머스'],
    typicalImpactDesc: '적정 고용(골디락스) 시 경기 침체 우려 해소로 전반적 상승, 과열 고용 시 금리 부담, 급랭 시 경기침체 공포로 VIX 급등 및 방어주 선호',
  },
  pce: {
    id: 'pce',
    label: '미국 PCE (연준 핵심 물가지표)',
    primaryDriver: 'inflation',
    rateSensitiveSectors: ['반도체', 'AI 반도체', '빅테크', '소프트웨어', '바이오', '2차전지', '인터넷'],
    rateBeneficiarySectors: ['금융', '필수소비재'],
    typicalImpactDesc: '연준이 가장 중시하는 물가지표로, 예상 하회 시 완만한 위험자산 랠리, 상회 시 달러 강세·금리 상승 압력',
  },
  gdp: {
    id: 'gdp',
    label: '미국 GDP · 소매판매 · PMI 경기지표',
    primaryDriver: 'growth',
    rateSensitiveSectors: ['반도체', '자동차', '에너지기계', '이커머스', '빅테크', '전기차'],
    rateBeneficiarySectors: ['자동차', '반도체', '금융'],
    typicalImpactDesc: '경기 확장 서프라이즈 시 수출주·경기민감주(반도체·자동차·산업재) 강세, 침체 신호 시 VIX 상승 및 현금 비중 확대 유리',
  },
  tech_earnings: {
    id: 'tech_earnings',
    label: '미국 빅테크·AI 반도체 실적 & 관세 이슈',
    primaryDriver: 'tech',
    rateSensitiveSectors: ['반도체', 'AI 반도체', '반도체장비', '반도체부품', '빅테크', '소프트웨어', '플랫폼', '자동차', '2차전지'],
    rateBeneficiarySectors: ['AI 반도체', '반도체', '빅테크'],
    typicalImpactDesc: '엔비디아·빅테크 가이던스 상회 시 필라델피아 반도체(SOX)·국내 반도체/AI 공급망 동반 급등, 관세/실적 실망 시 수출·반도체 섹터 집중 조정',
  },
};

export const MACRO_OUTCOMES = {
  dovish_cool: { id: 'dovish_cool', label: '시장 우호 (비둘기파 · 물가 둔화 · 호실적)', sign: 1 },
  inline: { id: 'inline', label: '시장 예상 부합 (중립 · 불확실성 해소)', sign: 0 },
  hawkish_hot: { id: 'hawkish_hot', label: '시장 부담 (매파적 · 물가 상회 · 악재)', sign: -1 },
};

async function fetchWithTimeout(url, opts = {}, ms = 7500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function fetchMacroBars(symbol, range = '6mo') {
  const urls = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d&includePrePost=false`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d&includePrePost=false`,
  ];
  for (const u of urls) {
    try {
      const res = await fetchWithTimeout(u, { headers: BROWSER_HEADERS }, 6500);
      if (!res.ok) continue;
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      if (!result || !Array.isArray(result.timestamp)) continue;
      const meta = result.meta || {};
      const ts = result.timestamp || [];
      const closes = result.indicators?.quote?.[0]?.close || [];
      const gmtoffset = Number(meta.gmtoffset || 0);
      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        const c = closes[i];
        if (c == null || !Number.isFinite(Number(c))) continue;
        const date = new Date((ts[i] + gmtoffset) * 1000).toISOString().slice(0, 10);
        bars.push({ date, close: Number(c) });
      }
      if (bars.length >= 5) return { symbol, meta, bars };
    } catch {
      // 다음 엔드포인트 시도
    }
  }
  return null;
}

/** 날짜별 수익률 맵 생성 (YYYY-MM-DD -> % 변화율) */
function toReturnMap(bars) {
  const map = new Map();
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1].close;
    const cur = bars[i].close;
    if (prev > 0 && Number.isFinite(cur)) {
      map.set(bars[i].date, ((cur - prev) / prev) * 100);
    }
  }
  return map;
}

/**
 * 시장 간 거래일 정렬 (v22.0) — KR 종목의 D일(KST 15:30 종가)에는 그 전날 미국 세션(로컬 날짜 < D)이 반영된다.
 * 같은 달력 날짜로 매칭하면 한국 장 마감 "이후"의 미국 수익률을 쓰는 룩어헤드 시차가 생기므로,
 * KR 종목은 "직전 미국 거래일" 수익률에 대응시킨다(US 종목은 같은 날짜 그대로).
 */
export function alignBenchmarkReturns(stockRetMap, benchRetMap, lagMode = 'same') {
  if (lagMode !== 'previous') return benchRetMap;
  const benchDates = Array.from(benchRetMap.keys()).sort();
  const out = new Map();
  let bi = 0;
  let acc = 1; // 직전 한국 거래일 이후 새로 마감된 미국 세션 수익률의 복리 누적
  let lastSingle = 0;
  const stockDates = Array.from(stockRetMap.keys()).sort();
  for (let di = 0; di < stockDates.length; di++) {
    const d = stockDates[di];
    let consumed = 0;
    while (bi < benchDates.length && benchDates[bi] < d) {
      const r = Number(benchRetMap.get(benchDates[bi]));
      if (Number.isFinite(r)) { acc *= (1 + r / 100); lastSingle = r; }
      consumed++;
      bi++;
    }
    // [v22.1] 새 미국 세션이 없는 날(미국 휴장 등)은 이전 수익률을 재사용하지 않고 표본에서 제외한다.
    // 여러 미국 세션이 끼면 같은 기간 복리 누적 수익률을 매칭한다.
    if (consumed > 0) {
      // [v22.2] 첫 표본은 직전 미국 세션 하루 수익률만 사용한다(이력이 짧은 종목에서 수개월 누적치가 하루 수익률로 둔갑하던 이상치 차단).
      const val = di === 0 ? lastSingle : (acc - 1) * 100;
      out.set(d, Math.round(val * 1e6) / 1e6);
      acc = 1;
      lastSingle = 0;
    }
  }
  return out;
}

/** simple-statistics 기반 두 수익률 시계열의 상관계수(r) 및 베타(β) 계산 */
function computeCorrAndBeta(stockRetMap, benchRetMap, lagMode = 'same') {
  const alignedBench = alignBenchmarkReturns(stockRetMap, benchRetMap, lagMode);
  const xs = [];
  const ys = [];
  for (const [date, sRet] of stockRetMap.entries()) {
    if (alignedBench.has(date)) {
      xs.push(alignedBench.get(date));
      ys.push(sRet);
    }
  }
  if (xs.length < 15) return { corr: null, beta: null, samples: xs.length };
  try {
    const corr = ss.sampleCorrelation(xs, ys);
    const pairs = xs.map((x, i) => [x, ys[i]]);
    const reg = ss.linearRegression(pairs);
    return {
      corr: Number.isFinite(corr) ? round2(corr) : null,
      beta: Number.isFinite(reg?.m) ? round2(reg.m) : null,
      samples: xs.length,
    };
  } catch {
    return { corr: null, beta: null, samples: xs.length };
  }
}

/**
 * 미국 금융 이벤트 시나리오 & 대상 종목의 역대 거시 민감도(simple-statistics) 정밀 분석
 */
export async function analyzeMacroSensitivity(stockItem, stockBars, macroEventId, macroOutcomeId) {
  const ev = MACRO_EVENTS[macroEventId] || null;
  const out = MACRO_OUTCOMES[macroOutcomeId] || MACRO_OUTCOMES.inline;
  if (!ev) return null;
  if (!Array.isArray(stockBars) || stockBars.length < 10) return null;
  const lagMode = String(stockItem?.market || '').toUpperCase() === 'KR' ? 'previous' : 'same';

  // 핵심 거시 벤치마크 4종 동시 조회 (^TNX 미10년금리, ^VIX 공포지수, ^NDX 나스닥100, KRW=X 원달러)
  const benchSymbols = ev.primaryDriver === 'tech'
    ? ['^SOX', '^NDX', '^TNX', '^VIX', 'KRW=X']
    : ['^TNX', '^VIX', '^NDX', 'KRW=X'];

  const settled = await Promise.allSettled(benchSymbols.map((s) => fetchMacroBars(s, '6mo')));
  const benchData = {};
  settled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) benchData[benchSymbols[idx]] = r.value;
  });

  const stockRetMap = toReturnMap(stockBars);
  const stockReturns = Array.from(stockRetMap.values());
  const dailyVolPct = stockReturns.length >= 10 ? round2(ss.standardDeviation(stockReturns)) : 2.2;

  // 과거 상위 15% 대형 변동일(주요 매크로 발표일 수준)의 실제 평균 1일 변동폭
  const absSorted = stockReturns.map((x) => Math.abs(x)).sort((a, b) => b - a);
  const topShockSlice = absSorted.slice(0, Math.max(3, Math.floor(absSorted.length * 0.15)));
  const shockMovePct = topShockSlice.length ? round2(ss.mean(topShockSlice)) : round2(dailyVolPct * 1.8);

  const metrics = {
    tnx: benchData['^TNX'] ? computeCorrAndBeta(stockRetMap, toReturnMap(benchData['^TNX'].bars), lagMode) : { corr: null, beta: null },
    vix: benchData['^VIX'] ? computeCorrAndBeta(stockRetMap, toReturnMap(benchData['^VIX'].bars), lagMode) : { corr: null, beta: null },
    ndx: benchData['^NDX'] ? computeCorrAndBeta(stockRetMap, toReturnMap(benchData['^NDX'].bars), lagMode) : { corr: null, beta: null },
    sox: benchData['^SOX'] ? computeCorrAndBeta(stockRetMap, toReturnMap(benchData['^SOX'].bars), lagMode) : { corr: null, beta: null },
    krw: benchData['KRW=X'] ? computeCorrAndBeta(stockRetMap, toReturnMap(benchData['KRW=X'].bars), lagMode) : { corr: null, beta: null },
  };

  // 현재 매크로 스냅샷 (최신 수치)
  const latestBench = {};
  for (const [sym, obj] of Object.entries(benchData)) {
    const b = obj.bars;
    const last = b[b.length - 1]?.close;
    const prev = b.length >= 2 ? b[b.length - 2].close : last;
    const chg = prev > 0 ? round2(((last - prev) / prev) * 100) : 0;
    latestBench[sym] = { value: round2(last), changePct: chg };
  }

  // 섹터 및 실측 통계 기반 민감도 점수 (0~100)
  const sector = String(stockItem.sector || '');
  const isRateSensitiveSector = ev.rateSensitiveSectors.some((s) => sector.includes(s));
  const isRateBeneficiarySector = ev.rateBeneficiarySectors.some((s) => sector.includes(s));

  const absRateCorr = Math.abs(metrics.tnx.corr ?? 0);
  const absVixCorr = Math.abs(metrics.vix.corr ?? 0);
  const absNdxCorr = Math.abs(metrics.ndx.corr ?? 0);
  const absSoxCorr = Math.abs(metrics.sox.corr ?? 0);

  let sensitivityScore = 35;
  if (ev.primaryDriver === 'tech') {
    sensitivityScore += Math.round(Math.max(absSoxCorr, absNdxCorr) * 45 + absVixCorr * 15);
  } else {
    sensitivityScore += Math.round(absRateCorr * 35 + absNdxCorr * 25 + absVixCorr * 15);
  }
  if (isRateSensitiveSector) sensitivityScore += 15;
  if (isRateBeneficiarySector) sensitivityScore += 10;
  if (dailyVolPct >= 3.0) sensitivityScore += 8;
  sensitivityScore = Math.min(98, Math.max(20, sensitivityScore));

  const impactLevel = sensitivityScore >= 70 ? '높음 (직접 영향권)' : (sensitivityScore >= 48 ? '보통 (간접 연동)' : '낮음 (독자 모멘텀)');
  const isAffected = sensitivityScore >= 48;

  // 이벤트 결과 시나리오에 따른 예상 주가 방향 & 예상 변동폭
  let directionSign = out.sign;
  // 금융주처럼 금리 상승(매파)이 오히려 수혜인 경우 방향 역전 반영
  if (isRateBeneficiarySector && (ev.primaryDriver === 'rate' || ev.primaryDriver === 'inflation') && !isRateSensitiveSector) {
    directionSign = -out.sign;
  } else if ((metrics.tnx.corr ?? 0) >= 0.25 && (ev.primaryDriver === 'rate' || ev.primaryDriver === 'inflation')) {
    directionSign = -out.sign;
  }

  let expectedDirection = '박스권 · 개별 수급 우위';
  let expectedRange = `±${round1(dailyVolPct)}%`;
  let positionScalePct = 100;
  let stopBufferPct = 0;
  let targetBoostPct = 0;
  let entryShiftPct = 0;
  const tacticalNotes = [];

  if (directionSign > 0) {
    expectedDirection = isAffected ? '상승 우호 (강세 탄력 기대)' : '완만한 긍정 · 기술적 추세 우선';
    expectedRange = `+${round1(dailyVolPct * 0.8)}% ~ +${round1(shockMovePct * 1.15)}%`;
    positionScalePct = sensitivityScore >= 70 ? 100 : 90;
    targetBoostPct = sensitivityScore >= 70 ? 2.5 : 1.0;
    tacticalNotes.push(`역대 통계상 [${ev.label}] ${out.label} 시나리오는 이 종목에 우호적입니다.`);
    tacticalNotes.push(`발표 직후 변동성(±${round1(dailyVolPct)}%)을 이용해 1차(40%) 선진입 후 20일선·VWAP 안착 확인 시 추가 매수 전략이 유리합니다.`);
  } else if (directionSign < 0) {
    expectedDirection = isAffected ? '하방 압력 · 단기 변동성 경계' : '제한적 조정 · 지지선 확인 필요';
    expectedRange = `-${round1(shockMovePct * 1.15)}% ~ -${round1(dailyVolPct * 0.7)}%`;
    positionScalePct = sensitivityScore >= 70 ? 45 : 65;
    stopBufferPct = sensitivityScore >= 70 ? 1.5 : 0.8;
    entryShiftPct = sensitivityScore >= 70 ? -2.0 : -1.0;
    tacticalNotes.push(`역대 변동성과 상관계수 분석 결과 [${ev.label}] ${out.label} 시나리오에서 단기 하락 압력 가능성이 높습니다.`);
    tacticalNotes.push(`권장 매수 비중을 평소 대비 ${positionScalePct}%로 축소하고, 발표 전 추격 매수를 금지하며 예상 하단(-${round1(shockMovePct)}%) 지지 확인 후 분할 접근하세요.`);
  } else {
    expectedDirection = '불확실성 해소 · 기존 기술적 추세 복귀';
    expectedRange = `-${round1(dailyVolPct)}% ~ +${round1(dailyVolPct * 1.2)}%`;
    positionScalePct = 80;
    tacticalNotes.push(`[${ev.label}] 예상 부합 시 거시 노이즈가 제거되며 종목 본연의 캔들·수급 추세로 회귀하는 경향이 강합니다.`);
    tacticalNotes.push('발표 직후 15~30분 흔들림(휩쏘)을 피한 뒤 종가 기준 안착 시 기존 매매법 원칙대로 진입하세요.');
  }

  tacticalNotes.push(`실측 통계(simple-statistics): 일간 변동성 ${dailyVolPct}%, 대형 이벤트급 일일 평균 충격폭 ±${shockMovePct}%.`);

  return {
    event: { id: ev.id, label: ev.label, typicalImpactDesc: ev.typicalImpactDesc },
    outcome: out,
    isAffected,
    impactLevel,
    sensitivityScore,
    expectedDirection,
    expectedRange,
    dailyVolPct,
    shockMovePct,
    correlations: {
      tnx: metrics.tnx.corr,
      vix: metrics.vix.corr,
      ndx: metrics.ndx.corr,
      ndxBeta: metrics.ndx.beta,
      sox: metrics.sox.corr,
      krw: metrics.krw.corr,
    },
    latestBench,
    strategyAdjustments: {
      positionScalePct,
      stopBufferPct,
      targetBoostPct,
      entryShiftPct,
    },
    tacticalNotes,
    statsEngine: 'simple-statistics@8.0.1',
  };
}

/** 국내 종목 네이버 증권 공개 투자자별 수급(외국인·기관·개인 최근 5거래일) 조회 */
export async function fetchKoreaSupplyDemand(code) {
  if (!/^\d{6}$/.test(String(code || ''))) return null;
  try {
    const u = `https://m.stock.naver.com/api/stock/${encodeURIComponent(code)}/trend`;
    const res = await fetchWithTimeout(u, { headers: BROWSER_HEADERS }, 5000);
    if (!res.ok) return null;
    const raw = await res.json();
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.datas) ? raw.datas : []);
    if (!list.length) return null;

    const parseNum = (v) => {
      const n = Number(String(v || '0').replace(/[^0-9.-]/g, ''));
      return Number.isFinite(n) ? n : 0;
    };

    const recent5 = list.slice(0, 5).map((row) => ({
      date: String(row.bizdate || row.date || '').slice(0, 10),
      foreign: parseNum(row.foreignerPureBuyQuant ?? row.foreignPureBuyQuant),
      institution: parseNum(row.organPureBuyQuant ?? row.institutionPureBuyQuant),
      individual: parseNum(row.individualPureBuyQuant),
      foreignHoldRatio: row.foreignerHoldRatio || null,
    }));

    const foreign5d = recent5.reduce((a, b) => a + b.foreign, 0);
    const inst5d = recent5.reduce((a, b) => a + b.institution, 0);
    const ind5d = recent5.reduce((a, b) => a + b.individual, 0);

    let verdict = '수급 혼조';
    if (foreign5d > 0 && inst5d > 0) verdict = '외국인·기관 쌍끌이 순매수 (매우 긍정)';
    else if (foreign5d < 0 && inst5d < 0) verdict = '외국인·기관 동반 순매도 (수급 주의)';
    else if (foreign5d > 0) verdict = '외국인 순매수 유입 우위';
    else if (inst5d > 0) verdict = '기관 순매수 유입 우위';

    return {
      source: 'naver-investor-trend',
      verdict,
      foreign5d,
      institution5d: inst5d,
      individual5d: ind5d,
      latestDay: recent5[0] || null,
      recent5,
    };
  } catch {
    return null;
  }
}

/** 정규장 마감 글로벌 8대 시황 지수 실시간 스냅샷 */
export async function fetchGlobalMarketOverview() {
  const specs = [
    { symbol: '^KS11', name: 'KOSPI', unit: 'pt' },
    { symbol: '^KQ11', name: 'KOSDAQ', unit: 'pt' },
    { symbol: '^GSPC', name: 'S&P 500', unit: 'pt' },
    { symbol: '^NDX', name: 'NASDAQ 100', unit: 'pt' },
    { symbol: '^SOX', name: '필라델피아 반도체', unit: 'pt' },
    { symbol: '^VIX', name: 'VIX 공포지수', unit: '' },
    { symbol: '^TNX', name: '미 10년 국채금리', unit: '%' },
    { symbol: 'KRW=X', name: '원/달러 환율', unit: '원' },
  ];

  const settled = await Promise.allSettled(specs.map((sp) => fetchMacroBars(sp.symbol, '1mo')));
  const indices = [];
  settled.forEach((r, idx) => {
    const sp = specs[idx];
    if (r.status === 'fulfilled' && r.value && r.value.bars.length >= 2) {
      const b = r.value.bars;
      const last = b[b.length - 1];
      const prev = b[b.length - 2];
      const chg = prev.close > 0 ? round2(((last.close - prev.close) / prev.close) * 100) : 0;
      indices.push({
        symbol: sp.symbol,
        name: sp.name,
        unit: sp.unit,
        value: round2(last.close),
        changePct: chg,
        date: last.date,
      });
    }
  });

  // 시황 종합 분위기 요약
  const vix = indices.find((x) => x.symbol === '^VIX')?.value;
  const ndxChg = indices.find((x) => x.symbol === '^NDX')?.changePct ?? 0;
  const ksChg = indices.find((x) => x.symbol === '^KS11')?.changePct ?? 0;
  let marketMood = '중립 · 종목별 차별화 장세';
  if (vix != null && vix >= 24) marketMood = '변동성 경계 (VIX 상승 · 현금/손절 관리 우선)';
  else if (ndxChg >= 1.0 && ksChg >= 0.5) marketMood = '글로벌 위험선호 강세장';
  else if (ndxChg <= -1.0 && ksChg <= -0.5) marketMood = '글로벌 동반 조정 · 보수적 분할 대응';

  return {
    fetchedAt: new Date().toISOString(),
    marketMood,
    indices,
  };
}
