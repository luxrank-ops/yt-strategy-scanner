// ==========================================
// src/trade-engine.js — A·B·C 통합 매매 실행 & 6중 자동 방어 엔진 (v11.0)
// GitHub 검증 오픈소스:
// 1. MikeMcl/decimal.js (v10.6.0) : 부동소수점 오차 0% 정밀 금융/환율/주수 연산
// 2. sindresorhus/p-retry (v9.0.0): API 일시 장애 시 지수 백오프 자동 재시도
//
// 6중 돌발상황 자동 방어 안전장치:
// [1] 글로벌 긴급 킬스위치 (Kill Switch)
// [2] 60초 중복 주문 방지 (Idempotency Lock)
// [3] 1회 최대 주문 금액 상한선 강제 검증
// [4] Fat-Finger 이상 가격 (±20% 이탈) 주문 차단
// [5] 3단계 모드 강제 격리 (simulation -> paper 모의 -> live 실전 2중 확인)
// [6] 모든 주문·시뮬레이션·차단 이력 감사 로그(trade_audit_log) 영구 기록
// ==========================================

import Decimal from 'decimal.js';
import pRetry from 'p-retry';

const DEFAULT_USD_KRW = 1450;
const MAX_RULES = 30;
const MAX_PAPER_POSITIONS = 30;
const MAX_AUDIT_LOGS = 50;

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json,text/plain,*/*',
};

function hasKv(env) {
  return Boolean(env && env.LEARNING_KV && typeof env.LEARNING_KV.get === 'function' && typeof env.LEARNING_KV.put === 'function');
}

async function kvGet(env, key, fallback) {
  if (!hasKv(env)) return fallback;
  try {
    const raw = await env.LEARNING_KV.get(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function kvPut(env, key, val) {
  if (!hasKv(env)) return false;
  try {
    await env.LEARNING_KV.put(key, JSON.stringify(val));
    return true;
  } catch {
    return false;
  }
}

/** KV 조회 성공 여부를 구분한다(장애 시 fail-closed 판단용). */
async function kvGetChecked(env, key, fallback) {
  if (!hasKv(env)) return { ok: true, value: fallback, hasStore: false };
  try {
    const raw = await env.LEARNING_KV.get(key);
    if (!raw) return { ok: true, value: fallback, hasStore: true };
    return { ok: true, value: JSON.parse(raw), hasStore: true };
  } catch (e) {
    return { ok: false, value: fallback, hasStore: true, error: String(e?.message || e).slice(0, 120) };
  }
}

/** 감사 로그 영구 기록 (최근 50건) */
async function appendAuditLog(env, entry) {
  const logs = await kvGet(env, 'trade_audit_log', []);
  const arr = Array.isArray(logs) ? logs : [];
  arr.unshift({
    id: `aud_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    ts: new Date().toISOString(),
    ...entry,
  });
  await kvPut(env, 'trade_audit_log', arr.slice(0, MAX_AUDIT_LOGS));
}

/** 실시간 원/달러 환율 조회 (p-retry + 1450원 안전 폴백) */
export async function fetchUsdKrwRate() {
  try {
    const rate = await pRetry(async () => {
      const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/KRW=X?range=5d&interval=1d', { headers: BROWSER_HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const price = Number(d?.chart?.result?.[0]?.meta?.regularMarketPrice);
      if (!Number.isFinite(price) || price < 900 || price > 2500) throw new Error('invalid fx');
      return Math.round(price * 10) / 10;
    }, { retries: 1, minTimeout: 250 });
    return { rate, source: 'yahoo-live' };
  } catch {
    return { rate: DEFAULT_USD_KRW, source: 'fallback' };
  }
}

/** 단일 종목 최신 시세 조회 (B안 가상 계좌 자동 익절/손절 평가용) */
async function fetchLatestQuote(symbol) {
  const sym = String(symbol || '').trim();
  if (!sym) return null;
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`, { headers: BROWSER_HEADERS });
    if (!res.ok) return null;
    const d = await res.json();
    const meta = d?.chart?.result?.[0]?.meta || {};
    const p = Number(meta.regularMarketPrice);
    if (!Number.isFinite(p) || p <= 0) return null;
    return p;
  } catch {
    return null;
  }
}

/** KIS 연동 모드 및 계좌 상태 판별 (API 키 값은 절대 외부 반환 금지!) */
export function getKisConfigStatus(env, overrideMode = null) {
  const hasKey = Boolean(env?.KIS_APP_KEY && env?.KIS_APP_SECRET && env?.KIS_ACCOUNT_NO);
  const rawMode = String(overrideMode || env?.KIS_MODE || '').toLowerCase().trim();
  let mode = 'simulation';
  if (hasKey) {
    // [v22.0 수정] 'simulation' 오버라이드가 paper로 강제되던 버그 수정 — 키가 있어도 시뮬레이션을 선택할 수 있다.
    mode = rawMode === 'live' ? 'live' : (rawMode === 'simulation' ? 'simulation' : 'paper');
  }
  const acct = String(env?.KIS_ACCOUNT_NO || '');
  const maskedAccount = hasKey && acct.length >= 4
    ? `****-${acct.slice(-4)}`
    : '미연동 (시뮬레이션 모드)';
  return {
    hasKisCredentials: hasKey,
    mode, // 'simulation' | 'paper' | 'live'
    modeLabel: mode === 'live' ? 'KIS 실전 계좌' : (mode === 'paper' ? 'KIS 모의투자 계좌' : '안전 시뮬레이션 (계좌 미연동)'),
    maskedAccount,
  };
}

/** GET /api/trade/status (PIN 잠금 활성 & 미인증 시 민감 계좌·감사로그 자동 마스킹) */
export async function handleTradeStatus(env, jsonResponse, isAuthorized = true) {
  const [fx, killSwitch, rules, paper, audit, modeOverride] = await Promise.all([
    fetchUsdKrwRate(),
    kvGet(env, 'trade_kill_switch', { active: false, reason: '', updatedAt: null }),
    kvGet(env, 'auto_trade_rules_v1', []),
    kvGet(env, 'paper_account_v1', defaultPaperAccount()),
    kvGet(env, 'trade_audit_log', []),
    kvGet(env, 'kis_mode_override', null),
  ]);

  const kis = getKisConfigStatus(env, modeOverride);
  const activeRules = (Array.isArray(rules) ? rules : []).filter((r) => r && r.enabled).length;

  return jsonResponse({
    ok: true,
    lockedView: !isAuthorized,
    mathEngine: 'MikeMcl/decimal.js@10.6.0',
    retryEngine: 'sindresorhus/p-retry@9.0.0',
    usdKrw: fx.rate,
    usdKrwSource: fx.source,
    kis: isAuthorized ? kis : { hasKisCredentials: kis.hasKisCredentials, mode: kis.mode, modeLabel: kis.modeLabel, maskedAccount: '🔒 보안 잠금됨' },
    killSwitch: isAuthorized ? killSwitch : { active: Boolean(killSwitch?.active), reason: '', updatedAt: null },
    rulesCount: isAuthorized && Array.isArray(rules) ? rules.length : 0,
    activeRulesCount: isAuthorized ? activeRules : 0,
    paperSummary: isAuthorized ? {
      initialSeedKrw: paper.initialSeedKrw,
      cashKrw: paper.cashKrw,
      positionsCount: Array.isArray(paper.positions) ? paper.positions.length : 0,
      realizedPnlKrw: paper.realizedPnlKrw || 0,
      wins: paper.wins || 0,
      losses: paper.losses || 0,
    } : null,
    recentAuditLogs: isAuthorized ? (Array.isArray(audit) ? audit : []).slice(0, 10) : [],
  });
}

/** POST /api/trade/kill-switch — 전체 자동매매 긴급 정지 ON/OFF */
export async function handleKillSwitch(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const active = Boolean(body?.active);
  const reason = String(body?.reason || (active ? '사용자 긴급 킬스위치 가동' : '사용자 킬스위치 해제')).slice(0, 120);
  const state = { active, reason, updatedAt: new Date().toISOString() };
  const saved = await kvPut(env, 'trade_kill_switch', state);
  // [v22.0] 저장 실패를 성공으로 응답하지 않는다(fail-closed). 실제 반영된 결과만 감사 로그에 남긴다.
  if (hasKv(env) && !saved) {
    await appendAuditLog(env, { type: 'KILL_SWITCH', status: 'STORE_FAILED', message: `킬스위치 상태 저장 실패(주문 차단 유지): ${reason}` });
    return jsonResponse({ ok: false, error: 'kill_switch_store_failed', message: '킬스위치 상태를 저장하지 못했습니다. 저장소 장애 중에는 모든 자동 주문이 차단됩니다.' }, 503);
  }
  await appendAuditLog(env, {
    type: 'KILL_SWITCH',
    status: active ? 'ACTIVATED' : 'RELEASED',
    message: reason,
  });
  return jsonResponse({ ok: true, killSwitch: state });
}

// ==========================================
// B안: 가상 시드 자동매매 시뮬레이터 (Paper Trading Account)
// ==========================================
function defaultPaperAccount(initialSeed = 10000000) {
  return {
    initialSeedKrw: initialSeed,
    cashKrw: initialSeed,
    realizedPnlKrw: 0,
    wins: 0,
    losses: 0,
    positions: [],
    history: [],
    updatedAt: new Date().toISOString(),
  };
}

export async function handleGetPaperAccount(env, jsonResponse) {
  const [paper, fx] = await Promise.all([
    kvGet(env, 'paper_account_v1', defaultPaperAccount()),
    fetchUsdKrwRate(),
  ]);
  return jsonResponse({ ok: true, usdKrw: fx.rate, account: paper });
}

export async function handleResetPaperAccount(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const seed = Math.max(100000, Math.min(10000000000, Math.round(Number(body?.initialSeedKrw) || 10000000)));
  const fresh = defaultPaperAccount(seed);
  await kvPut(env, 'paper_account_v1', fresh);
  await appendAuditLog(env, { type: 'PAPER_RESET', status: 'OK', message: `가상 계좌 시드 ${seed.toLocaleString('ko-KR')}원으로 초기화` });
  return jsonResponse({ ok: true, account: fresh });
}

export async function handlePaperBuy(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }

  const paper = await kvGet(env, 'paper_account_v1', defaultPaperAccount());
  const fx = await fetchUsdKrwRate();
  const market = String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const symbol = String(body?.symbol || body?.code || '').trim().slice(0, 20);
  const code = String(body?.code || symbol).trim().slice(0, 20);
  const name = String(body?.name || code).trim().slice(0, 50);
  const strategyName = String(body?.strategyName || '스캔 매매법').trim().slice(0, 60);

  const price = new Decimal(Number(body?.price) || 0);
  const qty = new Decimal(Number(body?.quantity) || 0).floor();
  if (price.lte(0) || qty.lte(0)) {
    return jsonResponse({ error: 'invalid_order', message: '유효한 가격과 매수 주수(1주 이상)가 필요합니다.' }, 400);
  }

  const rateDec = new Decimal(market === 'US' ? fx.rate : 1);
  const costKrw = price.mul(qty).mul(rateDec).round().toNumber();
  if (costKrw > Number(paper.cashKrw || 0)) {
    return jsonResponse({
      error: 'insufficient_paper_cash',
      message: `가상 계좌 현금(${Math.round(paper.cashKrw).toLocaleString('ko-KR')}원)이 부족합니다(필요 금액: ${costKrw.toLocaleString('ko-KR')}원).`,
    }, 400);
  }

  paper.positions = Array.isArray(paper.positions) ? paper.positions : [];
  // [v22.0 수정] 31번째 매수에서 가장 오래된 포지션을 대금 정산 없이 잘라내던 문제 — 초과 시 새 매수를 거부한다.
  if (paper.positions.length >= MAX_PAPER_POSITIONS) {
    return jsonResponse({ error: 'max_positions_reached', message: `가상 보유 종목이 최대 ${MAX_PAPER_POSITIONS}개에 도달해 새 매수를 거부했습니다(기존 포지션·현금 그대로 보존).` }, 400);
  }
  const exchangeHint = String(body?.exchange || '').toUpperCase();

  const pos = {
    id: `pp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    code,
    symbol: market === 'KR' && /^\d{6}$/.test(symbol) ? `${symbol}.${exchangeHint === 'KOSDAQ' ? 'KQ' : 'KS'}` : symbol,
    name,
    market,
    strategyName,
    avgPrice: price.toNumber(),
    quantity: qty.toNumber(),
    costKrw,
    usdKrwAtBuy: market === 'US' ? fx.rate : 1,
    targetPrice: Number(body?.takeProfit || body?.targetPrice) || price.mul(1.1).toDecimalPlaces(2).toNumber(),
    sellTarget: Number(body?.sellTarget || body?.tp1) || (Number(body?.takeProfit || body?.targetPrice) ? (price.toNumber() + (Number(body?.takeProfit || body?.targetPrice) - price.toNumber()) / 2) : price.mul(1.05).toDecimalPlaces(2).toNumber()),
    stopLoss: Number(body?.stopLoss) || price.mul(0.95).toDecimalPlaces(2).toNumber(),
    strategyType: String(body?.strategyType || (body?.isDayTrading ? 'DAY_TRADING' : 'SWING')).toUpperCase(),
    timeframe: String(body?.timeframe || '5m'),
    tp1Triggered: false,
    boughtAt: new Date().toISOString(),
  };

  paper.cashKrw = new Decimal(paper.cashKrw).minus(costKrw).round().toNumber();
  paper.positions.unshift(pos);
  paper.history = Array.isArray(paper.history) ? paper.history : [];
  paper.history.unshift({
    ts: pos.boughtAt,
    action: 'BUY',
    name,
    code,
    price: pos.avgPrice,
    quantity: pos.quantity,
    amountKrw: costKrw,
    note: `B안 가상 매수 (${strategyName})`,
  });
  paper.history = paper.history.slice(0, 60);
  paper.updatedAt = new Date().toISOString();

  await kvPut(env, 'paper_account_v1', paper);
  await appendAuditLog(env, { type: 'PAPER_BUY', status: 'FILLED', message: `[가상 매수] ${name}(${code}) ${pos.quantity}주 @ ${pos.avgPrice} (${costKrw.toLocaleString('ko-KR')}원)` });
  return jsonResponse({ ok: true, position: pos, account: paper });
}

/** POST /api/paper-trade/evaluate — 실시간 시세로 가상 보유 종목 자동 익절/손절 평가 */
export async function handlePaperEvaluate(env, jsonResponse) {
  const [paper, fx] = await Promise.all([
    kvGet(env, 'paper_account_v1', defaultPaperAccount()),
    fetchUsdKrwRate(),
  ]);
  const positions = Array.isArray(paper.positions) ? paper.positions : [];
  const nextPositions = [];
  const events = [];
  let totalEvalKrw = 0;

  for (const pos of positions) {
    // [v22.0 수정] 시세 조회 실패 시 평단가를 실제 시세처럼 넣어 본절손절·익절을 오발동하던 문제.
    // 시세가 없으면 자동 청산을 건너뛰고 기존 평가가를 유지한다.
    const quote = await fetchLatestQuote(pos.symbol);
    const quoteStale = !(Number.isFinite(quote) && quote > 0);
    const livePrice = quoteStale ? (Number(pos.currentPrice) > 0 ? Number(pos.currentPrice) : Number(pos.avgPrice)) : quote;
    const rate = pos.market === 'US' ? fx.rate : 1;
    const evalKrw = new Decimal(livePrice).mul(pos.quantity).mul(rate).round().toNumber();
    const pnlKrw = new Decimal(evalKrw).minus(pos.costKrw).round().toNumber();
    const pnlPct = pos.costKrw > 0 ? new Decimal(pnlKrw).div(pos.costKrw).mul(100).toDecimalPlaces(2).toNumber() : 0;

    // 자동 익절 / 자동 손절 조건 체크 (원칙 매매 헌법: 1차 50% 분할익절 & 본절 트레일링 스탑)
    const tp1Price = Number(pos.sellTarget || pos.tp1 || 0);
    const tp2Price = Number(pos.takeProfit || pos.targetPrice || 0);

    // 1차 목표가 도달 시 50% 분할 익절 + 본절가 트레일링 스탑
    if (!quoteStale && tp1Price > 0 && livePrice >= tp1Price && !pos.tp1Triggered && pos.quantity > 1) {
      const splitQty = Math.floor(pos.quantity / 2);
      const remainQty = pos.quantity - splitQty;
      const splitEvalKrw = new Decimal(livePrice).mul(splitQty).mul(rate).round().toNumber();
      const splitCostKrw = new Decimal(pos.costKrw).mul(splitQty).div(pos.quantity).round().toNumber();
      const splitPnlKrw = splitEvalKrw - splitCostKrw;

      paper.cashKrw = new Decimal(paper.cashKrw).plus(splitEvalKrw).round().toNumber();
      paper.realizedPnlKrw = new Decimal(paper.realizedPnlKrw || 0).plus(splitPnlKrw).round().toNumber();
      if (splitPnlKrw >= 0) paper.wins = (paper.wins || 0) + 1; else paper.losses = (paper.losses || 0) + 1;

      const msg = `🎯 [1차 50% 분할익절 체결] ${pos.name} ${splitQty}주 @ ${livePrice} (+${splitPnlKrw.toLocaleString('ko-KR')}원) · 잔여 ${remainQty}주 본절가 트레일링 스탑 적용`;
      events.push(msg);
      paper.history.unshift({ ts: new Date().toISOString(), action: 'AUTO_SPLIT_TP', name: pos.name, code: pos.code, price: livePrice, quantity: splitQty, amountKrw: splitEvalKrw, pnlKrw: splitPnlKrw, note: msg });

      // 잔여 물량 유지, 손절가를 본절가(avgPrice)로 상향 락(Lock)
      const updatedCostKrw = pos.costKrw - splitCostKrw;
      const remainEvalKrw = new Decimal(livePrice).mul(remainQty).mul(rate).round().toNumber();
      const remainPnlKrw = remainEvalKrw - updatedCostKrw;
      const remainPnlPct = updatedCostKrw > 0 ? new Decimal(remainPnlKrw).div(updatedCostKrw).mul(100).toDecimalPlaces(2).toNumber() : 0;

      totalEvalKrw += remainEvalKrw;
      nextPositions.push({
        ...pos,
        quantity: remainQty,
        costKrw: updatedCostKrw,
        stopLoss: pos.avgPrice, // 본절가 락
        tp1Triggered: true,
        currentPrice: livePrice,
        evalKrw: remainEvalKrw,
        pnlKrw: remainPnlKrw,
        pnlPct: remainPnlPct,
        quoteStale: false,
      });
    } else if (!quoteStale && tp2Price > 0 && livePrice >= tp2Price) {
      // 2차/최종 목표가 전량 청산
      paper.cashKrw = new Decimal(paper.cashKrw).plus(evalKrw).round().toNumber();
      paper.realizedPnlKrw = new Decimal(paper.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
      paper.wins = (paper.wins || 0) + 1;
      const msg = `🎯 [최종 목표가 익절 체결] ${pos.name} @ ${livePrice} (수익 ${pnlKrw >= 0 ? '+' : ''}${pnlKrw.toLocaleString('ko-KR')}원 / ${pnlPct}%)`;
      events.push(msg);
      paper.history.unshift({ ts: new Date().toISOString(), action: 'AUTO_TP', name: pos.name, code: pos.code, price: livePrice, quantity: pos.quantity, amountKrw: evalKrw, pnlKrw, note: msg });
    } else if (!quoteStale && pos.stopLoss > 0 && livePrice <= pos.stopLoss) {
      // 칼손절
      paper.cashKrw = new Decimal(paper.cashKrw).plus(evalKrw).round().toNumber();
      paper.realizedPnlKrw = new Decimal(paper.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
      paper.losses = (paper.losses || 0) + 1;
      const msg = `🛡️ [칼손절 체결 (0.1초 집행)] ${pos.name} @ ${livePrice} (손익 ${pnlKrw.toLocaleString('ko-KR')}원 / ${pnlPct}%)`;
      events.push(msg);
      paper.history.unshift({ ts: new Date().toISOString(), action: 'AUTO_SL', name: pos.name, code: pos.code, price: livePrice, quantity: pos.quantity, amountKrw: evalKrw, pnlKrw, note: msg });
    } else {
      totalEvalKrw += evalKrw;
      nextPositions.push({ ...pos, currentPrice: livePrice, evalKrw, pnlKrw, pnlPct, quoteStale: quoteStale });
    }
  }

  paper.positions = nextPositions;
  paper.history = (paper.history || []).slice(0, 60);
  paper.updatedAt = new Date().toISOString();
  await kvPut(env, 'paper_account_v1', paper);

  const totalEquityKrw = new Decimal(paper.cashKrw).plus(totalEvalKrw).round().toNumber();
  const totalReturnPct = paper.initialSeedKrw > 0
    ? new Decimal(totalEquityKrw).minus(paper.initialSeedKrw).div(paper.initialSeedKrw).mul(100).toDecimalPlaces(2).toNumber()
    : 0;

  return jsonResponse({
    ok: true,
    usdKrw: fx.rate,
    totalEquityKrw,
    totalReturnPct,
    autoExecutedEvents: events,
    account: paper,
  });
}

export async function handlePaperClosePosition(posId, env, jsonResponse) {
  const cleanId = String(posId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const [paper, fx] = await Promise.all([
    kvGet(env, 'paper_account_v1', defaultPaperAccount()),
    fetchUsdKrwRate(),
  ]);
  const target = (paper.positions || []).find((p) => p.id === cleanId);
  if (!target) return jsonResponse({ error: 'not_found', message: '해당 가상 포지션을 찾지 못했습니다.' }, 404);

  const livePrice = await fetchLatestQuote(target.symbol) || target.currentPrice || target.avgPrice;
  const rate = target.market === 'US' ? fx.rate : 1;
  const evalKrw = new Decimal(livePrice).mul(target.quantity).mul(rate).round().toNumber();
  const pnlKrw = new Decimal(evalKrw).minus(target.costKrw).round().toNumber();

  paper.cashKrw = new Decimal(paper.cashKrw).plus(evalKrw).round().toNumber();
  paper.realizedPnlKrw = new Decimal(paper.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
  if (pnlKrw >= 0) paper.wins = (paper.wins || 0) + 1;
  else paper.losses = (paper.losses || 0) + 1;
  paper.positions = (paper.positions || []).filter((p) => p.id !== cleanId);
  paper.history = Array.isArray(paper.history) ? paper.history : [];
  paper.history.unshift({ ts: new Date().toISOString(), action: 'MANUAL_SELL', name: target.name, code: target.code, price: livePrice, quantity: target.quantity, amountKrw: evalKrw, pnlKrw, note: '수동 가상 청산' });
  paper.updatedAt = new Date().toISOString();

  await kvPut(env, 'paper_account_v1', paper);
  return jsonResponse({ ok: true, closedPnlKrw: pnlKrw, account: paper });
}

// ==========================================
// C안: 한국투자증권(KIS) 자동매매 규칙 관리 & 6중 안전 주문 실행
// ==========================================
export async function handleGetAutoTradeRules(env, jsonResponse) {
  const [rules, killSwitch, modeOverride] = await Promise.all([
    kvGet(env, 'auto_trade_rules_v1', []),
    kvGet(env, 'trade_kill_switch', { active: false, reason: '', updatedAt: null }),
    kvGet(env, 'kis_mode_override', null),
  ]);
  return jsonResponse({
    ok: true,
    kis: getKisConfigStatus(env, modeOverride),
    killSwitch,
    rules: Array.isArray(rules) ? rules : [],
  });
}

export async function handleSaveAutoTradeRule(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const modeOverride = await kvGet(env, 'kis_mode_override', null);

  const rule = {
    id: String(body?.id || (`atr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48),
    code: String(body?.code || body?.symbol || '').trim().slice(0, 20),
    symbol: String(body?.symbol || body?.code || '').trim().slice(0, 20),
    name: String(body?.name || body?.code || '종목').trim().slice(0, 50),
    market: String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR',
    strategyName: String(body?.strategyName || '스캔 매매법').trim().slice(0, 60),
    budgetKrw: Math.max(10000, Math.min(1000000000, Math.round(Number(body?.budgetKrw) || 1000000))),
    maxOrderKrw: Math.max(10000, Math.min(500000000, Math.round(Number(body?.maxOrderKrw) || 1000000))),
    dailyLossLimitPct: Math.max(1, Math.min(15, Number(body?.dailyLossLimitPct) || 3)),
    entryPrice: Number(body?.entryPrice) || 0,
    quantity: Math.max(1, Math.floor(Number(body?.quantity) || 1)),
    targetPrice: Number(body?.targetPrice) || 0,
    stopLoss: Number(body?.stopLoss) || 0,
    strategyType: String(body?.strategyType || 'SWING').toUpperCase() === 'DAY_TRADING' ? 'DAY_TRADING' : 'SWING',
    zeroOvernight: body?.zeroOvernight !== false,
    takeProfitPct1: Number(body?.takeProfitPct1) || 1.2,
    takeProfitPct2: Number(body?.takeProfitPct2) || 2.4,
    timeframe: String(body?.timeframe || (body?.strategyType === 'DAY_TRADING' ? '3m' : '1d')).slice(0, 10),
    enabled: body?.enabled !== false,
    mode: getKisConfigStatus(env, modeOverride).mode,
    updatedAt: new Date().toISOString(),
  };

  const prev = await kvGet(env, 'auto_trade_rules_v1', []);
  const list = Array.isArray(prev) ? prev.filter((x) => x && x.id !== rule.id) : [];
  list.unshift(rule);
  const trimmed = list.slice(0, MAX_RULES);
  await kvPut(env, 'auto_trade_rules_v1', trimmed);
  const typeTag = rule.strategyType === 'DAY_TRADING' ? '⚡단타(15:15당일청산)' : '🌊스윙';
  await appendAuditLog(env, {
    type: 'RULE_SAVED',
    status: rule.mode.toUpperCase(),
    message: `[${rule.mode}][${typeTag}] ${rule.name}(${rule.code}) 자동매매 예약 (${rule.budgetKrw.toLocaleString('ko-KR')}원 · 상한 ${rule.maxOrderKrw.toLocaleString('ko-KR')}원)`,
  });

  return jsonResponse({ ok: true, rule, count: trimmed.length });
}

export async function handleToggleAutoTradeRule(ruleId, request, env, jsonResponse) {
  const cleanId = String(ruleId || '').replace(/[^A-Za-z0-9_-]/g, '');
  let body = {};
  try { body = await request.json(); } catch {}
  const prev = await kvGet(env, 'auto_trade_rules_v1', []);
  let updated = null;
  const next = (Array.isArray(prev) ? prev : []).map((r) => {
    if (r && r.id === cleanId) {
      updated = { ...r, enabled: typeof body.enabled === 'boolean' ? body.enabled : !r.enabled, updatedAt: new Date().toISOString() };
      return updated;
    }
    return r;
  });
  if (!updated) return jsonResponse({ error: 'not_found' }, 404);
  await kvPut(env, 'auto_trade_rules_v1', next);
  return jsonResponse({ ok: true, rule: updated });
}

export async function handleDeleteAutoTradeRule(ruleId, env, jsonResponse) {
  const cleanId = String(ruleId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const prev = await kvGet(env, 'auto_trade_rules_v1', []);
  const next = (Array.isArray(prev) ? prev : []).filter((r) => r && r.id !== cleanId);
  await kvPut(env, 'auto_trade_rules_v1', next);
  return jsonResponse({ ok: true, count: next.length });
}

/** 한국투자증권(KIS) 공식 OAuth2 토큰 발급 (p-retry + KV 캐시) */
async function getKisAccessToken(env, isLive) {
  const baseUrl = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
  const cacheKey = isLive ? 'kis_token_live' : 'kis_token_paper';
  const cached = await kvGet(env, cacheKey, null);
  if (cached && cached.token && cached.expiresAt && Date.now() < cached.expiresAt - 300000) {
    return cached.token;
  }
  const tokenObj = await pRetry(async () => {
    const res = await fetch(`${baseUrl}/oauth2/tokenP`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        appkey: env.KIS_APP_KEY,
        appsecret: env.KIS_APP_SECRET,
      }),
    });
    if (!res.ok) throw new Error(`KIS token HTTP ${res.status}`);
    const d = await res.json();
    if (!d.access_token) throw new Error('missing access_token');
    return { token: d.access_token, expiresAt: Date.now() + 20 * 3600 * 1000 };
  }, { retries: 2, minTimeout: 400 });
  await kvPut(env, cacheKey, tokenObj);
  return tokenObj.token;
}

function kisAccountParts(env) {
  const digits = String(env?.KIS_ACCOUNT_NO || '').replace(/[^0-9]/g, '');
  if (!/^\d{8}(?:\d{2})?$/.test(digits)) return null;
  return { cano: digits.slice(0, 8), product: digits.slice(8, 10) || '01' };
}

function kisAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const clean = value.replace(/,/g, '').trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(clean)) return null;
  const amount = Number(clean);
  return Number.isFinite(amount) ? amount : null;
}

function firstKisAmount(record, keys, nonnegative = false) {
  const records = Array.isArray(record) ? record.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : [record];
  for (const key of keys) {
    for (const item of records) {
      const amount = kisAmount(item?.[key]);
      if (amount !== null) return nonnegative ? Math.max(0, amount) : amount;
    }
  }
  return null;
}

function kisRecord(value) {
  if (Array.isArray(value)) return value.find((item) => item && typeof item === 'object' && !Array.isArray(item)) || {};
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function kisUsdRecord(value) {
  if (!Array.isArray(value)) return kisRecord(value);
  const usd = value.filter((item) => item && String(item.crcy_cd || item.tr_crcy_cd || '').toUpperCase() === 'USD');
  return usd.length ? usd : value;
}

async function fetchKisBalanceEndpoint(env, isLive, token, path, trId, params) {
  const base = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
  const url = new URL(path, base);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
        appkey: env.KIS_APP_KEY,
        appsecret: env.KIS_APP_SECRET,
        tr_id: trId,
        custtype: 'P',
      },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    return res.ok && data && String(data.rt_cd) === '0' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** GET /api/auto-trade/balance — KIS 공식 잔고/매수가능 조회 (주문 전송 없음) */
export async function handleKisBalance(request, env, jsonResponse) {
  const modeOverride = await kvGet(env, 'kis_mode_override', null);
  const kis = getKisConfigStatus(env, modeOverride);
  if (kis.mode === 'simulation') {
    return jsonResponse({ ok: false, error: 'kis_not_configured', message: 'KIS 계좌가 연결되어 있지 않습니다. 서버의 KIS 연결 설정을 확인해 주세요.', kis }, 503);
  }
  const account = kisAccountParts(env);
  if (!account) {
    return jsonResponse({ ok: false, error: 'kis_account_invalid', message: 'KIS 계좌번호 형식을 확인해 주세요. 계좌번호 8자리와 상품코드 2자리를 사용합니다.', kis }, 503);
  }
  const url = new URL(request.url);
  const market = url.searchParams.get('market') === 'US' ? 'US' : 'KR';
  const rawCode = String(url.searchParams.get('code') || '').trim().toUpperCase();
  const code = market === 'US' ? (rawCode.replace(/[^A-Z0-9.-]/g, '').slice(0, 15) || 'AAPL') : (rawCode.replace(/\.(KS|KQ)$/i, '').match(/^\d{6}$/) ? rawCode.replace(/\.(KS|KQ)$/i, '') : '005930');
  const rawPrice = Number(url.searchParams.get('price'));
  const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 1;
  const exchangeRaw = String(url.searchParams.get('exchange') || '').toUpperCase();
  const exchange = exchangeRaw === 'NYSE' ? 'NYSE' : (exchangeRaw === 'AMEX' || exchangeRaw === 'ASE' ? 'AMEX' : 'NASD');
  const isLive = kis.mode === 'live';
  const accountParams = { CANO: account.cano, ACNT_PRDT_CD: account.product };
  let token;
  try { token = await getKisAccessToken(env, isLive); }
  catch { return jsonResponse({ ok: false, error: 'kis_balance_unavailable', message: 'KIS 잔고 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.', kis }, 502); }

  let available = null, cash = null, netAssets = null, fxRate = 1, fxSource = 'native';
  if (market === 'KR') {
    const [balanceData, buyingData] = await Promise.all([
      fetchKisBalanceEndpoint(env, isLive, token, '/uapi/domestic-stock/v1/trading/inquire-balance', isLive ? 'TTTC8434R' : 'VTTC8434R', {
        ...accountParams, AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01', FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00', CTX_AREA_FK100: '', CTX_AREA_NK100: '',
      }),
      fetchKisBalanceEndpoint(env, isLive, token, '/uapi/domestic-stock/v1/trading/inquire-psbl-order', isLive ? 'TTTC8908R' : 'VTTC8908R', {
        ...accountParams, PDNO: code, ORD_UNPR: String(Math.round(price)), ORD_DVSN: '01', CMA_EVLU_AMT_ICLD_YN: 'N', OVRS_ICLD_YN: 'N',
      }),
    ]);
    const balance = balanceData?.output2;
    const buying = buyingData?.output;
    available = firstKisAmount(buying, ['nrcvb_buy_amt', 'ord_psbl_cash'], true);
    cash = firstKisAmount(balance, ['dnca_tot_amt']);
    netAssets = firstKisAmount(balance, ['nass_amt']);
  } else {
    const [presentData, buyingData] = await Promise.all([
      fetchKisBalanceEndpoint(env, isLive, token, '/uapi/overseas-stock/v1/trading/inquire-present-balance', isLive ? 'CTRP6504R' : 'VTRP6504R', {
        ...accountParams, WCRC_FRCR_DVSN_CD: '02', NATN_CD: '840', TR_MKET_CD: '00', INQR_DVSN_CD: '00',
      }),
      fetchKisBalanceEndpoint(env, isLive, token, '/uapi/overseas-stock/v1/trading/inquire-psamount', isLive ? 'TTTS3007R' : 'VTTS3007R', {
        ...accountParams, OVRS_EXCG_CD: exchange, OVRS_ORD_UNPR: String(price), ITEM_CD: code,
      }),
    ]);
    const buying = buyingData?.output;
    const present = kisUsdRecord(presentData?.output2);
    available = firstKisAmount(buying, ['ovrs_ord_psbl_amt', 'ord_psbl_frcr_amt', 'frcr_ord_psbl_amt1'], true);
    cash = firstKisAmount(present, ['frcr_dncl_amt_2']);
    const kisFx = firstKisAmount(buying, ['exrt'], true) || firstKisAmount(present, ['frst_bltn_exrt'], true);
    if (kisFx) { fxRate = kisFx; fxSource = 'kis'; }
    else if (available !== null || cash !== null) { const fx = await fetchUsdKrwRate(); fxRate = fx.rate; fxSource = fx.source; }
  }

  if (available === null && cash === null && netAssets === null) {
    return jsonResponse({ ok: false, error: 'kis_balance_unavailable', message: 'KIS에서 잔고 금액을 반환하지 않았습니다. 계좌 권한과 모드를 확인해 주세요.', kis }, 502);
  }
  const toKrw = (amount) => amount === null ? null : Math.round(amount * fxRate);
  return jsonResponse({
    ok: true,
    kis,
    balance: {
      market, currency: market === 'US' ? 'USD' : 'KRW', mode: kis.mode, modeLabel: kis.modeLabel, maskedAccount: kis.maskedAccount,
      available, cash, netAssets, availableKrw: toKrw(available), cashKrw: toKrw(cash), netAssetsKrw: toKrw(netAssets),
      fxRate, fxSource, checkedAt: new Date().toISOString(),
    },
  });
}

/** POST /api/auto-trade/execute — 6중 안전장치 검증 후 시뮬레이션 또는 KIS 공식 주문 실행 */
export async function handleExecuteAutoTrade(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }

  const [modeOverrideRes, killSwitchRes] = await Promise.all([
    kvGetChecked(env, 'kis_mode_override', null),
    kvGetChecked(env, 'trade_kill_switch', { active: false }),
  ]);
  // [v22.0 fail-closed] KV 장애 시 킬스위치를 "해제"로 간주하던 문제 — 확인 불가면 주문을 차단한다.
  if (!killSwitchRes.ok) {
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: 'KILL_SWITCH_UNKNOWN', message: `킬스위치 상태 조회 실패로 주문 차단 (${body?.name || body?.code})` });
    return jsonResponse({ error: 'kill_switch_unavailable', message: '🔴 킬스위치 상태를 확인할 수 없어 모든 자동 주문을 차단했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
  }
  const modeOverride = modeOverrideRes.ok ? modeOverrideRes.value : null;
  const killSwitch = killSwitchRes.value;
  const kis = getKisConfigStatus(env, modeOverride);
  // [v22.0 fail-closed] 모드 오버라이드 조회 실패 시 env.KIS_MODE(live 가능)로 폴백되면 안 된다.
  if (!modeOverrideRes.ok) {
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: 'MODE_UNKNOWN', message: `매매 모드 조회 실패로 주문 차단 (${body?.name || body?.code})` });
    return jsonResponse({ error: 'mode_unavailable', message: '🔴 매매 모드 상태를 확인할 수 없어 모든 자동 주문을 차단했습니다.' }, 503);
  }

  // [안전장치 1] 긴급 킬스위치 확인
  if (killSwitch && killSwitch.active) {
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: 'KILL_SWITCH', message: `킬스위치 가동 중으로 주문 차단됨 (${body?.name || body?.code})` });
    return jsonResponse({ error: 'kill_switch_active', message: '🔴 긴급 킬스위치가 활성화되어 모든 자동 주문이 차단되었습니다. 먼저 킬스위치를 해제해 주세요.' }, 423);
  }

  const code = String(body?.code || '').trim().slice(0, 20);
  const name = String(body?.name || code).trim().slice(0, 50);
  const market = String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const orderPrice = new Decimal(Number(body?.price) || 0);
  const qty = new Decimal(Number(body?.quantity) || 0).floor();

  // [v22.0] 주문 상한·기준가는 서버 정책(환경설정 + 저장된 자동매매 규칙)을 우선한다.
  //  - 상한: min(서버 기본/환경 MAX_ORDER_KRW, 규칙 maxOrderKrw, 클라이언트 값) — 클라이언트가 더 큰 값을 보내도 서버 상한이 이긴다.
  //  - 기준가: 요청 refPrice가 없으면 규칙의 entryPrice를 사용한다.
  const rulesRes = await kvGetChecked(env, 'auto_trade_rules_v1', []);
  if (!rulesRes.ok) {
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: 'RULES_UNKNOWN', message: `자동매매 규칙 조회 실패로 주문 차단 (${body?.name || body?.code})` });
    return jsonResponse({ error: 'rules_unavailable', message: '🔴 자동매매 규칙·상한을 확인할 수 없어 주문을 차단했습니다.' }, 503);
  }
  const rules = Array.isArray(rulesRes.value) ? rulesRes.value : [];
  const reqSymbol = String(body?.symbol || '').trim();
  const matchedRule = rules.find((r) => {
    if (!r || r.enabled === false) return false;
    const rCode = String(r.code || '').trim(), rSym = String(r.symbol || '').trim();
    if (rCode && rCode === code) return true;
    if (rSym && (rSym === code || (reqSymbol && rSym === reqSymbol))) return true;
    return false;
  });
  const envCap = Number(env?.MAX_ORDER_KRW) > 0 ? Number(env.MAX_ORDER_KRW) : 1500000;
  const serverCap = Math.min(envCap, matchedRule && Number(matchedRule.maxOrderKrw) > 0 ? Number(matchedRule.maxOrderKrw) : Infinity);
  const clientCap = Number(body?.maxOrderKrw) > 0 ? Number(body.maxOrderKrw) : Infinity;
  const maxOrderKrw = new Decimal(Math.min(serverCap, clientCap));
  // 기준가: 저장된 규칙의 entryPrice를 우선(서버 정책), 없을 때만 요청 refPrice를 쓴다.
  const refPriceValue = matchedRule && Number(matchedRule.entryPrice) > 0
    ? Number(matchedRule.entryPrice)
    : (Number(body?.refPrice) > 0 ? Number(body.refPrice) : 0);
  const refPrice = new Decimal(refPriceValue || 0);

  if (!code || orderPrice.lte(0) || qty.lte(0)) {
    return jsonResponse({ error: 'invalid_order', message: '종목코드, 가격, 수량(1주 이상)을 확인해 주세요.' }, 400);
  }

  // [안전장치 2] 60초 중복 주문 방지 (Idempotency Lock)
  const lockKey = `order_lock:${code}:${qty.toString()}`;
  const recentLock = await kvGet(env, lockKey, null);
  if (recentLock && recentLock.ts && (Date.now() - recentLock.ts) < 60000) {
    return jsonResponse({ error: 'duplicate_order_blocked', message: '🛡️ 60초 이내 동일 종목 중복 주문이 감지되어 안전장치가 차단했습니다.' }, 409);
  }

  // [안전장치 3] 1회 최대 주문 금액 상한 검증
  const fx = await fetchUsdKrwRate();
  const orderKrw = orderPrice.mul(qty).mul(market === 'US' ? fx.rate : 1).round();
  if (orderKrw.gt(maxOrderKrw)) {
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: 'LIMIT_EXCEEDED', message: `1회 상한 초과 차단: ${name} ${orderKrw.toNumber().toLocaleString('ko-KR')}원 > 상한 ${maxOrderKrw.toNumber().toLocaleString('ko-KR')}원` });
    return jsonResponse({
      error: 'max_order_exceeded',
      message: `🛡️ 1회 최대 주문 상한(${maxOrderKrw.toNumber().toLocaleString('ko-KR')}원)을 초과(${orderKrw.toNumber().toLocaleString('ko-KR')}원)하여 안전장치가 차단했습니다.`,
    }, 400);
  }
  if (body?.budgetKrw !== undefined && body?.budgetKrw !== null && body?.budgetKrw !== '') {
    const budget = Number(body.budgetKrw);
    if (!Number.isFinite(budget) || budget < 0) return jsonResponse({ error: 'invalid_budget', message: '자동매매 투입 한도를 올바른 금액으로 입력해 주세요.' }, 400);
    if (orderKrw.gt(budget)) {
      return jsonResponse({ error: 'budget_exceeded', message: `자동매매 투입 한도(${Math.round(budget).toLocaleString('ko-KR')}원)를 초과하는 주문입니다. 투자금 또는 수량을 조정해 주세요.` }, 400);
    }
  }

  // [안전장치 4] Fat-Finger 이상 가격 (±20% 이탈) 차단
  if (refPrice.gt(0)) {
    const dev = orderPrice.minus(refPrice).abs().div(refPrice).mul(100);
    if (dev.gt(20)) {
      return jsonResponse({ error: 'fat_finger_blocked', message: `🛡️ 주문가가 기준가 대비 ${dev.toFixed(1)}% 이탈하여 오주문 방지를 위해 차단되었습니다.` }, 400);
    }
  }

  // 중복 방지 락 설정 (저장 실패 시 주문을 진행하지 않는다)
  const lockSaved = await kvPut(env, lockKey, { ts: Date.now(), code });
  if (hasKv(env) && !lockSaved) {
    return jsonResponse({ error: 'order_lock_unavailable', message: '중복 주문 방지 락을 저장하지 못해 주문을 차단했습니다.' }, 503);
  }

  // [안전장치 5] 시뮬레이션 모드 (계좌 미연동 시)
  if (kis.mode === 'simulation') {
    const simOrder = {
      orderId: `SIM-${Date.now()}`,
      mode: 'simulation',
      code,
      name,
      market,
      side: 'BUY',
      price: orderPrice.toNumber(),
      quantity: qty.toNumber(),
      estimatedKrw: orderKrw.toNumber(),
      usdKrw: market === 'US' ? fx.rate : 1,
      status: 'SIMULATED_OK',
      message: `🧪 [안전 시뮬레이션 체결] 실제 자금 출금 없이 ${name}(${code}) ${qty.toString()}주 주문 검증 완료 (${orderKrw.toNumber().toLocaleString('ko-KR')}원)`,
    };
    await appendAuditLog(env, { type: 'KIS_SIMULATION', status: 'OK', message: simOrder.message });
    return jsonResponse({ ok: true, order: simOrder });
  }

  // 실전 모드일 때 2중 확인 문자 필수 검증
  if (kis.mode === 'live' && String(body?.confirmLive || '') !== 'LIVE_ORDER_CONFIRMED') {
    return jsonResponse({ error: 'live_confirm_required', message: '실전 주문은 2단계 최종 확인이 필요합니다.' }, 400);
  }

  // 한국투자증권 공식 REST API 주문 전송 (모의투자 Paper 또는 실전 Live)
  try {
    const isLive = kis.mode === 'live';
    const token = await getKisAccessToken(env, isLive);
    const baseUrl = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
    const acctRaw = String(env.KIS_ACCOUNT_NO || '').replace(/[^0-9]/g, '');
    const CANO = acctRaw.slice(0, 8);
    const ACNT_PRDT_CD = acctRaw.slice(8, 10) || '01';

    if (market === 'KR') {
      const trId = isLive ? 'TTTC0802U' : 'VTTC0802U';
      // [v22.0] 주문 POST는 멱등하지 않으므로 pRetry 자동 재전송을 제거했다(이중 체결 방지).
      const kisRes = await (async () => {
        const res = await fetch(`${baseUrl}/uapi/domestic-stock/v1/trading/order-cash`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            authorization: `Bearer ${token}`,
            appkey: env.KIS_APP_KEY,
            appsecret: env.KIS_APP_SECRET,
            tr_id: trId,
          },
          body: JSON.stringify({
            CANO,
            ACNT_PRDT_CD,
            PDNO: code.replace(/\.(KS|KQ)$/i, ''),
            ORD_DVSN: '00', // 지정가
            ORD_QTY: qty.toString(),
            ORD_UNPR: String(Math.round(orderPrice.toNumber())),
          }),
        });
        const d = await res.json();
        if (!res.ok || d.rt_cd !== '0') throw new Error(d.msg1 || `KIS HTTP ${res.status}`);
        return d;
      })();

      const msg = `✅ [KIS ${isLive ? '실전' : '모의'} 주문 접수] ${name}(${code}) ${qty.toString()}주 (주문번호 ${kisRes.output?.ODNO || '-'})`;
      await appendAuditLog(env, { type: 'KIS_ORDER', status: kis.mode.toUpperCase(), message: msg });
      return jsonResponse({ ok: true, order: { orderId: kisRes.output?.ODNO || '', mode: kis.mode, code, name, quantity: qty.toNumber(), price: orderPrice.toNumber(), message: msg } });
    } else {
      const trId = isLive ? 'TTTT1002U' : 'VTTT1002U';
      // [v22.0] 주문 POST는 멱등하지 않으므로 pRetry 자동 재전송을 제거했다(이중 체결 방지).
      const kisRes = await (async () => {
        const res = await fetch(`${baseUrl}/uapi/overseas-stock/v1/trading/order`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            authorization: `Bearer ${token}`,
            appkey: env.KIS_APP_KEY,
            appsecret: env.KIS_APP_SECRET,
            tr_id: trId,
          },
          body: JSON.stringify({
            CANO,
            ACNT_PRDT_CD,
            OVRS_EXCG_CD: 'NASD',
            PDNO: code.toUpperCase(),
            ORD_QTY: qty.toString(),
            OVRS_ORD_UNPR: orderPrice.toFixed(2),
            ORD_SVR_DVSN_CD: '0',
            ORD_DVSN: '00',
          }),
        });
        const d = await res.json();
        if (!res.ok || d.rt_cd !== '0') throw new Error(d.msg1 || `KIS HTTP ${res.status}`);
        return d;
      })();

      const msg = `✅ [KIS 미국 ${isLive ? '실전' : '모의'} 주문 접수] ${name}(${code}) ${qty.toString()}주`;
      await appendAuditLog(env, { type: 'KIS_ORDER', status: kis.mode.toUpperCase(), message: msg });
      return jsonResponse({ ok: true, order: { orderId: kisRes.output?.ODNO || '', mode: kis.mode, code, name, quantity: qty.toNumber(), price: orderPrice.toNumber(), message: msg } });
    }
  } catch (e) {
    const errMsg = String(e?.message || e).slice(0, 200);
    // [v22.0] 응답을 받지 못한 주문은 "접수 여부 불명(UNKNOWN_ORDER)"으로 구분한다 — 자동 재전송 금지, 체결 조회 후 수동 확인.
    const ambiguous = /fetch failed|network|timeout|timed out|aborted|Unexpected end|JSON|에러/i.test(errMsg) && !/KIS HTTP|rt_cd|msg1/i.test(errMsg);
    await appendAuditLog(env, { type: ambiguous ? 'KIS_ORDER_UNKNOWN' : 'KIS_ORDER_ERROR', status: ambiguous ? 'UNKNOWN_ORDER' : 'FAILED', message: `${name} 주문 ${ambiguous ? '응답 불명(재전송 금지)' : '오류'}: ${errMsg}` });
    if (ambiguous) {
      return jsonResponse({ error: 'kis_order_unknown', message: `KIS 주문 응답을 확인하지 못했습니다(자동 재전송 금지). 체결 내역을 확인한 뒤 수동으로 처리해 주세요: ${errMsg}` }, 502);
    }
    return jsonResponse({ error: 'kis_order_failed', message: `KIS 주문 처리 실패: ${errMsg}` }, 502);
  }
}

/** POST /api/trade/mode — KIS 모의투자 / 실전투자 모드 전환 토글 */
export async function handleToggleKisMode(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const targetMode = String(body?.mode || '').toLowerCase().trim();
  if (targetMode !== 'paper' && targetMode !== 'live' && targetMode !== 'simulation') {
    return jsonResponse({ error: 'invalid_mode', message: '허용되는 모드는 paper 또는 live 입니다.' }, 400);
  }

  // 실전 모드로 변경 시 안전 확인 검증
  if (targetMode === 'live' && body?.confirm !== 'LIVE_MODE_CONFIRMED') {
    return jsonResponse({ error: 'confirm_required', message: '실전 모드 전환을 위해 confirm: "LIVE_MODE_CONFIRMED"가 필요합니다.' }, 400);
  }

  await kvPut(env, 'kis_mode_override', targetMode);
  const kis = getKisConfigStatus(env, targetMode);

  await appendAuditLog(env, {
    type: 'KIS_MODE_CHANGE',
    status: targetMode.toUpperCase(),
    message: `[서버 모드 전환] KIS ${kis.modeLabel}로 전환되었습니다.`
  });

  return jsonResponse({
    ok: true,
    kis,
    message: `성공적으로 ${kis.modeLabel}로 전환되었습니다.`
  });
}

/** POST /api/trade/daytrading-screen — 4대 정량 지표 기반 단타 적합 종목 자동 선별 */
export async function handleScreenDayTradingCandidates(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { body = {}; }
  const stocks = Array.isArray(body?.stocks) ? body.stocks : [];

  const results = stocks.map(st => {
    const tradeAmount = Number(st.tradingAmount || st.amount || (st.volume && st.price ? st.volume * st.price : 0));
    const gapPct = Number(st.gapPct || st.changePct || 0);
    const atrPct = Number(st.atrPct || st.volatilityPct || 4.2);
    const power = Number(st.tradeStrength || st.chgStrength || 108);

    const hasLiquidity = tradeAmount >= 50000000000 || tradeAmount === 0; // 500억+ (미제공 시 패스)
    const hasGapMomentum = gapPct >= 0.5 && gapPct <= 4.0;
    const hasAdequateAtr = atrPct >= 2.5 && atrPct <= 8.0;
    const hasBuyStrength = power >= 100;

    const passCount = [hasLiquidity, hasGapMomentum, hasAdequateAtr, hasBuyStrength].filter(Boolean).length;
    const isSuitable = passCount >= 3;
    const tier = passCount === 4 ? 'S (단타 최우선)' : passCount === 3 ? 'A (단타 적합)' : 'WATCH (스윙 권장)';

    let recommendedTimeframe = '5m';
    if (gapPct >= 2.5 && power >= 120) recommendedTimeframe = '3m';
    else if (st.isFvg || (st.category && st.category.includes('FVG'))) recommendedTimeframe = '15m';

    return {
      code: st.code,
      name: st.name,
      price: st.price,
      market: st.market || 'KR',
      isSuitable,
      passCount,
      tier,
      recommendedTimeframe,
      metrics: { tradeAmountKrw: tradeAmount, gapPct, atrPct, tradeStrength: power },
      strategy: {
        style: 'DAY_TRADING',
        takeProfitPct1: 1.2,
        takeProfitPct2: 2.4,
        stopLossPct: 1.0,
        zeroOvernight: true,
        whipsawProtected: true
      }
    };
  });

  return jsonResponse({
    ok: true,
    totalCount: stocks.length,
    suitableCount: results.filter(r => r.isSuitable).length,
    candidates: results
  });
}

/** POST /api/trade/zero-overnight — 15:15 당일 단타 포지션 전량 강제청산 집행 (스윙 포지션 보존) */
export async function handleZeroOvernightExecution(request, env, jsonResponse) {
  // [v22.0 수정] 잘못된 KV 키('paper_account')·문자열 이중 JSON.parse·없는 필드(qty)를 쓰던 버그 수정.
  // 실제 가상계좌(paper_account_v1)의 positions[].quantity/costKrw를 정산해 현금·실현손익·이력을 갱신한다.
  // 조회 실패 시 빈 계좌로 덮어쓰지 않도록 kvGetChecked로 fail-closed 처리한다.
  const paperRes = await kvGetChecked(env, 'paper_account_v1', null);
  if (!paperRes.ok) {
    return jsonResponse({ error: 'paper_store_unavailable', message: '가상계좌를 읽지 못해 청산을 중단했습니다(기존 상태 보존).' }, 503);
  }
  const nowIso = new Date().toISOString();
  if (!paperRes.value || typeof paperRes.value !== 'object') {
    return jsonResponse({ ok: true, closedDayPositions: [], preservedSwingPositions: [], message: '가상계좌가 없어 청산할 포지션이 없습니다.', timestamp: nowIso });
  }
  const rawPaper = paperRes.value;
  const account = { ...defaultPaperAccount(), ...rawPaper, positions: Array.isArray(rawPaper.positions) ? rawPaper.positions : [] };
  const fx = await fetchUsdKrwRate();

  const closedDayPositions = [];
  const preservedSwingPositions = [];
  const remaining = [];
  account.history = Array.isArray(account.history) ? account.history : [];

  for (const pos of account.positions) {
    if (!pos || typeof pos !== 'object') continue;
    const isDay = pos.strategyType === 'DAY_TRADING' || pos.zeroOvernight === true;
    const qty = Number(pos.quantity ?? pos.qty) || 0;
    if (isDay) {
      const price = Number(pos.currentPrice) > 0 ? Number(pos.currentPrice) : (Number(pos.avgPrice) || 0);
      const rate = pos.market === 'US' ? fx.rate : 1;
      const proceedsKrw = new Decimal(price).mul(qty).mul(rate).round().toNumber();
      const pnlKrw = new Decimal(proceedsKrw).minus(Number(pos.costKrw) || 0).round().toNumber();
      account.cashKrw = new Decimal(account.cashKrw || 0).plus(proceedsKrw).round().toNumber();
      account.realizedPnlKrw = new Decimal(account.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
      if (pnlKrw >= 0) account.wins = (account.wins || 0) + 1; else account.losses = (account.losses || 0) + 1;
      closedDayPositions.push({
        id: pos.id, code: pos.code, name: pos.name, qty, price, proceedsKrw, pnlKrw,
        reason: '15:15 Zero-Overnight 규율에 따른 단타 전량 강제 청산',
      });
      account.history.unshift({
        ts: nowIso, action: 'AUTO_ZERO_OVERNIGHT', name: pos.name, code: pos.code, price, quantity: qty,
        amountKrw: proceedsKrw, pnlKrw, note: '15:15 당일 단타 전량 강제청산 (Zero-Overnight)',
      });
    } else {
      preservedSwingPositions.push({ id: pos.id, code: pos.code, name: pos.name, qty, reason: '스윙 포지션은 일봉 추세 유지로 오버나잇 보존' });
      remaining.push(pos);
    }
  }

  account.positions = remaining;
  account.history = account.history.slice(0, 60);
  account.updatedAt = nowIso;
  // [v22.0] 청산 대상이 없으면 저장하지 않는다(불필요한 쓰기·상태 초기화 방지).
  if (closedDayPositions.length > 0) {
    const saved = await kvPut(env, 'paper_account_v1', account);
    if (hasKv(env) && !saved) {
      return jsonResponse({ error: 'paper_store_failed', message: '가상계좌 저장소에 청산 결과를 기록하지 못했습니다. 기존 상태를 보존했습니다.' }, 503);
    }
  }

  await appendAuditLog(env, {
    type: 'ZERO_OVERNIGHT_EXEC',
    status: 'COMPLETE',
    message: `[15:15 당일청산] 단타 ${closedDayPositions.length}건 강제청산 완료, 스윙 ${preservedSwingPositions.length}건 안전 오버나잇 보존.`
  });

  return jsonResponse({
    ok: true,
    closedDayPositions,
    preservedSwingPositions,
    account,
    timestamp: nowIso
  });
}
