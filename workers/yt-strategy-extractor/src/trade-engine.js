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
import { checkPinEnabled, requirePinEnabled } from './security.js';
import { OBSERVATION_ONLY_BLOCK_REASON, detectStrategyObservation, isAdoptStrategy } from './strategy-policy.js';
import {
  hashText,
  hasCoordinator,
  claimCoordinatorLock,
  claimKvLock,
  releaseOrderLock,
  withStateMutation,
  idemBegin,
  idemFinish,
} from './kv-concurrency.js';

const DEFAULT_USD_KRW = 1450;
const MAX_RULES = 30;
const MAX_PAPER_POSITIONS = 30;
const MAX_AUDIT_LOGS = 50;

// ==========================================
// [v22.10] KIS 모의·실전 자격증명 슬롯 분리
//  · 모의투자(paper): KIS_PAPER_APP_KEY / KIS_PAPER_APP_SECRET / KIS_PAPER_ACCOUNT_NO
//  · 실전(live)     : KIS_LIVE_APP_KEY / KIS_LIVE_APP_SECRET / KIS_LIVE_ACCOUNT_NO
//  · 레거시 호환    : KIS_APP_KEY / KIS_APP_SECRET / KIS_ACCOUNT_NO
//    → 해당 모드의 전용 슬롯이 아예 없을 때만(absent) 폴백한다. 전용 슬롯이 일부만 있으면
//      설정 오류(incomplete)로 보고 레거시·다른 모드 키로 조용히 섞어 쓰지 않는다.
//  · 키·계좌 값은 절대 로그·응답에 싣지 않는다(불리언·출처 라벨·마스킹 계좌만 노출).
// ==========================================
const KIS_CREDENTIAL_SLOTS = Object.freeze({
  paper: Object.freeze({ key: 'KIS_PAPER_APP_KEY', secret: 'KIS_PAPER_APP_SECRET', account: 'KIS_PAPER_ACCOUNT_NO' }),
  live: Object.freeze({ key: 'KIS_LIVE_APP_KEY', secret: 'KIS_LIVE_APP_SECRET', account: 'KIS_LIVE_ACCOUNT_NO' }),
  legacy: Object.freeze({ key: 'KIS_APP_KEY', secret: 'KIS_APP_SECRET', account: 'KIS_ACCOUNT_NO' }),
});

export const KIS_CREDENTIAL_SOURCE = Object.freeze({
  DEDICATED_PAPER: 'dedicated_paper',
  DEDICATED_LIVE: 'dedicated_live',
  LEGACY_FALLBACK: 'legacy_fallback',
  NONE: 'none',
});

function readKisSlot(env, names) {
  const key = String(env?.[names.key] ?? '').trim();
  const secret = String(env?.[names.secret] ?? '').trim();
  const account = String(env?.[names.account] ?? '').trim();
  const present = [key, secret, account].filter(Boolean).length;
  const state = present === 0 ? 'absent' : (present === 3 ? 'complete' : 'incomplete');
  return { state, key, secret, account };
}

/** 모드별 KIS 자격증명을 해석한다(전용 슬롯 우선, 없을 때만 레거시 폴백). 반환값은 비밀값을 포함하므로 외부 응답에 그대로 쓰지 않는다. */
export function resolveKisCredentials(env, mode = 'paper') {
  const target = String(mode || '').toLowerCase() === 'live' ? 'live' : 'paper';
  const paperSlot = readKisSlot(env, KIS_CREDENTIAL_SLOTS.paper);
  const liveSlot = readKisSlot(env, KIS_CREDENTIAL_SLOTS.live);
  const legacySlot = readKisSlot(env, KIS_CREDENTIAL_SLOTS.legacy);

  const hasPaperCredentials = paperSlot.state === 'complete' || (paperSlot.state === 'absent' && legacySlot.state === 'complete');
  const hasLiveCredentials = liveSlot.state === 'complete' || (liveSlot.state === 'absent' && legacySlot.state === 'complete');

  let source = KIS_CREDENTIAL_SOURCE.NONE;
  let slot = null;
  let warning = null;
  if (target === 'paper') {
    if (paperSlot.state === 'complete') { source = KIS_CREDENTIAL_SOURCE.DEDICATED_PAPER; slot = paperSlot; }
    else if (paperSlot.state === 'incomplete') warning = 'paper_slot_incomplete';
    else if (legacySlot.state === 'complete') { source = KIS_CREDENTIAL_SOURCE.LEGACY_FALLBACK; slot = legacySlot; }
    else if (legacySlot.state === 'incomplete') warning = 'legacy_slot_incomplete';
  } else {
    if (liveSlot.state === 'complete') { source = KIS_CREDENTIAL_SOURCE.DEDICATED_LIVE; slot = liveSlot; }
    else if (liveSlot.state === 'incomplete') warning = 'live_slot_incomplete';
    else if (legacySlot.state === 'complete') { source = KIS_CREDENTIAL_SOURCE.LEGACY_FALLBACK; slot = legacySlot; }
    else if (legacySlot.state === 'incomplete') warning = 'legacy_slot_incomplete';
  }

  return {
    mode: target,
    appKey: slot ? slot.key : '',
    appSecret: slot ? slot.secret : '',
    accountNo: slot ? slot.account : '',
    hasCredentials: Boolean(slot),
    hasPaperCredentials,
    hasLiveCredentials,
    credentialSource: source,
    warning,
  };
}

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

async function kvPut(env, key, val, opts = null) {
  if (!hasKv(env)) return false;
  try {
    const ttl = opts && Number(opts.expirationTtl) > 0 ? Math.max(60, Math.round(Number(opts.expirationTtl))) : null;
    if (ttl) await env.LEARNING_KV.put(key, JSON.stringify(val), { expirationTtl: ttl });
    else await env.LEARNING_KV.put(key, JSON.stringify(val));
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

/** [v22.1] 종목코드 정규화 — 규칙 매칭·중복 락·KIS 전송이 같은 표기를 쓰도록 통일한다. */
export function canonicalCode(code, market = 'KR') {
  const raw = String(code || '').trim();
  if (!raw) return '';
  if (String(market).toUpperCase() === 'US') return raw.toUpperCase().slice(0, 20);
  return raw.replace(/\.(KS|KQ)$/i, '').slice(0, 20);
}

/** [v22.1] KRX 2023 호가단위. */
export function krxTickSize(price) {
  const p = Number(price);
  if (!(p > 0)) return 1;
  if (p < 2000) return 1;
  if (p < 5000) return 5;
  if (p < 20000) return 10;
  if (p < 50000) return 50;
  if (p < 200000) return 100;
  if (p < 500000) return 500;
  return 1000;
}

/** [v22.1] 매수 지정가를 실제 전송 가능한 호가로 내림 보정한다(검증가=전송가 일치). */
export function normalizeOrderPrice(priceDec, market = 'KR') {
  const d = priceDec instanceof Decimal ? priceDec : new Decimal(Number(priceDec) || 0);
  if (String(market).toUpperCase() === 'KR') {
    const p = d.toNumber();
    if (!(p > 0)) return new Decimal(0);
    const tick = krxTickSize(p);
    return new Decimal(Math.floor(p / tick) * tick);
  }
  return d.toDecimalPlaces(2, Decimal.ROUND_DOWN);
}

/** [v22.1] KIS 해외거래소 코드 매핑(NASD/NYSE/AMEX). 매수·잔고 조회가 같은 규칙을 쓴다. */
export function kisOverseasExchange(raw) {
  const x = String(raw || '').toUpperCase().trim();
  if (x === 'NYSE' || x === 'NYS') return 'NYSE';
  if (x === 'AMEX' || x === 'ASE') return 'AMEX';
  if (x === 'NASD' || x === 'NASDAQ' || x === 'NAS') return 'NASD';
  return null;
}

/**
 * [v22.3] DO 멱등성 저널 마감·해제 재시도. 통신 실패를 성공처럼 무시하지 않는다.
 *  - ACCEPTED/SIMULATED/UNKNOWN/PENDING 승격: 반드시 updated===true 여야 성공.
 *  - RELEASED: 내 레코드가 아니거나 이미 없으면(updated:false) 그 사실을 결과로 돌려준다.
 */
async function idemFinishRetry(env, key, owner, state, patch = {}, expiresAt = null, attempts = 3) {
  let last = { ok: false, updated: false };
  for (let i = 0; i < attempts; i += 1) {
    last = await idemFinish(env, key, owner, state, patch, expiresAt);
    if (last.ok && (state === 'RELEASED' ? true : last.updated === true)) break;
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return last;
}

/** [v22.3] 가상계좌 상태 손상 판정 — 최상위 객체 여부와 positions/history 배열 형식을 검사한다. */
function paperAccountCorrupt(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return true;
  if (value.positions !== undefined && !Array.isArray(value.positions)) return true;
  if (value.history !== undefined && !Array.isArray(value.history)) return true;
  return false;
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
  const paperCreds = resolveKisCredentials(env, 'paper');
  const liveCreds = resolveKisCredentials(env, 'live');
  const hasAnyCredentials = paperCreds.hasCredentials || liveCreds.hasCredentials;
  const rawMode = String(overrideMode || env?.KIS_MODE || '').toLowerCase().trim();
  let mode = 'simulation';
  if (hasAnyCredentials) {
    // [v22.0 수정] 'simulation' 오버라이드가 paper로 강제되던 버그 수정 — 키가 있어도 시뮬레이션을 선택할 수 있다.
    mode = rawMode === 'live' ? 'live' : (rawMode === 'simulation' ? 'simulation' : 'paper');
  }
  const activeCreds = mode === 'live' ? liveCreds : (mode === 'paper' ? paperCreds : null);
  const hasModeCredentials = Boolean(activeCreds && activeCreds.hasCredentials);
  const acct = activeCreds && activeCreds.hasCredentials ? activeCreds.accountNo : '';
  const maskedAccount = mode !== 'simulation' && hasModeCredentials && acct.length >= 4
    ? `****-${acct.slice(-4)}`
    : '미연동 (시뮬레이션 모드)';
  return {
    hasKisCredentials: hasModeCredentials,
    hasPaperCredentials: paperCreds.hasCredentials,
    hasLiveCredentials: liveCreds.hasCredentials,
    // 'dedicated_paper' | 'dedicated_live' | 'legacy_fallback' | 'none' (현재 모드에 실제로 쓰일 자격증명 출처)
    credentialSource: activeCreds ? activeCreds.credentialSource : KIS_CREDENTIAL_SOURCE.NONE,
    credentialsWarning: activeCreds ? activeCreds.warning : null,
    mode, // 'simulation' | 'paper' | 'live'
    modeLabel: mode === 'live' ? 'KIS 실전 계좌' : (mode === 'paper' ? 'KIS 모의투자 계좌' : '안전 시뮬레이션 (계좌 미연동)'),
    maskedAccount,
  };
}

/** [v22.10] 실전 전환 준비 상태 요약 — 비밀값 없이 각 게이트 통과 여부만 보여준다. */
function buildLiveReadyCheck(kis, killSwitch, authCfgRes, libraryRes) {
  const cfg = authCfgRes && authCfgRes.ok ? authCfgRes.value : null;
  const pinConfigured = Boolean(cfg && typeof cfg === 'object' && !Array.isArray(cfg) && cfg.enabled === true);
  const library = libraryRes && libraryRes.ok && Array.isArray(libraryRes.value) ? libraryRes.value : [];
  const adoptStrategyCount = library.filter((it) => isAdoptStrategy(it)).length;
  const checks = {
    pinConfigured,
    hasLiveCredentials: Boolean(kis.hasLiveCredentials),
    killSwitchInactive: !(killSwitch && killSwitch.active === true),
    adoptStrategyAvailable: adoptStrategyCount > 0,
  };
  const blockingReasons = [];
  if (!checks.pinConfigured) blockingReasons.push('pin_not_configured');
  if (!checks.hasLiveCredentials) blockingReasons.push('live_credentials_missing');
  if (!checks.killSwitchInactive) blockingReasons.push('kill_switch_active');
  if (!checks.adoptStrategyAvailable) blockingReasons.push('adopt_strategy_unavailable');
  return {
    ready: blockingReasons.length === 0,
    ...checks,
    adoptStrategyCount,
    blockingReasons,
    checkedAt: new Date().toISOString(),
  };
}

/** GET /api/trade/status (PIN 잠금 활성 & 미인증 시 민감 계좌·감사로그 자동 마스킹) */
export async function handleTradeStatus(env, jsonResponse, isAuthorized = true) {
  const [fx, killSwitch, rules, paper, audit, modeOverride, authCfgRes, libraryRes] = await Promise.all([
    fetchUsdKrwRate(),
    kvGet(env, 'trade_kill_switch', { active: false, reason: '', updatedAt: null }),
    kvGet(env, 'auto_trade_rules_v1', []),
    kvGet(env, 'paper_account_v1', defaultPaperAccount()),
    kvGet(env, 'trade_audit_log', []),
    kvGet(env, 'kis_mode_override', null),
    kvGetChecked(env, 'auth_config_v1', null),
    kvGetChecked(env, 'saved_strategies', []),
  ]);

  const kis = getKisConfigStatus(env, modeOverride);
  const activeRules = (Array.isArray(rules) ? rules : []).filter((r) => r && r.enabled).length;
  const liveReadyCheck = buildLiveReadyCheck(kis, killSwitch, authCfgRes, libraryRes);

  return jsonResponse({
    ok: true,
    lockedView: !isAuthorized,
    mathEngine: 'MikeMcl/decimal.js@10.6.0',
    retryEngine: 'sindresorhus/p-retry@9.0.0',
    usdKrw: fx.rate,
    usdKrwSource: fx.source,
    kis: isAuthorized ? kis : {
      hasKisCredentials: kis.hasKisCredentials,
      hasPaperCredentials: kis.hasPaperCredentials,
      hasLiveCredentials: kis.hasLiveCredentials,
      credentialSource: kis.credentialSource,
      mode: kis.mode,
      modeLabel: kis.modeLabel,
      maskedAccount: '🔒 보안 잠금됨',
    },
    liveReadyCheck,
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
  // [v22.1] active 누락·null·문자열을 Boolean()으로 해석하면 {"reason":"..."} 같은 요청이 킬스위치를 해제시킨다.
  if (typeof body?.active !== 'boolean') {
    return jsonResponse({ error: 'invalid_request', message: '킬스위치 요청에는 active: true/false 불리언 값이 필요합니다.' }, 400);
  }
  const active = body.active;
  const reason = String(body?.reason || (active ? '사용자 긴급 킬스위치 가동' : '사용자 킬스위치 해제')).slice(0, 120);
  const state = { active, reason, updatedAt: new Date().toISOString() };
  // [v22.1] 저장소 미연결 시 해제 성공을 응답하지 않는다.
  if (!hasKv(env)) {
    return jsonResponse({ ok: false, error: 'kill_switch_store_failed', message: '킬스위치 저장소가 연결되지 않아 상태를 저장하지 못했습니다.' }, 503);
  }
  // [v22.3] PIN 미설정 시 킬스위치 조작(민감 API)을 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;
  const saved = await kvPut(env, 'trade_kill_switch', state);
  // [v22.0] 저장 실패를 성공으로 응답하지 않는다(fail-closed). 실제 반영된 결과만 감사 로그에 남긴다.
  if (!saved) {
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

/** [v22.3] withStateMutation 가드 오류를 가상계좌 기존 오류 코드로 변환한다. */
function paperGuardError(guarded, jsonResponse) {
  if (!guarded || !guarded.error) return null;
  if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
    return jsonResponse({
      error: 'paper_conflict',
      message: guarded.message || '가상계좌를 다른 요청이 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.',
    }, 409);
  }
  if (guarded.error === 'state_write_failed' || guarded.error === 'state_store_unavailable' || guarded.error === 'state_coordinator_unavailable') {
    return jsonResponse({ error: 'paper_store_failed', message: '가상계좌 저장소에 기록하지 못했습니다.' }, 503);
  }
  return jsonResponse({ error: 'paper_store_unavailable', message: '가상계좌를 읽지 못해 작업을 중단했습니다(기존 상태 보존).' }, 503);
}

export async function handleResetPaperAccount(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const seed = Math.max(100000, Math.min(10000000000, Math.round(Number(body?.initialSeedKrw) || 10000000)));
  const fresh = defaultPaperAccount(seed);
  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증.
  //  · 초기화는 명시적 복구 수단이므로 손상된 기존 값(JSON 손상·형식 오류)을 덮어쓸 수 있다(allowCorrupt).
  const guarded = await withStateMutation(env, 'paper_account_v1', null, async () => ({ write: true, value: fresh }), { allowCorrupt: true });
  const guardErr = paperGuardError(guarded, jsonResponse);
  if (guardErr) return guardErr;
  await appendAuditLog(env, { type: 'PAPER_RESET', status: 'OK', message: `가상 계좌 시드 ${seed.toLocaleString('ko-KR')}원으로 초기화` });
  return jsonResponse({ ok: true, account: fresh, guard: guarded.guard });
}

export async function handlePaperBuy(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }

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
  const exchangeHint = String(body?.exchange || '').toUpperCase();

  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증.
  const guarded = await withStateMutation(env, 'paper_account_v1', () => defaultPaperAccount(), async ({ value, exists }) => {
    // [v22.3] JSON 은 유효하지만 기대 형식이 아닌 손상 상태(null·배열·잘못된 positions 등)를 기본 계좌로 덮어쓰지 않는다.
    if (exists && paperAccountCorrupt(value)) {
      return { write: false, status: 503, body: { error: 'paper_store_corrupt', message: '가상계좌 데이터 형식이 올바르지 않아 매수를 중단했습니다(기존 상태 보존).' } };
    }
    const paper = value && typeof value === 'object' ? value : defaultPaperAccount();
    if (costKrw > Number(paper.cashKrw || 0)) {
      return {
        write: false, status: 400,
        body: {
          error: 'insufficient_paper_cash',
          message: `가상 계좌 현금(${Math.round(paper.cashKrw).toLocaleString('ko-KR')}원)이 부족합니다(필요 금액: ${costKrw.toLocaleString('ko-KR')}원).`,
        },
      };
    }
    paper.positions = Array.isArray(paper.positions) ? paper.positions : [];
    // [v22.0 수정] 31번째 매수에서 가장 오래된 포지션을 대금 정산 없이 잘라내던 문제 — 초과 시 새 매수를 거부한다.
    if (paper.positions.length >= MAX_PAPER_POSITIONS) {
      return {
        write: false, status: 400,
        body: { error: 'max_positions_reached', message: `가상 보유 종목이 최대 ${MAX_PAPER_POSITIONS}개에 도달해 새 매수를 거부했습니다(기존 포지션·현금 그대로 보존).` },
      };
    }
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
    return { write: true, value: paper, position: pos };
  });
  const guardErr = paperGuardError(guarded, jsonResponse);
  if (guardErr) return guardErr;
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status);
  const pos = guarded.position;
  const paper = guarded.value;
  await appendAuditLog(env, { type: 'PAPER_BUY', status: 'FILLED', message: `[가상 매수] ${name}(${code}) ${pos.quantity}주 @ ${pos.avgPrice} (${costKrw.toLocaleString('ko-KR')}원)` });
  return jsonResponse({ ok: true, position: pos, account: paper, guard: guarded.guard });
}

/** POST /api/paper-trade/evaluate — 실시간 시세로 가상 보유 종목 자동 익절/손절 평가 */
export async function handlePaperEvaluate(env, jsonResponse) {
  const fx = await fetchUsdKrwRate();
  // [v22.3] KV 비원자성 방어 — DO 락(가능 시, 30초 TTL) + strict read + 쓰기 직전 revision 재검증.
  const guarded = await withStateMutation(env, 'paper_account_v1', () => defaultPaperAccount(), async ({ value, exists }) => {
  if (exists && paperAccountCorrupt(value)) {
    return { write: false, status: 503, body: { error: 'paper_store_corrupt', message: '가상계좌 데이터 형식이 올바르지 않아 평가를 중단했습니다(기존 상태 보존).' } };
  }
  const paper = value && typeof value === 'object' ? value : defaultPaperAccount();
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
  return { write: true, value: paper, events, totalEvalKrw };
  }, { lockTtlMs: 30000, lockWaitMs: 1500 });
  const guardErr = paperGuardError(guarded, jsonResponse);
  if (guardErr) return guardErr;
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status || 503);
  const paper = guarded.value;
  const events = guarded.events;
  const totalEvalKrw = guarded.totalEvalKrw;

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
    guard: guarded.guard,
  });
}

export async function handlePaperClosePosition(posId, env, jsonResponse) {
  const cleanId = String(posId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const fx = await fetchUsdKrwRate();
  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증.
  const guarded = await withStateMutation(env, 'paper_account_v1', () => defaultPaperAccount(), async ({ value, exists }) => {
    if (exists && paperAccountCorrupt(value)) {
      return { write: false, status: 503, body: { error: 'paper_store_corrupt', message: '가상계좌 데이터 형식이 올바르지 않아 청산을 중단했습니다(기존 상태 보존).' } };
    }
    const paper = value && typeof value === 'object' ? value : defaultPaperAccount();
    const target = (paper.positions || []).find((p) => p.id === cleanId);
    if (!target) return { write: false, status: 404, body: { error: 'not_found', message: '해당 가상 포지션을 찾지 못했습니다.' } };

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
    return { write: true, value: paper, closedPnlKrw: pnlKrw };
  }, { lockTtlMs: 15000, lockWaitMs: 1500 });
  const guardErr = paperGuardError(guarded, jsonResponse);
  if (guardErr) return guardErr;
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status);
  return jsonResponse({ ok: true, closedPnlKrw: guarded.closedPnlKrw, account: guarded.value, guard: guarded.guard });
}

// ==========================================
// C안: 한국투자증권(KIS) 자동매매 규칙 관리 & 6중 안전 주문 실행
// ==========================================
export async function handleGetAutoTradeRules(request, env, jsonResponse) {
  // [v22.3] PIN 미설정 시 민감 거래 API(자동매매 규칙 조회)를 fail-closed 로 차단한다.
  //  · request 를 함께 넘겨 PIN 활성 상태면 같은 설정 기준으로 JWT 도 반드시 검증한다(이중 조회 경쟁 차단).
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;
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

/**
 * [v22.10] 매매법 실행 자격 게이트 — 관찰 전용(observationOnly)·HOLD·QUARANTINE 매매법은 자동매매/실주문에서 하드 차단한다.
 *  · 1) 이름 앞 배지([HOLD·관찰] 등)는 KV 없이도 즉시 차단한다.
 *  · 2) 보관함(saved_strategies)에서 strategyId/strategyName 으로 찾은 항목의 플래그·상태·등급을 판정한다.
 *  · 3) 보관함을 읽지 못했는데 매매법 참조가 있으면 fail-closed(503 strategy_policy_unavailable).
 * 반환: { blocked, error, status, reasons, matchedId, matchedName, strategyName, message? }
 */
export async function evaluateStrategyOrderPolicy(env, { strategyId = '', strategyName = '' } = {}) {
  const sid = String(strategyId || '').trim();
  const sname = String(strategyName || '').trim();
  const base = { blocked: false, error: null, status: 200, reasons: [], matchedId: null, matchedName: null, strategyName: sname || null };
  if (sname) {
    const direct = detectStrategyObservation({ name: sname });
    if (direct.observationOnly) {
      return {
        ...base, blocked: true, error: OBSERVATION_ONLY_BLOCK_REASON, status: 409, reasons: direct.reasons,
        message: `🛑 [${sname}] 은(는) 관찰 전용(HOLD·관찰) 매매법이라 자동매매·실주문에 사용할 수 없습니다. ADOPT 등급으로 승격된 매매법만 주문할 수 있습니다.`,
      };
    }
  }
  if (!sid && !sname) return base;
  if (!hasKv(env)) return base; // KV 미연동은 안전 시뮬레이션 경로(다른 게이트가 실제 주문을 차단) — 배지 검사만 적용
  const libRes = await kvGetChecked(env, 'saved_strategies', []);
  if (!libRes.ok) {
    return {
      ...base, blocked: true, error: 'strategy_policy_unavailable', status: 503,
      message: '🔴 매매법 실행 자격(관찰 전용 여부)을 확인할 수 없어 주문을 차단했습니다. 잠시 후 다시 시도해 주세요.',
    };
  }
  const list = Array.isArray(libRes.value) ? libRes.value : [];
  const target = list.find((it) => {
    if (!it || typeof it !== 'object') return false;
    if (sid && String(it.id || '') === sid) return true;
    if (sname && (String(it.name || '') === sname || String(it.strategy?.name || '') === sname)) return true;
    return false;
  });
  if (!target) return base;
  const verdict = detectStrategyObservation(target);
  const matchName = String(target.name || target.strategy?.name || sname || '').slice(0, 80);
  if (verdict.observationOnly) {
    return {
      ...base, blocked: true, error: OBSERVATION_ONLY_BLOCK_REASON, status: 409, reasons: verdict.reasons,
      matchedId: target.id || null, matchedName: matchName,
      message: `🛑 [${matchName}] 은(는) 관찰 전용·보류(HOLD/QUARANTINE) 매매법으로 표시되어 있어 자동매매·실주문이 차단되었습니다(${verdict.reasons.join(', ')}). ADOPT 등급으로 승격된 매매법만 주문할 수 있습니다.`,
    };
  }
  return { ...base, matchedId: target.id || null, matchedName: matchName };
}

export async function handleSaveAutoTradeRule(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  // [v22.3] PIN 미설정 시 민감 거래 API(자동매매 규칙 저장)를 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;
  // [v22.10] 관찰 전용(observationOnly)·HOLD·QUARANTINE 매매법은 자동매매 규칙 예약 단계에서도 거부한다.
  const ruleStrategyNameInput = String(body?.strategyName || '').trim();
  const ruleStrategyIdInput = String(body?.strategyId || body?.strategy_id || '').trim();
  if (ruleStrategyNameInput || ruleStrategyIdInput) {
    const policy = await evaluateStrategyOrderPolicy(env, { strategyId: ruleStrategyIdInput, strategyName: ruleStrategyNameInput });
    if (policy.blocked) {
      return jsonResponse({ error: policy.error, reason: policy.error, message: policy.message, reasons: policy.reasons, strategyName: policy.strategyName }, policy.status);
    }
  }
  const modeOverride = await kvGet(env, 'kis_mode_override', null);
  const ruleMarket = String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const ruleCode = canonicalCode(body?.code || body?.symbol, ruleMarket);
  // [v22.3] 미국 규칙은 거래소를 명시해야 한다 — 기본값 추정(NASD) 금지.
  let ruleExchange = null;
  if (ruleMarket === 'US') {
    const exchRaw = body?.exchange;
    if (exchRaw === undefined || exchRaw === null || String(exchRaw).trim() === '') {
      return jsonResponse({
        error: 'exchange_required',
        message: '미국 종목 자동매매 규칙에는 거래소(exchange: NASD·NYSE·AMEX)를 반드시 명시해야 합니다.',
        allowedExchanges: ['NASD', 'NYSE', 'AMEX'],
      }, 400);
    }
    ruleExchange = kisOverseasExchange(exchRaw);
    if (!ruleExchange) {
      return jsonResponse({ error: 'invalid_exchange', message: '해외 주문 거래소(exchange)는 NYSE·NASD·AMEX 중 하나여야 합니다.' }, 400);
    }
  }

  const rule = {
    id: String(body?.id || (`atr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48),
    code: ruleCode,
    symbol: String(body?.symbol || body?.code || '').trim().slice(0, 20),
    name: String(body?.name || body?.code || '종목').trim().slice(0, 50),
    market: ruleMarket,
    exchange: ruleMarket === 'US' ? ruleExchange : null,
    strategyName: String(body?.strategyName || '스캔 매매법').trim().slice(0, 60),
    strategyId: ruleStrategyIdInput || null,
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

  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증.
  const guarded = await withStateMutation(env, 'auto_trade_rules_v1', [], async ({ value, exists }) => {
    // [v22.3] JSON 은 유효하지만 배열이 아닌 손상 상태(객체·null 등)를 빈 목록으로 덮어쓰지 않는다.
    if (exists && !Array.isArray(value)) {
      return { write: false, status: 503, body: { error: 'rules_corrupt', message: '자동매매 규칙 저장 데이터 형식이 올바르지 않아 저장을 중단했습니다(기존 데이터 보존).' } };
    }
    const list = Array.isArray(value) ? value.filter((x) => x && x.id !== rule.id) : [];
    list.unshift(rule);
    const trimmed = list.slice(0, MAX_RULES);
    return { write: true, value: trimmed, count: trimmed.length };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ error: 'rules_conflict', message: guarded.message || '다른 요청이 자동매매 규칙을 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.' }, 409);
    }
    if (guarded.error === 'state_write_failed' || guarded.error === 'state_store_unavailable' || guarded.error === 'state_coordinator_unavailable') {
      return jsonResponse({ error: 'rules_store_failed', message: '자동매매 규칙을 저장하지 못했습니다.' }, 503);
    }
    return jsonResponse({ error: 'rules_unavailable', message: '자동매매 규칙을 읽지 못해 저장을 중단했습니다(기존 규칙 보존).' }, 503);
  }
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status || 503);
  const typeTag = rule.strategyType === 'DAY_TRADING' ? '⚡단타(15:15당일청산)' : '🌊스윙';
  await appendAuditLog(env, {
    type: 'RULE_SAVED',
    status: rule.mode.toUpperCase(),
    message: `[${rule.mode}][${typeTag}] ${rule.name}(${rule.code})${rule.exchange ? `[${rule.exchange}]` : ''} 자동매매 예약 (${rule.budgetKrw.toLocaleString('ko-KR')}원 · 상한 ${rule.maxOrderKrw.toLocaleString('ko-KR')}원)`,
  });

  return jsonResponse({ ok: true, rule, count: guarded.count, guard: guarded.guard });
}

export async function handleToggleAutoTradeRule(ruleId, request, env, jsonResponse) {
  // [v22.3] PIN 미설정 시 민감 거래 API(자동매매 규칙 변경)를 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;
  const cleanId = String(ruleId || '').replace(/[^A-Za-z0-9_-]/g, '');
  let body = {};
  try { body = await request.json(); } catch {}
  let updated = null;
  const guarded = await withStateMutation(env, 'auto_trade_rules_v1', [], async ({ value, exists }) => {
    if (exists && !Array.isArray(value)) {
      return { write: false, status: 503, body: { error: 'rules_corrupt', message: '자동매매 규칙 저장 데이터 형식이 올바르지 않아 변경을 중단했습니다(기존 데이터 보존).' } };
    }
    const next = (Array.isArray(value) ? value : []).map((r) => {
      if (r && r.id === cleanId) {
        updated = { ...r, enabled: typeof body.enabled === 'boolean' ? body.enabled : !r.enabled, updatedAt: new Date().toISOString() };
        return updated;
      }
      return r;
    });
    if (!updated) return { write: false, status: 404, body: { error: 'not_found' } };
    return { write: true, value: next };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ error: 'rules_conflict', message: guarded.message || '다른 요청이 자동매매 규칙을 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.' }, 409);
    }
    if (guarded.error === 'state_write_failed' || guarded.error === 'state_store_unavailable' || guarded.error === 'state_coordinator_unavailable') {
      return jsonResponse({ error: 'rules_store_failed', message: '자동매매 규칙 변경을 저장하지 못했습니다.' }, 503);
    }
    return jsonResponse({ error: 'rules_unavailable', message: '자동매매 규칙을 읽지 못해 변경을 중단했습니다(기존 규칙 보존).' }, 503);
  }
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status || 503);
  return jsonResponse({ ok: true, rule: updated, guard: guarded.guard });
}

export async function handleDeleteAutoTradeRule(ruleId, request, env, jsonResponse) {
  // [v22.3] PIN 미설정 시 민감 거래 API(자동매매 규칙 삭제)를 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;
  const cleanId = String(ruleId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const guarded = await withStateMutation(env, 'auto_trade_rules_v1', [], async ({ value, exists }) => {
    if (exists && !Array.isArray(value)) {
      return { write: false, status: 503, body: { error: 'rules_corrupt', message: '자동매매 규칙 저장 데이터 형식이 올바르지 않아 삭제를 중단했습니다(기존 데이터 보존).' } };
    }
    const next = (Array.isArray(value) ? value : []).filter((r) => r && r.id !== cleanId);
    return { write: true, value: next, count: next.length };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ error: 'rules_conflict', message: guarded.message || '다른 요청이 자동매매 규칙을 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.' }, 409);
    }
    if (guarded.error === 'state_write_failed' || guarded.error === 'state_store_unavailable' || guarded.error === 'state_coordinator_unavailable') {
      return jsonResponse({ error: 'rules_store_failed', message: '자동매매 규칙 삭제를 저장하지 못했습니다.' }, 503);
    }
    return jsonResponse({ error: 'rules_unavailable', message: '자동매매 규칙을 읽지 못해 삭제를 중단했습니다(기존 규칙 보존).' }, 503);
  }
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status || 503);
  return jsonResponse({ ok: true, count: guarded.count, guard: guarded.guard });
}

/** 한국투자증권(KIS) 공식 OAuth2 토큰 발급 (p-retry + KV 캐시) — 모드별 분리 자격증명 사용 */
async function getKisAccessToken(env, isLive) {
  const creds = resolveKisCredentials(env, isLive ? 'live' : 'paper');
  if (!creds.hasCredentials) {
    throw new Error(isLive ? 'live_credentials_missing' : 'paper_credentials_missing');
  }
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
        appkey: creds.appKey,
        appsecret: creds.appSecret,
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

function kisAccountParts(accountNo) {
  const digits = String(accountNo || '').replace(/[^0-9]/g, '');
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

async function fetchKisBalanceEndpoint(creds, isLive, token, path, trId, params) {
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
        appkey: creds.appKey,
        appsecret: creds.appSecret,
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
  // [v22.10] 모드별 전용 자격증명 확인 — 다른 모드(모의/실전) 키로 조용히 해당 서버를 치지 않는다.
  const creds = resolveKisCredentials(env, kis.mode);
  if (!creds.hasCredentials) {
    const credError = kis.mode === 'live' ? 'live_credentials_missing' : 'paper_credentials_missing';
    return jsonResponse({ ok: false, error: credError, message: kis.mode === 'live' ? '실전 모드에 필요한 KIS 실전 자격증명이 없습니다.' : '모의투자 모드에 필요한 KIS 모의투자 자격증명이 없습니다.', kis }, 503);
  }
  const account = kisAccountParts(creds.accountNo);
  if (!account) {
    return jsonResponse({ ok: false, error: 'kis_account_invalid', message: 'KIS 계좌번호 형식을 확인해 주세요. 계좌번호 8자리와 상품코드 2자리를 사용합니다.', kis }, 503);
  }
  // [v22.3] PIN 미설정 시 KIS 계좌 잔고(민감 API) 조회를 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;
  const url = new URL(request.url);
  const market = url.searchParams.get('market') === 'US' ? 'US' : 'KR';
  const rawCode = String(url.searchParams.get('code') || '').trim().toUpperCase();
  const code = market === 'US' ? (rawCode.replace(/[^A-Z0-9.-]/g, '').slice(0, 15) || 'AAPL') : (rawCode.replace(/\.(KS|KQ)$/i, '').match(/^\d{6}$/) ? rawCode.replace(/\.(KS|KQ)$/i, '') : '005930');
  const rawPrice = Number(url.searchParams.get('price'));
  const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 1;
  // [v22.3] 미국 잔고·주문가능금액 조회도 거래소를 추정(NASD 기본값)하지 않는다 — 명시 필수.
  let exchange = null;
  if (market === 'US') {
    const exchangeRaw = String(url.searchParams.get('exchange') || '').trim();
    exchange = kisOverseasExchange(exchangeRaw);
    if (!exchange) {
      return jsonResponse({ ok: false, error: 'exchange_required', message: '미국 종목 잔고·주문가능금액 조회는 거래소(exchange: NASD·NYSE·AMEX)를 명시해야 합니다.', allowedExchanges: ['NASD', 'NYSE', 'AMEX'] }, 400);
    }
  }
  const isLive = kis.mode === 'live';
  const accountParams = { CANO: account.cano, ACNT_PRDT_CD: account.product };
  let token;
  try { token = await getKisAccessToken(env, isLive); }
  catch { return jsonResponse({ ok: false, error: 'kis_balance_unavailable', message: 'KIS 잔고 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.', kis }, 502); }

  let available = null, cash = null, netAssets = null, fxRate = 1, fxSource = 'native';
  if (market === 'KR') {
    const [balanceData, buyingData] = await Promise.all([
      fetchKisBalanceEndpoint(creds, isLive, token, '/uapi/domestic-stock/v1/trading/inquire-balance', isLive ? 'TTTC8434R' : 'VTTC8434R', {
        ...accountParams, AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01', FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00', CTX_AREA_FK100: '', CTX_AREA_NK100: '',
      }),
      fetchKisBalanceEndpoint(creds, isLive, token, '/uapi/domestic-stock/v1/trading/inquire-psbl-order', isLive ? 'TTTC8908R' : 'VTTC8908R', {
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
      fetchKisBalanceEndpoint(creds, isLive, token, '/uapi/overseas-stock/v1/trading/inquire-present-balance', isLive ? 'CTRP6504R' : 'VTRP6504R', {
        ...accountParams, WCRC_FRCR_DVSN_CD: '02', NATN_CD: '840', TR_MKET_CD: '00', INQR_DVSN_CD: '00',
      }),
      fetchKisBalanceEndpoint(creds, isLive, token, '/uapi/overseas-stock/v1/trading/inquire-psamount', isLive ? 'TTTS3007R' : 'VTTS3007R', {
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

// ==========================================
// [v22.14] KIS 국내주식 매도(TTTC0801U / VTTC0801U) + 보유종목(positions) 조회
//  · 실전 매도 tr_id: TTTC0801U / 모의 매도 tr_id: VTTC0801U (order-cash)
//  · 안전 가드: 킬스위치(423) → PIN/JWT(401/428) → 모드·자격증명 → 입력 검증 →
//    실전 2단계 확인 → DO 원자 락(모의·실전 모두 필수) → KIS 실제 보유수량 재조회·검증(공매도 절대 차단) →
//    MAX_ORDER_KRW 상한 → DO 멱등성 저널(PENDING/ACCEPTED/UNKNOWN) → 전송
//  · dryRun: true — KIS 주문 전송 없이 (읽기 전용 잔고 검증 + 상한 검증) 페이로드·검증 결과만 반환
//  · 감사 로그: ORDER_SELL_SUBMITTED / ORDER_SELL_BLOCKED / ORDER_SELL_FAILED
//  · v22.14-rc2 (Arena 교차감사 P0/P1 반영): 멱등성 저널·잔고검증 락 내부 재조회·ord_psbl_qty 필수·
//    MAX_ORDER_KRW 적용·지정가 호가단위 정확 일치(내림 금지)·잔고 연속조회·전략 관찰전용 게이트·감사로그 누락 보완
// ==========================================

const KIS_HOLDINGS_MAX_PAGES = 10;

/** [v22.14] 음이 아닌 안전 정수 파싱 — 누락·형식 오류는 null(확인 불가). */
function parseKisNonNegInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const clean = value.replace(/,/g, '').trim();
  if (!/^\d+$/.test(clean)) return null;
  const n = Number(clean);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * [v22.14] KIS 국내 잔고(inquire-balance) output1 → 보유 종목 배열. 계좌·키는 포함하지 않는다.
 *  · holdingQty / sellableQty: 파싱 불가·누락 시 null(0으로 단정하거나 보유수량으로 대체하지 않는다).
 */
export function parseKisDomesticHoldings(data) {
  const rows = Array.isArray(data?.output1) ? data.output1 : [];
  const num = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    const clean = v.replace(/,/g, '').trim();
    if (!clean) return null;
    const n = Number(clean);
    return Number.isFinite(n) ? n : null;
  };
  return rows.filter((r) => r && typeof r === 'object' && !Array.isArray(r)).map((r) => {
    const code = String(r.pdno || '').trim();
    const holdingQty = parseKisNonNegInt(r.hldg_qty);
    const sellableRaw = parseKisNonNegInt(r.ord_psbl_qty);
    const sellableQty = sellableRaw === null ? null : Math.min(sellableRaw, holdingQty === null ? sellableRaw : holdingQty);
    const avgPrice = num(r.pchs_avg_pric) ?? 0;
    const evalAmount = num(r.evlu_amt);
    let currentPrice = num(r.prpr) ?? 0;
    if (!(currentPrice > 0) && holdingQty > 0 && evalAmount !== null) currentPrice = Math.round((evalAmount / holdingQty) * 100) / 100;
    const pnlPctRaw = num(r.evlu_pfls_rt);
    const pnlPct = pnlPctRaw !== null ? pnlPctRaw : (avgPrice > 0 && currentPrice > 0 ? Math.round(((currentPrice - avgPrice) / avgPrice) * 10000) / 100 : 0);
    return {
      code,
      name: String(r.prdt_name || code).slice(0, 50),
      holdingQty,
      sellableQty,
      avgPrice,
      currentPrice,
      evalAmountKrw: Math.round(evalAmount ?? 0),
      pnlAmountKrw: Math.round(num(r.evlu_pfls_amt) ?? 0),
      pnlPct,
    };
  }).filter((p) => p.code);
}

/** [v22.14] KIS 국내 잔고 1페이지 조회 — tr_cont 헤더와 다음 페이지 컨텍스트를 함께 반환한다. */
async function fetchKisHoldingsPage(creds, isLive, token, params) {
  const base = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
  const url = new URL('/uapi/domestic-stock/v1/trading/inquire-balance', base);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
        appkey: creds.appKey,
        appsecret: creds.appSecret,
        tr_id: isLive ? 'TTTC8434R' : 'VTTC8434R',
        custtype: 'P',
      },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || String(data.rt_cd) !== '0') return { ok: false };
    const trCont = String(res.headers.get('tr_cont') || '').trim().toUpperCase();
    return { ok: true, data, trCont };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * [v22.14] KIS 국내 잔고 전체 페이지 조회.
 *  · output1 누락·스키마 오류·중간 페이지 실패·컨텍스트 누락·페이지 상한 초과는 모두 실패로 본다(부분 잔고를 완전한 잔고로 쓰지 않는다).
 */
async function loadKisDomesticHoldings(creds, isLive, token) {
  const account = kisAccountParts(creds.accountNo);
  if (!account) return { ok: false, error: 'kis_account_invalid' };
  const baseParams = {
    CANO: account.cano, ACNT_PRDT_CD: account.product,
    AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01',
    FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00',
  };
  let fk = '';
  let nk = '';
  const rows = [];
  for (let page = 0; page < KIS_HOLDINGS_MAX_PAGES; page += 1) {
    const res = await fetchKisHoldingsPage(creds, isLive, token, { ...baseParams, CTX_AREA_FK100: fk, CTX_AREA_NK100: nk });
    if (!res.ok) return { ok: false, error: 'kis_holdings_unavailable' };
    // rt_cd 0 인데 output1 배열이 없으면 '빈 계좌'가 아니라 응답 스키마 오류다.
    if (!Array.isArray(res.data.output1)) return { ok: false, error: 'kis_holdings_unavailable' };
    rows.push(...res.data.output1);
    if (res.trCont !== 'M') return { ok: true, account, holdings: parseKisDomesticHoldings({ output1: rows }) };
    const nextFk = String(res.data.ctx_area_fk100 || '').trim();
    const nextNk = String(res.data.ctx_area_nk100 || '').trim();
    if ((!nextFk && !nextNk) || (nextFk === fk && nextNk === nk)) {
      return { ok: false, error: 'kis_holdings_unavailable' };
    }
    fk = nextFk;
    nk = nextNk;
  }
  return { ok: false, error: 'kis_holdings_unavailable' };
}

/** [v22.14] "HH:MM"(KST) → 자정 기준 분. 형식 오류면 null. */
function parseKstHhmm(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** [v22.14] 현재 KST 시각의 자정 기준 분. */
function kstMinuteOfDay(nowMs = Date.now()) {
  const kst = new Date(nowMs + 9 * 60 * 60 * 1000);
  return kst.getUTCHours() * 60 + kst.getUTCMinutes();
}

/** [v22.14] 현재 KST 시각 "HH:MM". */
function kstHhmm(nowMs = Date.now()) {
  const m = kstMinuteOfDay(nowMs);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * [v22.14] GET|POST /api/auto-trade/positions — KIS 국내 보유종목 읽기 전용 조회 + 손절/익절/장마감 기준 자동 점검.
 *  · 주문 전송 없음. KIS inquire-balance output1 만 파싱한다.
 *  · 손절/익절 기준(stopLossPct · takeProfitPct · closeCutoffKst)은 쿼리(또는 POST 본문)로 조정 가능(기본 5%·10%·15:20 KST).
 */
export async function handleKisPositions(request, env, jsonResponse) {
  let body = {};
  if (request && request.method === 'POST') {
    try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonResponse({ error: 'invalid_json' }, 400);
  }
  const url = new URL(request.url);
  const q = (k) => (url.searchParams.get(k) !== null ? url.searchParams.get(k) : body?.[k]);
  const rawMarket = String(q('market') || 'KR').toUpperCase().trim();
  if (rawMarket === 'US') return jsonResponse({ ok: false, error: 'unsupported_market', message: '보유종목 조회는 현재 국내주식만 지원합니다.' }, 400);
  const numParam = (value, fallback) => {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  };
  const stopLossPct = numParam(q('stopLossPct'), 5);
  const takeProfitPct = numParam(q('takeProfitPct'), 10);
  if (!Number.isFinite(stopLossPct) || stopLossPct <= 0 || stopLossPct > 100 || !Number.isFinite(takeProfitPct) || takeProfitPct <= 0 || takeProfitPct > 1000) {
    return jsonResponse({ error: 'invalid_exit_policy', message: '손절/익절 기준(stopLossPct·takeProfitPct)이 올바르지 않습니다.' }, 400);
  }
  const cutoffRaw = q('closeCutoffKst');
  const closeCutoffKst = cutoffRaw === null || cutoffRaw === undefined || cutoffRaw === '' ? '15:20' : String(cutoffRaw).trim();
  const cutoffMinute = parseKstHhmm(closeCutoffKst);
  if (cutoffMinute === null) return jsonResponse({ error: 'invalid_exit_policy', message: 'closeCutoffKst는 HH:MM(24시간, KST) 형식이어야 합니다.' }, 400);

  const modeOverride = await kvGet(env, 'kis_mode_override', null);
  const kis = getKisConfigStatus(env, modeOverride);
  if (kis.mode === 'simulation') {
    return jsonResponse({ ok: false, error: 'kis_not_configured', message: 'KIS 계좌가 연결되어 있지 않습니다. 서버의 KIS 연결 설정을 확인해 주세요.', kis }, 503);
  }
  const creds = resolveKisCredentials(env, kis.mode);
  if (!creds.hasCredentials) {
    const credError = kis.mode === 'live' ? 'live_credentials_missing' : 'paper_credentials_missing';
    return jsonResponse({ ok: false, error: credError, message: kis.mode === 'live' ? '실전 모드에 필요한 KIS 실전 자격증명이 없습니다.' : '모의투자 모드에 필요한 KIS 모의투자 자격증명이 없습니다.', kis }, 503);
  }
  if (!kisAccountParts(creds.accountNo)) {
    return jsonResponse({ ok: false, error: 'kis_account_invalid', message: 'KIS 계좌번호 형식을 확인해 주세요. 계좌번호 8자리와 상품코드 2자리를 사용합니다.', kis }, 503);
  }
  // PIN 미설정 시 보유종목(민감 API) 조회를 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;

  const isLive = kis.mode === 'live';
  let token;
  try { token = await getKisAccessToken(env, isLive); }
  catch { return jsonResponse({ ok: false, error: 'kis_holdings_unavailable', message: 'KIS 보유종목 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.', kis }, 502); }
  const holdRes = await loadKisDomesticHoldings(creds, isLive, token);
  if (!holdRes.ok) {
    if (holdRes.error === 'kis_account_invalid') return jsonResponse({ ok: false, error: 'kis_account_invalid', message: 'KIS 계좌번호 형식을 확인해 주세요.', kis }, 503);
    return jsonResponse({ ok: false, error: 'kis_holdings_unavailable', message: 'KIS 보유종목 조회에 실패했습니다. 잠시 후 다시 시도해 주세요.', kis }, 502);
  }

  const nowMs = Date.now();
  const kstNow = kstHhmm(nowMs);
  const closeCutoffReached = kstMinuteOfDay(nowMs) >= cutoffMinute;
  const absStop = Math.abs(stopLossPct);
  const absTake = Math.abs(takeProfitPct);
  // [v22.18] 실계좌 보유(qty > 0) vs 종료 종목(qty === 0) 엄격 분리 —
  //  KIS inquire-balance output1 에는 청산 후 0주로 남은 종목도 내려온다.
  //  그런 종목에 CLOSE_CUTOFF 같은 거짓 청산 신호를 붙이거나 보유·청산 카운트에 넣지 않는다.
  const positions = holdRes.holdings.map((p) => {
    const holdingKnownZero = p.holdingQty !== null && p.holdingQty <= 0;
    const sellableKnownZero = p.sellableQty !== null && p.sellableQty <= 0;
    const isClosed = holdingKnownZero && (sellableKnownZero || p.sellableQty === null);
    if (isClosed) {
      return {
        ...p,
        action: 'CLOSED',
        closed: true,
        exitCheck: {
          stopLossPct: absStop,
          takeProfitPct: absTake,
          closeCutoffKst,
          stopLossTriggered: false,
          takeProfitTriggered: false,
          closeCutoffReached: false,
          exitReasons: [],
          exitSignal: 'CLOSED',
          exitRecommended: false,
          closed: true,
        },
      };
    }
    const stopLossTriggered = p.avgPrice > 0 && p.pnlPct <= -absStop;
    const takeProfitTriggered = p.avgPrice > 0 && p.pnlPct >= absTake;
    const exitReasons = [];
    if (stopLossTriggered) exitReasons.push('STOP_LOSS');
    if (takeProfitTriggered) exitReasons.push('TAKE_PROFIT');
    if (closeCutoffReached) exitReasons.push('CLOSE_CUTOFF');
    return {
      ...p,
      action: exitReasons[0] || 'HOLD',
      closed: false,
      exitCheck: {
        stopLossPct: absStop,
        takeProfitPct: absTake,
        closeCutoffKst,
        stopLossTriggered,
        takeProfitTriggered,
        closeCutoffReached,
        exitReasons,
        exitSignal: exitReasons[0] || 'HOLD',
        exitRecommended: exitReasons.length > 0,
        closed: false,
      },
    };
  });
  const openPositions = positions.filter((p) => !p.closed);
  const closedPositions = positions.filter((p) => p.closed);
  const exitSignalCount = openPositions.filter((p) => p.exitCheck.exitRecommended).length;
  const totalEvalAmountKrw = openPositions.reduce((s, p) => s + (Number(p.evalAmountKrw) || 0), 0);
  const totalPnlAmountKrw = openPositions.reduce((s, p) => s + (Number(p.pnlAmountKrw) || 0), 0);
  return jsonResponse({
    ok: true,
    kis,
    policy: { stopLossPct: absStop, takeProfitPct: absTake, closeCutoffKst, kstNow },
    positions,
    closedPositions,
    summary: {
      count: openPositions.length,
      holdingCount: openPositions.length,
      closedCount: closedPositions.length,
      exitCandidateCount: exitSignalCount,
      exitSignalCount,
      totalEvalAmountKrw,
      totalPnlAmountKrw,
    },
    checkedAt: new Date().toISOString(),
  });
}

// ==========================================
// [v22.17] 📜 체결·손익 내역 — KIS 국내주식 주문체결조회(읽기 전용)
//  · GET /api/auto-trade/history?days=30 — PIN requirePinEnabled fail-closed(428/401)
//  · KIS 일별 주문·체결 조회: /uapi/domestic-stock/v1/trading/inquire-daily-ccld
//    실전 TTTC8001R / 모의 VTTC8001R — 조회 GET 만, 주문 전송 경로 0줄.
//  · KIS 실패·미연동·빈 응답에도 500 대신 구조화 JSON(ok:true, source:'kis'|'audit_fallback')
//    — 감사 로그(trade_audit_log)의 주문 접수 기록만 폴백으로 보여 주고 사유를 그대로 노출한다.
//  · 주문번호(odno)는 마스킹해서만 노출. 키·계좌 원문 없음.
// ==========================================
const KIS_HISTORY_MAX_PAGES = 5;
const KIS_HISTORY_DEFAULT_DAYS = 30;
const KIS_HISTORY_MAX_DAYS = 90;

/** [v22.17] KST 기준 YYYYMMDD */
function kstYmdCompact(ms) {
  const kst = new Date(ms + 9 * 3600 * 1000);
  return `${kst.getUTCFullYear()}${String(kst.getUTCMonth() + 1).padStart(2, '0')}${String(kst.getUTCDate()).padStart(2, '0')}`;
}

/** [v22.17] KST 기준 YYYY-MM-DD */
function kstIsoDate(ms) {
  const k = kstYmdCompact(ms);
  return `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`;
}

/** [v22.17] 주문번호 마스킹 — 앞 2자리·끝 2자리만 남기고 가운데를 가린다. */
export function maskKisOrderNo(odno) {
  const s = String(odno ?? '').trim();
  if (!s) return '';
  if (s.length <= 4) return '*'.repeat(s.length);
  return s.slice(0, 2) + '*'.repeat(Math.max(1, s.length - 4)) + s.slice(-2);
}

function kisHistorySide(cd, name) {
  const c = String(cd || '').trim();
  if (c === '01') return 'SELL';
  if (c === '02') return 'BUY';
  const n = String(name || '');
  if (n.includes('매도')) return 'SELL';
  if (n.includes('매수')) return 'BUY';
  return 'UNKNOWN';
}

/** [v22.17] ord_dt(YYYYMMDD) + ord_tmd(HHMMSS) → "YYYY-MM-DD HH:MM:SS" (KST). 형식 오류면 null. */
function kisHistoryTime(ordDt, ordTmd) {
  const d = String(ordDt || '').replace(/[^0-9]/g, '');
  const t = String(ordTmd || '').replace(/[^0-9]/g, '').padStart(6, '0').slice(0, 6);
  if (!/^\d{8}$/.test(d)) return null;
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
}

/**
 * [v22.17] KIS inquire-daily-ccld output1 → 정규화 체결 항목(체결수량 > 0 만).
 *  · 계좌·키·원문 주문번호는 포함하지 않는다(주문번호는 마스킹).
 *  · 평균체결가(avg_prvs)가 비어 있으면 총체결금액/총체결수량으로 계산한다.
 */
export function parseKisOrderHistory(data) {
  const rows = Array.isArray(data?.output1) ? data.output1 : [];
  const seen = new Set();
  const items = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const code = String(r.pdno || '').trim();
    if (!code) continue;
    const filledQty = parseKisNonNegInt(r.tot_ccld_qty) ?? 0;
    if (filledQty <= 0) continue;
    const ordDt = String(r.ord_dt || '').replace(/[^0-9]/g, '');
    const ordTmd = String(r.ord_tmd || '').replace(/[^0-9]/g, '');
    const key = `${ordDt}|${r.ord_gno_brno || ''}|${r.odno || ''}|${code}|${r.sll_buy_dvsn_cd || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const orderQty = parseKisNonNegInt(r.ord_qty);
    const orderPriceRaw = kisAmount(r.ord_unpr);
    const avgRaw = kisAmount(r.avg_prvs);
    const amountRaw = kisAmount(r.tot_ccld_amt);
    const avgPrice = (avgRaw !== null && avgRaw > 0)
      ? avgRaw
      : ((amountRaw !== null && amountRaw > 0) ? Math.round((amountRaw / filledQty) * 100) / 100 : null);
    const canceled = String(r.cncl_yn || '').trim().toUpperCase() === 'Y';
    const side = kisHistorySide(r.sll_buy_dvsn_cd, r.sll_buy_dvsn_cd_name);
    let status = 'FILLED';
    if (orderQty !== null && filledQty < orderQty) status = canceled ? 'PARTIAL_CANCELED' : 'PARTIAL';
    items.push({
      ordDt,
      ordTmd,
      orderedAtKst: kisHistoryTime(ordDt, ordTmd),
      code,
      name: String(r.prdt_name || code).slice(0, 50),
      side,
      sideLabel: String(r.sll_buy_dvsn_cd_name || (side === 'SELL' ? '매도' : side === 'BUY' ? '매수' : '')).slice(0, 20),
      orderQty,
      filledQty,
      orderPrice: orderPriceRaw !== null && orderPriceRaw > 0 ? orderPriceRaw : null,
      avgPrice,
      filledAmountKrw: amountRaw !== null ? Math.round(amountRaw) : null,
      remainingQty: parseKisNonNegInt(r.rmn_qty),
      canceled,
      canceledQty: parseKisNonNegInt(r.cncl_cfrm_qty),
      status,
      orderNoMasked: maskKisOrderNo(r.odno),
      source: 'kis',
    });
  }
  items.sort((a, b) => `${b.ordDt}${b.ordTmd}`.localeCompare(`${a.ordDt}${a.ordTmd}`));
  return items;
}

/**
 * [v22.17] 실현손익 추정 — 조회 기간 안의 체결을 시간순으로 훑어 종목별 가중평균 매수원가 기준으로 매도 손익을 합산한다.
 *  · 수수료·세금 미반영(추정치). 매수 근거가 없는 매도 수량은 unknownBasisQty 로 따로 센다.
 */
export function estimateRealizedPnl(items, todayDt) {
  const sorted = (Array.isArray(items) ? items : []).filter((x) => x && typeof x === 'object')
    .sort((a, b) => `${a.ordDt}${a.ordTmd}`.localeCompare(`${b.ordDt}${b.ordTmd}`));
  const book = new Map();
  let windowKrw = 0, todayKrw = 0, unknownBasisQty = 0, basisSellQty = 0;
  for (const it of sorted) {
    const qty = Number(it.filledQty) || 0;
    if (qty <= 0) continue;
    const price = Number(it.avgPrice);
    const amount = Number(it.filledAmountKrw);
    const px = Number.isFinite(price) && price > 0 ? price : (Number.isFinite(amount) && amount > 0 ? amount / qty : null);
    const b = book.get(it.code) || { qty: 0, cost: 0 };
    if (it.side === 'BUY' && px !== null) {
      b.qty += qty;
      b.cost += px * qty;
      book.set(it.code, b);
    } else if (it.side === 'SELL') {
      const matched = Math.min(qty, b.qty);
      if (matched > 0 && px !== null && b.cost > 0) {
        const basis = b.cost / b.qty;
        const pnl = (px - basis) * matched;
        windowKrw += pnl;
        if (todayDt && it.ordDt === todayDt) todayKrw += pnl;
        basisSellQty += matched;
        b.cost -= basis * matched;
        b.qty -= matched;
        book.set(it.code, b);
      }
      if (qty - matched > 0) unknownBasisQty += qty - matched;
    }
  }
  return {
    todayKrw: Math.round(todayKrw),
    windowKrw: Math.round(windowKrw),
    basisSellQty,
    unknownBasisQty,
    excludesFeesTaxes: true,
    basis: 'weighted_avg_buy_cost',
    note: '조회 기간 내 체결의 가중평균 매수원가 기준 추정치 · 수수료·세금 미반영',
  };
}

/** [v22.17] 체결 목록 요약 KPI (source 가 audit_fallback 이면 실현손익 추정은 null). */
export function summarizeOrderHistory(items, todayDt, source = 'kis') {
  const list = Array.isArray(items) ? items : [];
  let buyCount = 0, sellCount = 0, todayCount = 0, totalFilledAmountKrw = 0, todayFilledAmountKrw = 0;
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    if (it.side === 'BUY') buyCount += 1;
    else if (it.side === 'SELL') sellCount += 1;
    const isToday = Boolean(todayDt && it.ordDt === todayDt);
    if (isToday) todayCount += 1;
    const amt = Number(it.filledAmountKrw);
    if (Number.isFinite(amt)) {
      totalFilledAmountKrw += amt;
      if (isToday) todayFilledAmountKrw += amt;
    }
  }
  return {
    count: list.length,
    todayCount,
    buyCount,
    sellCount,
    totalFilledAmountKrw: Math.round(totalFilledAmountKrw),
    todayFilledAmountKrw: Math.round(todayFilledAmountKrw),
    realizedPnlEstimate: source === 'kis' ? estimateRealizedPnl(list, todayDt) : null,
  };
}

const KIS_HISTORY_AUDIT_TYPES = new Set(['KIS_ORDER', 'ORDER_SELL_SUBMITTED']);

/**
 * [v22.17] KIS 조회 실패 시 폴백 — trade_audit_log 의 '주문 접수' 기록만 체결 내역 모양으로 변환한다.
 *  · 체결 확정이 아님을 status 'ORDER_ACCEPTED' 로 구분한다.
 */
export function mapAuditLogToHistoryItems(logs, startIsoDate = null, endIsoDate = null) {
  const list = Array.isArray(logs) ? logs : [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    if (!KIS_HISTORY_AUDIT_TYPES.has(String(e.type || ''))) continue;
    const ms = Date.parse(String(e.ts || ''));
    if (!Number.isFinite(ms)) continue;
    const day = kstIsoDate(ms);
    if (startIsoDate && day < startIsoDate) continue;
    if (endIsoDate && day > endIsoDate) continue;
    const message = String(e.message || '');
    // 원문 주문번호가 메시지에 섞여 있어도 마스킹해서만 노출한다.
    const safeMessage = message.replace(/(주문번호\s*)([0-9A-Za-z-]{4,})/g, (_, prefix, no) => prefix + maskKisOrderNo(no));
    const m = message.match(/^✅ \[KIS (실전|모의) (매도 )?주문 접수\] (.+?)\(([^()]+)\) ([\d,.]+)주(?: @ ([\d,]+)원| (시장가))?(?: \(주문번호 ([^)]+)\))?/);
    const side = m ? (m[2] ? 'SELL' : 'BUY') : (e.type === 'ORDER_SELL_SUBMITTED' ? 'SELL' : 'BUY');
    const timeKst = kstHhmm(ms) + ':' + String(new Date(ms + 9 * 3600 * 1000).getUTCSeconds()).padStart(2, '0');
    out.push({
      ordDt: day.replace(/-/g, ''),
      ordTmd: timeKst.replace(/:/g, ''),
      orderedAtKst: `${day} ${timeKst}`,
      code: m ? String(m[4]).trim() : '',
      name: m ? String(m[3]).trim().slice(0, 50) : (side === 'SELL' ? '매도 주문' : '매수 주문'),
      side,
      sideLabel: side === 'SELL' ? '매도' : '매수',
      orderQty: m ? (parseKisNonNegInt(m[5]) ?? null) : null,
      filledQty: null,
      orderPrice: m && m[6] ? (kisAmount(m[6]) ?? null) : null,
      avgPrice: null,
      filledAmountKrw: null,
      remainingQty: null,
      canceled: false,
      canceledQty: null,
      status: 'ORDER_ACCEPTED',
      orderNoMasked: m && m[8] ? maskKisOrderNo(m[8]) : '',
      source: 'audit',
      summary: safeMessage.slice(0, 160),
    });
  }
  out.sort((a, b) => `${b.ordDt}${b.ordTmd}`.localeCompare(`${a.ordDt}${a.ordTmd}`));
  return out;
}

/** [v22.17] KIS 일별 주문체결조회 1페이지 (읽기 GET 전용) */
async function fetchKisOrderHistoryPage(creds, isLive, token, params) {
  const base = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
  const url = new URL('/uapi/domestic-stock/v1/trading/inquire-daily-ccld', base);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
        appkey: creds.appKey,
        appsecret: creds.appSecret,
        tr_id: isLive ? 'TTTC8001R' : 'VTTC8001R',
        custtype: 'P',
      },
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || String(data.rt_cd) !== '0') {
      const detail = data ? String(data.msg1 || data.msg_cd || '').slice(0, 80) : '';
      return { ok: false, error: 'kis_history_unavailable', detail };
    }
    const trCont = String(res.headers.get('tr_cont') || '').trim().toUpperCase();
    return { ok: true, data, trCont };
  } catch {
    return { ok: false, error: 'kis_history_unavailable', detail: '' };
  } finally {
    clearTimeout(timer);
  }
}

/** [v22.17] KIS 일별 주문체결조회 전체 페이지(연속조회 tr_cont='M') — 최대 KIS_HISTORY_MAX_PAGES 페이지. */
async function loadKisOrderHistory(creds, isLive, token, account, startDt, endDt) {
  const baseParams = {
    CANO: account.cano,
    ACNT_PRDT_CD: account.product,
    INQR_STRT_DT: startDt,
    INQR_END_DT: endDt,
    SLL_BUY_DVSN_CD: '00',
    INQR_DVSN: '00',
    PDNO: '',
    CCLD_DVSN: '01',
    ORD_GNO_BRNO: '',
    ODNO: '',
    INQR_DVSN_3: '00',
    INQR_DVSN_1: '',
  };
  let fk = '';
  let nk = '';
  const rows = [];
  for (let page = 0; page < KIS_HISTORY_MAX_PAGES; page += 1) {
    const res = await fetchKisOrderHistoryPage(creds, isLive, token, { ...baseParams, CTX_AREA_FK100: fk, CTX_AREA_NK100: nk });
    if (!res.ok) return res;
    if (!Array.isArray(res.data.output1)) return { ok: false, error: 'kis_history_unavailable', detail: '' };
    rows.push(...res.data.output1);
    if (res.trCont !== 'M') return { ok: true, rows, truncated: false };
    const nextFk = String(res.data.ctx_area_fk100 ?? '').trim();
    const nextNk = String(res.data.ctx_area_nk100 ?? '').trim();
    if ((!nextFk && !nextNk) || (nextFk === fk && nextNk === nk)) return { ok: true, rows, truncated: true };
    fk = nextFk;
    nk = nextNk;
  }
  return { ok: true, rows, truncated: true };
}

/**
 * [v22.17] GET /api/auto-trade/history?days=30 — KIS 국내주식 체결 내역(읽기 전용) + 실현손익 추정.
 *  · PIN 미설정 428 · 무토큰 401 (requirePinEnabled fail-closed) · days 1~90 검증 400
 *  · KIS를 못 쓰는 상황(미연동·자격증명 없음·토큰 실패·조회 실패)에도 500 대신
 *    ok:true, source:'audit_fallback', items:[감사 로그 주문 접수], reason·message 로 사유를 투명하게 반환한다.
 *  · 주문 전송 경로 없음(GET 조회만).
 */
export async function handleKisOrderHistory(request, env, jsonResponse) {
  const url = new URL(request.url);
  const daysRaw = url.searchParams.get('days');
  let days = KIS_HISTORY_DEFAULT_DAYS;
  if (daysRaw !== null && String(daysRaw).trim() !== '') {
    const trimmed = String(daysRaw).trim();
    const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
    if (!Number.isSafeInteger(n) || n < 1 || n > KIS_HISTORY_MAX_DAYS) {
      return jsonResponse({ ok: false, error: 'invalid_days', message: `days 는 1~${KIS_HISTORY_MAX_DAYS} 사이의 정수여야 합니다.` }, 400);
    }
    days = n;
  }
  // PIN 미설정 428 · PIN 활성 무토큰 401 (fail-closed)
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;

  const nowMs = Date.now();
  const startMs = nowMs - (days - 1) * 24 * 3600 * 1000;
  const startDt = kstYmdCompact(startMs);
  const endDt = kstYmdCompact(nowMs);
  const todayDt = endDt;
  const range = {
    days,
    startDate: kstIsoDate(startMs),
    endDate: kstIsoDate(nowMs),
    startDt,
    endDt,
    kstNow: kstHhmm(nowMs),
    timezone: 'Asia/Seoul',
  };
  const modeOverride = await kvGet(env, 'kis_mode_override', null);
  const kis = getKisConfigStatus(env, modeOverride);
  const checkedAt = new Date(nowMs).toISOString();

  const respondAuditFallback = async (reason, message) => {
    const logs = await kvGet(env, 'trade_audit_log', []);
    const items = mapAuditLogToHistoryItems(logs, range.startDate, range.endDate);
    return jsonResponse({
      ok: true,
      kis,
      source: 'audit_fallback',
      reason,
      message,
      range,
      items,
      summary: summarizeOrderHistory(items, todayDt, 'audit_fallback'),
      checkedAt,
    });
  };

  if (kis.mode === 'simulation') {
    return respondAuditFallback('kis_not_configured', '한투(KIS) 계좌가 연결되어 있지 않아 최근 주문 접수 감사 로그만 표시합니다.');
  }
  const creds = resolveKisCredentials(env, kis.mode);
  if (!creds.hasCredentials) {
    return respondAuditFallback(kis.mode === 'live' ? 'live_credentials_missing' : 'paper_credentials_missing', 'KIS 자격증명이 없어 최근 주문 접수 감사 로그만 표시합니다.');
  }
  const account = kisAccountParts(creds.accountNo);
  if (!account) return respondAuditFallback('kis_account_invalid', 'KIS 계좌번호 형식을 확인해 주세요.');
  const isLive = kis.mode === 'live';
  let token;
  try { token = await getKisAccessToken(env, isLive); }
  catch { return respondAuditFallback('kis_token_unavailable', 'KIS 인증 토큰 발급에 실패해 최근 주문 접수 감사 로그만 표시합니다. 잠시 후 다시 시도해 주세요.'); }
  const hist = await loadKisOrderHistory(creds, isLive, token, account, startDt, endDt);
  if (!hist.ok) {
    const detail = hist.detail ? ` (${String(hist.detail).slice(0, 80)})` : '';
    return respondAuditFallback(hist.error || 'kis_history_unavailable', `KIS 체결 내역 조회에 실패해 최근 주문 접수 감사 로그만 표시합니다${detail}. 잠시 후 다시 시도해 주세요.`);
  }
  const items = parseKisOrderHistory({ output1: hist.rows });
  const summary = summarizeOrderHistory(items, todayDt, 'kis');
  return jsonResponse({
    ok: true,
    kis,
    source: 'kis',
    reason: null,
    message: items.length ? null : '조회 기간 내 체결 내역이 없습니다.',
    range,
    items,
    summary,
    truncated: hist.truncated === true,
    checkedAt,
  });
}

/**
 * [v22.14] POST /api/auto-trade/sell — 국내주식 KIS 매도 주문 (실전 TTTC0801U / 모의 VTTC0801U).
 *  · 필수 가드: 킬스위치(423) / PIN·JWT(401·428) / 모드별 자격증명 / 입력 검증(수량·orderType·지정가 호가단위·dryRun 타입) /
 *    전략 관찰전용 게이트(전략 참조 시) / 실전 2단계 확인 / DO 원자 락(모의·실전 필수) /
 *    락 획득 후 KIS 보유수량 재조회·검증(공매도 절대 차단) / MAX_ORDER_KRW 상한 / DO 멱등성 저널 /
 *    주문 fetch 타임아웃(30초, 락 TTL 60초보다 짧게).
 *  · dryRun: true — 주문 전송 없이 읽기 전용 잔고·상한 검증 결과와 마스킹된 전송 페이로드만 반환.
 */
export async function handleKisSellOrder(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonResponse({ error: 'invalid_json' }, 400);

  const rawLabel = String(body?.name || body?.code || body?.symbol || '-').trim().slice(0, 50);
  const [modeOverrideRes, killSwitchRes] = await Promise.all([
    kvGetChecked(env, 'kis_mode_override', null),
    kvGetChecked(env, 'trade_kill_switch', { active: false }),
  ]);
  // [fail-closed] 킬스위치를 확인할 수 없으면 매도도 차단한다.
  if (!killSwitchRes.ok) {
    await appendAuditLog(env, { type: 'ORDER_SELL_BLOCKED', status: 'KILL_SWITCH_UNKNOWN', message: `킬스위치 상태 조회 실패로 매도 차단 (${rawLabel})` });
    return jsonResponse({ error: 'kill_switch_unavailable', message: '🔴 킬스위치 상태를 확인할 수 없어 매도 주문을 차단했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
  }
  // [안전장치 1] 긴급 킬스위치 — 매수·매도 모두 즉시 차단(423).
  if (killSwitchRes.value && killSwitchRes.value.active === true) {
    await appendAuditLog(env, { type: 'ORDER_SELL_BLOCKED', status: 'KILL_SWITCH', message: `킬스위치 가동 중으로 매도 차단됨 (${rawLabel})` });
    return jsonResponse({ error: 'kill_switch_active', message: '🔴 긴급 킬스위치가 활성화되어 모든 매도 주문이 차단되었습니다. 먼저 킬스위치를 해제해 주세요.' }, 423);
  }
  if (!modeOverrideRes.ok) {
    await appendAuditLog(env, { type: 'ORDER_SELL_BLOCKED', status: 'MODE_UNKNOWN', message: `매매 모드 조회 실패로 매도 차단 (${rawLabel})` });
    return jsonResponse({ error: 'mode_unavailable', message: '🔴 매매 모드 상태를 확인할 수 없어 매도 주문을 차단했습니다.' }, 503);
  }
  if (!hasKv(env)) {
    return jsonResponse({ error: 'kv_unavailable', message: '🔴 안전장치 저장소가 연결되지 않아 매도 주문을 차단했습니다.' }, 503);
  }

  // [PIN/JWT] 매도는 실제·모의 계좌 주문이므로 PIN 보안 잠금 필수(fail-closed 428·401).
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;

  // 매도 차단 응답은 모두 ORDER_SELL_BLOCKED 감사로그를 남긴다.
  const blocked = async (status, message, payload, httpStatus) => {
    await appendAuditLog(env, { type: 'ORDER_SELL_BLOCKED', status, message });
    return jsonResponse(payload, httpStatus);
  };

  const kis = getKisConfigStatus(env, modeOverrideRes.value);
  if (kis.mode === 'simulation') {
    return blocked('KIS_NOT_CONFIGURED', `KIS 계좌 미연동으로 매도 차단 (${rawLabel})`, { error: 'kis_not_configured', message: 'KIS 계좌가 연결되어 있지 않아 매도 주문을 실행할 수 없습니다. 모의·실전 KIS 자격증명을 확인해 주세요.', kis }, 409);
  }
  const sellCreds = resolveKisCredentials(env, kis.mode);
  if (!sellCreds.hasCredentials) {
    const credError = kis.mode === 'live' ? 'live_credentials_missing' : 'paper_credentials_missing';
    return blocked(credError.toUpperCase(), `${kis.mode === 'live' ? '실전' : '모의'} 자격증명이 없어 매도 차단 (${rawLabel})`, {
      error: credError,
      message: kis.mode === 'live'
        ? '🔴 실전 모드에 필요한 KIS 실전 자격증명(KIS_LIVE_APP_KEY·KIS_LIVE_APP_SECRET·KIS_LIVE_ACCOUNT_NO)이 없어 매도 주문을 차단했습니다.'
        : '🔴 모의투자 모드에 필요한 KIS 모의투자 자격증명(KIS_PAPER_* 또는 레거시 KIS_*)이 없어 매도 주문을 차단했습니다.',
      credentialSource: kis.credentialSource,
      credentialWarning: sellCreds.warning,
    }, 409);
  }
  if (!kisAccountParts(sellCreds.accountNo)) {
    return blocked('KIS_ACCOUNT_INVALID', `KIS 계좌번호 형식 오류로 매도 차단 (${rawLabel})`, { ok: false, error: 'kis_account_invalid', message: 'KIS 계좌번호 형식을 확인해 주세요. 계좌번호 8자리와 상품코드 2자리를 사용합니다.', kis }, 503);
  }

  // ── 입력 검증 (국내주식 전용) ──
  // [P0 수정] dryRun 은 불리언만 허용 — 문자열 "true" 등이 실제 주문으로 전환되지 않는다.
  if (Object.prototype.hasOwnProperty.call(body, 'dryRun') && typeof body.dryRun !== 'boolean') {
    return blocked('INVALID_DRY_RUN', `dryRun 타입 오류로 매도 차단 (${rawLabel})`, { error: 'invalid_dry_run', message: 'dryRun은 true/false 불리언만 허용됩니다.' }, 400);
  }
  const isDryRun = body?.dryRun === true;
  const rawMarket = String(body?.market || 'KR').toUpperCase().trim();
  if (rawMarket === 'US') {
    return blocked('UNSUPPORTED_MARKET', `해외주식 매도 미지원 차단 (${rawLabel})`, { error: 'unsupported_market', message: '매도 주문 API는 현재 국내주식(TTTC0801U / VTTC0801U)만 지원합니다. 해외주식 매도는 아직 지원하지 않습니다.' }, 400);
  }
  const code = canonicalCode(body?.code || body?.symbol, 'KR');
  const symbolCanon = canonicalCode(body?.symbol, 'KR');
  if (code && symbolCanon && symbolCanon !== code) {
    return blocked('SYMBOL_MISMATCH', `종목코드·심볼 불일치로 매도 차단 (${rawLabel})`, { error: 'symbol_mismatch', message: '종목코드(code)와 심볼(symbol)이 서로 다른 종목입니다. 다시 확인해 주세요.' }, 400);
  }
  if (!/^\d{6}$/.test(code)) {
    return blocked('INVALID_ORDER', `국내주식 종목코드 오류로 매도 차단 (${rawLabel})`, { error: 'invalid_order', message: '국내주식 종목코드 6자리(예: 005930)가 필요합니다.' }, 400);
  }
  const qtyNum = Number(body?.quantity);
  if (!Number.isInteger(qtyNum) || qtyNum <= 0) {
    return blocked('INVALID_ORDER', `매도 수량 오류로 차단 (${rawLabel})`, { error: 'invalid_order', message: '매도 수량(quantity)은 1주 이상의 정수여야 합니다.' }, 400);
  }
  const qty = new Decimal(qtyNum);
  const otRaw = String(body?.orderType ?? body?.ordDvsn ?? '').trim().toLowerCase();
  const orderType = (otRaw === '00' || otRaw === 'limit') ? '00' : ((otRaw === '01' || otRaw === 'market') ? '01' : null);
  if (!orderType) {
    return blocked('INVALID_ORDER_TYPE', `orderType 오류로 매도 차단 (${rawLabel})`, { error: 'invalid_order_type', message: "orderType은 '00'(지정가) 또는 '01'(시장가)만 허용됩니다.", allowedOrderTypes: ['00', '01'] }, 400);
  }
  const orderTypeLabel = orderType === '00' ? '지정가' : '시장가';
  let orderPrice = new Decimal(0);
  if (orderType === '00') {
    const pRaw = Number(body?.price);
    if (!Number.isFinite(pRaw) || pRaw <= 0) {
      return blocked('INVALID_PRICE', `지정가 누락·오류로 매도 차단 (${rawLabel})`, { error: 'invalid_price', message: '지정가 매도(orderType 00)는 0보다 큰 price가 필수입니다.' }, 400);
    }
    // [P1 수정] 매도 지정가는 내림하지 않는다 — KRX 호가단위에 정확히 맞는 가격만 허용한다(요청 최저가 훼손 금지).
    const pDec = new Decimal(pRaw);
    const tick = krxTickSize(pRaw);
    if (!pDec.isInteger() || !pDec.mod(tick).eq(0)) {
      return blocked('INVALID_PRICE', `호가단위 불일치로 매도 차단 (${rawLabel} price=${pRaw})`, {
        error: 'invalid_price',
        message: `지정가(${pRaw})가 KRX 호가단위(${tick}원)에 맞지 않습니다. 예: ${pDec.minus(pDec.mod(tick)).toFixed(0)}원 또는 ${pDec.minus(pDec.mod(tick)).plus(tick).toFixed(0)}원.`,
        tickSize: tick,
      }, 400);
    }
    orderPrice = pDec;
  }
  const clientCapRaw = body?.maxOrderKrw;
  if (clientCapRaw !== undefined && clientCapRaw !== null && clientCapRaw !== '') {
    const c = Number(clientCapRaw);
    if (!Number.isFinite(c) || c <= 0) {
      return blocked('INVALID_BUDGET', `maxOrderKrw 오류로 매도 차단 (${rawLabel})`, { error: 'invalid_budget', message: 'maxOrderKrw는 0보다 큰 금액이어야 합니다.' }, 400);
    }
  }

  // [P0/P1 수정] 전략 참조가 있는 매도는 매수와 같은 관찰전용 정책 게이트를 거친다(정책 조회 실패도 fail-closed).
  const strategyRefId = String(body?.strategyId || body?.strategy_id || body?.savedStrategyId || body?.strategy?.id || '').trim();
  const strategyRefName = String(body?.strategyName || body?.strategy?.name || '').trim();
  if (strategyRefId || strategyRefName) {
    const policyGate = await evaluateStrategyOrderPolicy(env, { strategyId: strategyRefId, strategyName: strategyRefName });
    if (policyGate.blocked) {
      return blocked(
        policyGate.error === OBSERVATION_ONLY_BLOCK_REASON ? 'OBSERVATION_ONLY' : 'STRATEGY_POLICY_UNKNOWN',
        `매매법 실행 자격 차단(매도): ${policyGate.matchedName || policyGate.strategyName || '-'} (${rawLabel}) ${policyGate.reasons.join(', ')}`,
        { error: policyGate.error, reason: policyGate.error, message: policyGate.message, reasons: policyGate.reasons, strategyName: policyGate.strategyName, matchedStrategyId: policyGate.matchedId },
        policyGate.status,
      );
    }
  }

  const isLive = kis.mode === 'live';
  const trId = isLive ? 'TTTC0801U' : 'VTTC0801U';
  const orderEndpoint = '/uapi/domestic-stock/v1/trading/order-cash';
  const baseUrl = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';

  // ── KIS 실제 보유수량 검증 (공매도 절대 차단 — 서버(KIS 잔고) 기준) ──
  const verifyHoldings = async () => {
    let token;
    try { token = await getKisAccessToken(env, isLive); }
    catch {
      return { ok: false, response: await blocked('TOKEN_UNAVAILABLE', `KIS 토큰 발급 실패로 매도 차단 (${rawLabel})`, { error: 'kis_holdings_unavailable', message: 'KIS 인증 토큰을 발급하지 못해 보유수량을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.' }, 502) };
    }
    const holdRes = await loadKisDomesticHoldings(sellCreds, isLive, token);
    if (!holdRes.ok) {
      if (holdRes.error === 'kis_account_invalid') {
        return { ok: false, response: await blocked('KIS_ACCOUNT_INVALID', `KIS 계좌번호 형식 오류로 매도 차단 (${rawLabel})`, { error: 'kis_account_invalid', message: 'KIS 계좌번호 형식을 확인해 주세요.', kis }, 503) };
      }
      return { ok: false, response: await blocked('HOLDINGS_UNKNOWN', `보유수량 확인 실패로 매도 차단 (${rawLabel})`, { error: 'kis_holdings_unavailable', message: '🔴 KIS 보유수량을 확인할 수 없어 매도 주문을 차단했습니다. 잠시 후 다시 시도해 주세요.' }, 502) };
    }
    const holding = holdRes.holdings.find((h) => h.code === code) || null;
    const name = String(holding?.name || body?.name || code).trim().slice(0, 50);
    if (!holding) {
      return { ok: false, response: await blocked('SHORT_SELL_BLOCKED', `🛑 공매도 차단: ${name}(${code}) 보유 수량 없음(요청 ${qty.toString()}주)`, {
        ok: false, error: 'insufficient_holdings', reason: 'short_sell_blocked',
        message: `🛑 보유 수량이 없어 매도를 차단했습니다(요청 ${qty.toString()}주 · 보유 0주). 공매도는 허용되지 않습니다.`,
        code, requestedQty: qtyNum, holdingQty: 0, sellableQty: 0,
      }, 400) };
    }
    const holdingQty = holding.holdingQty;
    const sellableQty = holding.sellableQty;
    // [P0 수정] ord_psbl_qty 누락·파싱 실패를 보유수량으로 대체(fail-open)하지 않고 차단한다.
    if (holdingQty === null || sellableQty === null) {
      return { ok: false, response: await blocked('HOLDINGS_UNVERIFIABLE', `매도가능수량 확인 불가로 매도 차단 (${name}(${code}))`, {
        ok: false, error: 'kis_holdings_unavailable', reason: 'sellable_qty_unverifiable',
        message: '🔴 KIS 잔고의 보유수량/주문가능수량(ord_psbl_qty) 값을 확인할 수 없어 매도 주문을 차단했습니다.',
        code, holdingQty, sellableQty,
      }, 502) };
    }
    if (sellableQty <= 0 || qty.gt(sellableQty)) {
      let reasonMsg;
      if (sellableQty <= 0 && holdingQty > 0) reasonMsg = `보유 ${holdingQty}주가 미체결 매도 주문 등으로 묶여 매도가능수량이 0주여서 매도를 차단했습니다.`;
      else if (sellableQty <= 0) reasonMsg = `보유 수량이 없어 매도를 차단했습니다(요청 ${qty.toString()}주 · 보유 0주). 공매도는 허용되지 않습니다.`;
      else reasonMsg = `요청 ${qty.toString()}주가 매도가능수량 ${sellableQty}주(보유 ${holdingQty}주)를 초과하여 공매도 방지를 위해 차단했습니다.`;
      return { ok: false, response: await blocked('SHORT_SELL_BLOCKED', `🛑 공매도 차단: ${name}(${code}) ${reasonMsg}`, {
        ok: false, error: 'insufficient_holdings', reason: 'short_sell_blocked', message: `🛑 ${reasonMsg}`,
        code, requestedQty: qtyNum, holdingQty, sellableQty,
      }, 400) };
    }
    return { ok: true, token, holding, name, holdingQty, sellableQty, account: holdRes.account };
  };

  const makeOrderPayload = (v) => ({
    CANO: v.account.cano,
    ACNT_PRDT_CD: v.account.product,
    PDNO: code,
    ORD_DVSN: orderType,
    ORD_QTY: qty.toString(),
    ORD_UNPR: orderType === '01' ? '0' : orderPrice.toFixed(0),
  });

  const makePreview = (v) => {
    const payload = makeOrderPayload(v);
    const refPriceBase = v.holding.currentPrice > 0 ? v.holding.currentPrice : v.holding.avgPrice;
    // 시장가 예상금액은 현재가(없으면 평단가) 기준 보수적 추정치 — 상한 검증에도 사용한다.
    const estimatedAmountKrw = orderType === '01'
      ? (refPriceBase > 0 ? new Decimal(refPriceBase).mul(qty).round().toNumber() : null)
      : orderPrice.mul(qty).round().toNumber();
    return {
      trId, endpoint: orderEndpoint, mode: kis.mode, isLive, code, name: v.name, side: 'SELL',
      orderType, orderTypeLabel, quantity: qtyNum,
      price: orderType === '01' ? null : orderPrice.toNumber(),
      estimatedAmountKrw,
      holdingQty: v.holdingQty, sellableQty: v.sellableQty, remainingSellableQty: v.sellableQty - qtyNum,
      payload: { ...payload, CANO: '********' },
    };
  };

  // ── [P0 수정] MAX_ORDER_KRW 상한 검증 (매수 경로와 동일한 서버 정책) ──
  const checkOrderCap = async (v) => {
    const rulesRes = await kvGetChecked(env, 'auto_trade_rules_v1', []);
    if (!rulesRes.ok) {
      return blocked('RULES_UNKNOWN', `자동매매 규칙·상한 조회 실패로 매도 차단 (${v.name}(${code}))`, { error: 'rules_unavailable', message: '🔴 자동매매 규칙·상한을 확인할 수 없어 매도 주문을 차단했습니다.' }, 503);
    }
    const rules = Array.isArray(rulesRes.value) ? rulesRes.value : [];
    const matchedRule = rules.find((r) => {
      if (!r || r.enabled === false) return false;
      if (String(r.market || 'KR').toUpperCase() === 'US') return false;
      return canonicalCode(r.code, 'KR') === code || canonicalCode(r.symbol, 'KR') === code;
    });
    const envCap = Number(env?.MAX_ORDER_KRW) > 0 ? Number(env.MAX_ORDER_KRW) : 1500000;
    const serverCap = Math.min(envCap, matchedRule && Number(matchedRule.maxOrderKrw) > 0 ? Number(matchedRule.maxOrderKrw) : Infinity);
    const clientCap = Number(body?.maxOrderKrw) > 0 ? Number(body.maxOrderKrw) : Infinity;
    const maxOrderKrw = new Decimal(Math.min(serverCap, clientCap));
    const preview = makePreview(v);
    if (preview.estimatedAmountKrw === null) {
      return blocked('LIMIT_UNVERIFIABLE', `시장가 매도 예상금액 산정 불가로 상한 확인 차단 (${v.name}(${code}))`, { error: 'max_order_unverifiable', message: '🔴 시장가 매도는 현재가 기준 예상금액으로 MAX_ORDER_KRW 상한을 검증하는데 KIS 잔고에 현재가·평단가가 없어 상한을 확인할 수 없습니다. 지정가로 요청해 주세요.' }, 400);
    }
    if (new Decimal(preview.estimatedAmountKrw).gt(maxOrderKrw)) {
      return blocked('LIMIT_EXCEEDED', `1회 매도 상한 초과 차단: ${v.name}(${code}) ${preview.estimatedAmountKrw.toLocaleString('ko-KR')}원 > 상한 ${maxOrderKrw.toNumber().toLocaleString('ko-KR')}원`, {
        error: 'max_order_exceeded',
        message: `🛡️ 1회 최대 주문 상한(${maxOrderKrw.toNumber().toLocaleString('ko-KR')}원)을 초과(${preview.estimatedAmountKrw.toLocaleString('ko-KR')}원)하여 매도가 차단되었습니다. 수량을 나누어 여러 번 매도해 주세요.`,
        estimatedAmountKrw: preview.estimatedAmountKrw, maxOrderKrw: maxOrderKrw.toNumber(),
      }, 400);
    }
    return null;
  };

  // ── dryRun: 락·멱등성 저널 없이 읽기 전용 잔고·상한 검증 후 미리보기 반환 (주문 POST 없음) ──
  if (isDryRun) {
    const v = await verifyHoldings();
    if (!v.ok) return v.response;
    const capErr = await checkOrderCap(v);
    if (capErr) return capErr;
    const preview = makePreview(v);
    await appendAuditLog(env, { type: 'ORDER_SELL_DRYRUN', status: 'OK', message: `[매도 드라이런] ${v.name}(${code}) ${qty.toString()}주 ${orderType === '01' ? '시장가' : `@ ${orderPrice.toFixed(0)}원`} (${kis.mode})` });
    return jsonResponse({ ok: true, dryRun: true, sell: preview, kis });
  }

  // ── 실전 매도 2단계 최종 확인(매수 경로와 동일) ──
  if (isLive && String(body?.confirmLive || '') !== 'LIVE_ORDER_CONFIRMED') {
    return blocked('LIVE_CONFIRM_REQUIRED', `실전 매도 2단계 최종 확인 누락으로 차단 (${rawLabel} ${qty.toString()}주)`, { error: 'live_confirm_required', message: '실전 매도 주문은 2단계 최종 확인(confirmLive: "LIVE_ORDER_CONFIRMED")이 필요합니다.' }, 400);
  }

  // ── [안전장치 2] DO 원자 락 + 멱등성 저널 (모의·실전 모두 DO 코디네이터 필수) ──
  if (!hasCoordinator(env)) {
    return blocked('ATOMIC_GUARD_UNAVAILABLE', `매도 원자적 락 미바인딩으로 차단 (${rawLabel})`, { error: 'atomic_guard_unavailable', message: '🔴 매도 주문은 원자적 주문 락·멱등성 저널(Durable Object 코디네이터)이 연결되어야만 실행할 수 있습니다.' }, 503);
  }
  const idemRaw = (request && request.headers && typeof request.headers.get === 'function')
    ? (request.headers.get('Idempotency-Key') || body?.idempotencyKey || '')
    : (body?.idempotencyKey || '');
  const idemInput = String(idemRaw || '').trim();
  if (idemInput && !/^[A-Za-z0-9_.:-]{8,96}$/.test(idemInput)) {
    return blocked('INVALID_IDEMPOTENCY_KEY', `멱등성 키 형식 오류로 매도 차단 (${rawLabel})`, { error: 'invalid_idempotency_key', message: '멱등성 키(Idempotency-Key / idempotencyKey)는 영문·숫자·._:- 조합 8~96자여야 합니다.' }, 400);
  }
  const sellFingerprint = hashText(['SELL', kis.mode, code, qty.toString(), orderType, orderType === '01' ? '0' : orderPrice.toString()].join('|'));
  const idemKey = idemInput || `sell-${sellFingerprint}`;
  const idemTtlMs = idemInput ? 24 * 60 * 60 * 1000 : 60000;
  const idemHoldMs = 24 * 60 * 60 * 1000;
  const idemOwner = `sell-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const idemMeta = { code, market: 'KR', qty: qty.toString(), price: orderType === '01' ? '0' : orderPrice.toString(), mode: kis.mode, source: idemInput ? 'client' : 'auto' };

  const replayFromJournal = (prev) => {
    if (!prev || typeof prev !== 'object') return null;
    if (prev.fingerprint && prev.fingerprint !== sellFingerprint) {
      return jsonResponse({ error: 'idempotency_key_conflict', message: '같은 멱등성 키가 다른 주문 내용(종목·수량·가격·모드)에 이미 사용되었습니다. 새 주문은 새 키로 요청해 주세요.' }, 409);
    }
    if (prev.state === 'ACCEPTED') {
      return jsonResponse({ ok: true, idempotentReplay: true, idempotencyKey: idemKey, order: prev.order || null });
    }
    if (prev.state === 'UNKNOWN') {
      return jsonResponse({ error: 'kis_sell_order_unknown', idempotentReplay: true, message: `같은 멱등성 키의 이전 매도 주문 응답을 확인하지 못했습니다(자동 재전송 금지). 체결 내역을 확인한 뒤 수동으로 처리해 주세요: ${prev.message || ''}`.trim() }, 502);
    }
    return jsonResponse({ error: 'order_in_progress', idempotentReplay: true, message: '같은 멱등성 키의 매도 주문이 이미 처리 중이거나 직전 결과가 확정되지 않았습니다. 체결 내역을 확인한 뒤 수동으로 처리해 주세요.' }, 409);
  };

  const begun = await idemBegin(env, idemKey, idemOwner, sellFingerprint, 15000, idemMeta);
  if (!begun.ok) {
    await idemFinishRetry(env, idemKey, idemOwner, 'RELEASED', {}, null, 2);
    return jsonResponse({ error: 'order_idempotency_unavailable', message: '매도 중복 방지 기록(원자적 코디네이터)을 확인하지 못해 주문을 차단했습니다.' }, 503);
  }
  if (begun.status === 'conflict') {
    return jsonResponse({ error: 'idempotency_key_conflict', message: '같은 멱등성 키가 다른 주문 내용(종목·수량·가격·모드)에 이미 사용되었습니다. 새 주문은 새 키로 요청해 주세요.' }, 409);
  }
  if (begun.status === 'existing') {
    return replayFromJournal(begun.existing) || jsonResponse({ error: 'order_in_progress', idempotentReplay: true, message: '같은 멱등성 키의 매도 주문이 이미 처리 중입니다. 체결 내역을 확인해 주세요.' }, 409);
  }

  const releaseReservation = async () => { await idemFinishRetry(env, idemKey, idemOwner, 'RELEASED', {}, null, 3); };
  const lockKey = `sell_order_lock:${code}`;
  const lockOwner = `sell-lock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const lockTtlMs = 60000;
  const lockRes = await claimCoordinatorLock(env, lockKey, lockOwner, lockTtlMs);
  if (!lockRes.ok) {
    await releaseReservation();
    return blocked('LOCK_UNAVAILABLE', `매도 중복 방지 락 확인 실패로 차단 (${rawLabel})`, { error: 'order_lock_unavailable', message: '중복 매도 방지 락(원자적 코디네이터)을 확인하지 못해 주문을 차단했습니다.' }, 503);
  }
  if (!lockRes.acquired) {
    await releaseReservation();
    return blocked('DUPLICATE_SELL', `60초 이내 중복 매도 차단: ${rawLabel} ${qty.toString()}주`, { error: 'duplicate_sell_blocked', message: '🛡️ 60초 이내 동일 종목 중복 매도가 감지되어 안전장치가 차단했습니다.' }, 409);
  }
  // 배포 전환기 보호: 구버전이 KV에 남긴 활성 매도 락도 확인한다.
  const legacyRes = await kvGetChecked(env, lockKey, null);
  if (!legacyRes.ok) {
    await releaseOrderLock(env, lockKey, lockOwner);
    await releaseReservation();
    return blocked('LOCK_UNAVAILABLE', `매도 중복 방지 락 조회 실패로 차단 (${rawLabel})`, { error: 'order_lock_unavailable', message: '중복 매도 방지 락을 확인하지 못해 주문을 차단했습니다.' }, 503);
  }
  const legacy = legacyRes.value;
  const legacyActive = Boolean(legacy && typeof legacy === 'object' && legacy.released !== true && legacy.dual !== true
    && (Number(legacy.expiresAt) > Date.now() || (Number(legacy.ts) > 0 && Date.now() - Number(legacy.ts) < lockTtlMs)));
  if (legacyActive) {
    await releaseOrderLock(env, lockKey, lockOwner);
    await releaseReservation();
    return blocked('DUPLICATE_SELL', `60초 이내 중복 매도 차단(레거시 락): ${rawLabel} ${qty.toString()}주`, { error: 'duplicate_sell_blocked', message: '🛡️ 60초 이내 동일 종목 중복 매도가 감지되어 안전장치가 차단했습니다.' }, 409);
  }
  await kvPut(env, lockKey, { ts: Date.now(), expiresAt: Date.now() + lockTtlMs, code, owner: lockOwner, dual: true });

  // [P0 수정] 잔고 재조회·검증은 락 획득 이후에 수행한다(오래된 잔고로 주문하는 TOCTOU 방지).
  const v = await verifyHoldings();
  if (!v.ok) {
    await releaseOrderLock(env, lockKey, lockOwner);
    await releaseReservation();
    return v.response;
  }
  const capErr = await checkOrderCap(v);
  if (capErr) {
    await releaseOrderLock(env, lockKey, lockOwner);
    await releaseReservation();
    return capErr;
  }

  // KIS 전송 직전: 15초 예약을 24시간 PENDING 으로 승격한다. 승격 실패 시 전송하지 않는다.
  const promoted = await idemFinishRetry(env, idemKey, idemOwner, 'PENDING', {}, Date.now() + idemHoldMs, 3);
  if (!(promoted.ok && promoted.updated === true)) {
    await releaseReservation();
    await releaseOrderLock(env, lockKey, lockOwner);
    if (!promoted.ok) {
      return jsonResponse({ error: 'order_guard_unavailable', message: '매도 멱등성 기록(원자적 코디네이터)을 갱신하지 못해 주문을 전송하지 않았습니다.' }, 503);
    }
    return jsonResponse({ error: 'order_in_progress', message: '같은 멱등성 키의 매도 주문이 이미 다른 요청에서 처리 중입니다.' }, 409);
  }

  const finishJournal = async (state, extra = {}) => {
    const patch = {};
    if (extra.order) patch.order = extra.order;
    if (extra.message !== undefined) patch.message = String(extra.message || '').slice(0, 240);
    const expiresAt = state === 'UNKNOWN' ? (Date.now() + idemHoldMs) : (Date.now() + idemTtlMs);
    const res = await idemFinishRetry(env, idemKey, idemOwner, state, patch, expiresAt, 3);
    return Boolean(res.ok && res.updated === true);
  };

  // ── KIS 매도 주문 전송 (비멱등 POST — 자동 재전송 없음, 30초 타임아웃 → UNKNOWN) ──
  //    [P1 수정] 이 try/catch 는 postKisOrder 호출만 감싼다. 접수 후처리(저널·감사로그)는 catch 밖에서 격리한다.
  let kisRes;
  try {
    kisRes = await postKisOrder(`${baseUrl}${orderEndpoint}`, {
      'Content-Type': 'application/json; charset=utf-8',
      authorization: `Bearer ${v.token}`,
      appkey: sellCreds.appKey,
      appsecret: sellCreds.appSecret,
      tr_id: trId,
    }, makeOrderPayload(v), { timeoutMs: 30000 });
  } catch (e) {
    const errMsg = String(e?.message || e).slice(0, 200);
    // postKisOrder 는 모든 예외에 kisOutcome(UNKNOWN/REJECTED)을 설정한다. 명시적 REJECTED/NOT_SENT 만 확정 실패로 본다.
    const definiteFail = e?.kisOutcome === 'REJECTED' || e?.kisOutcome === 'NOT_SENT';
    await appendAuditLog(env, { type: 'ORDER_SELL_FAILED', status: definiteFail ? 'FAILED' : 'UNKNOWN_ORDER', message: `${v.name}(${code}) ${qty.toString()}주 매도 주문 ${definiteFail ? '오류' : '응답 불명(재전송 금지)'}: ${errMsg}` });
    if (definiteFail) {
      await releaseReservation();
      await releaseOrderLock(env, lockKey, lockOwner);
      return jsonResponse({ error: 'kis_sell_order_failed', message: `KIS 매도 주문 처리 실패: ${errMsg}` }, 502);
    }
    // 접수 여부 불명: 저널을 UNKNOWN(24h)으로 고정하고 락을 유지해 자동·수동 재전송을 모두 막는다.
    await finishJournal('UNKNOWN', { message: errMsg });
    return jsonResponse({ error: 'kis_sell_order_unknown', idempotencyKey: idemKey, message: `KIS 매도 주문 응답을 확인하지 못했습니다(자동 재전송 금지). 체결 내역을 확인한 뒤 수동으로 처리해 주세요: ${errMsg}` }, 502);
  }

  // ── 접수 성공 후처리 (주문 성공을 실패로 오분류하지 않도록 별도 처리, 락·저널은 유지) ──
  const msg = `✅ [KIS ${isLive ? '실전' : '모의'} 매도 주문 접수] ${v.name}(${code}) ${qty.toString()}주 ${orderType === '01' ? '시장가' : `@ ${orderPrice.toFixed(0)}원`} (주문번호 ${kisRes.output?.ODNO || '-'})`;
  const orderSummary = {
    orderId: kisRes.output?.ODNO || '', trId, mode: kis.mode, code, name: v.name, side: 'SELL',
    orderType, orderTypeLabel, quantity: qtyNum,
    price: orderType === '01' ? null : orderPrice.toNumber(),
    lockBackend: 'durable-object', idempotencyKey: idemKey, message: msg,
  };
  const journalOk = await finishJournal('ACCEPTED', { order: orderSummary });
  if (!journalOk) await appendAuditLog(env, { type: 'ORDER_JOURNAL_FAILED', status: 'WARN', message: `KIS 매도 접수 후 멱등성 저널 기록 실패(재요청은 fail-closed 유지): ${v.name}(${code}) ${qty.toString()}주` });
  await appendAuditLog(env, { type: 'ORDER_SELL_SUBMITTED', status: kis.mode.toUpperCase(), message: msg });
  return jsonResponse({ ok: true, idempotencyKey: idemKey, order: orderSummary });
}

/** KIS 주문 POST 공통 처리 — 접수 여부 불명(UNKNOWN)과 확정 거절(REJECTED)을 구분한다. */
async function postKisOrder(url, headers, payload, opts = {}) {
  // [v22.14] opts.timeoutMs 가 주어지면 주문 fetch·본문 읽기에 타임아웃을 건다(타임아웃은 kisOutcome UNKNOWN).
  //  · 기존 매수 호출(opts 없음)은 동작이 그대로다.
  const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), ...(controller ? { signal: controller.signal } : {}) });
    } catch (e) {
      const err = new Error(String(e?.message || e));
      err.kisOutcome = 'UNKNOWN';
      throw err;
    }
    let text = '';
    try { text = await res.text(); } catch { const err = new Error('KIS 응답 본문 읽기 실패'); err.kisOutcome = 'UNKNOWN'; throw err; }
    let d = null;
    try { d = text ? JSON.parse(text) : null; } catch { d = null; }
    // [v22.2] KIS 업무 코드(rt_cd)가 명시적으로 확인된 경우에만 확정 거절(REJECTED)로 본다.
    // rt_cd 누락·비정상 구조·5xx·비JSON 응답은 접수 여부를 알 수 없으므로 UNKNOWN으로 둔다.
    const explicitReject = Boolean(d && typeof d === 'object' && typeof d.rt_cd === 'string' && d.rt_cd !== '' && d.rt_cd !== '0');
    if (!res.ok) {
      const err = new Error(d?.msg1 || `KIS HTTP ${res.status}`);
      err.kisOutcome = res.status >= 500 || !explicitReject ? 'UNKNOWN' : 'REJECTED';
      throw err;
    }
    if (!d || typeof d !== 'object') { const err = new Error('KIS 응답 형식 오류'); err.kisOutcome = 'UNKNOWN'; throw err; }
    if (typeof d.rt_cd !== 'string' || d.rt_cd === '') { const err = new Error('KIS 응답 결과 코드 누락'); err.kisOutcome = 'UNKNOWN'; throw err; }
    if (d.rt_cd !== '0') { const err = new Error(d.msg1 || 'KIS 주문 거절'); err.kisOutcome = 'REJECTED'; throw err; }
    return d;
  } finally {
    if (timer) clearTimeout(timer);
  }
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

  // [v22.10] 모드별 KIS 자격증명 확인 — 해당 모드의 전용 슬롯(또는 레거시 폴백)이 없으면
  //          다른 모드의 키로 조용히 주문하지 않고 fail-closed 로 차단한다(모의 키로 실전 URL 호출 금지).
  const orderCreds = kis.mode === 'simulation' ? null : resolveKisCredentials(env, kis.mode);
  if (kis.mode !== 'simulation' && !orderCreds.hasCredentials) {
    const credError = kis.mode === 'live' ? 'live_credentials_missing' : 'paper_credentials_missing';
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: credError.toUpperCase(), message: `${kis.mode === 'live' ? '실전' : '모의'} 자격증명이 없어 주문 차단 (${body?.name || body?.code})` });
    return jsonResponse({
      error: credError,
      message: kis.mode === 'live'
        ? '🔴 실전 모드에 필요한 KIS 실전 자격증명(KIS_LIVE_APP_KEY·KIS_LIVE_APP_SECRET·KIS_LIVE_ACCOUNT_NO)이 없어 주문을 차단했습니다. 모의 전용 키로 실전 서버에 주문하지 않습니다.'
        : '🔴 모의투자 모드에 필요한 KIS 모의투자 자격증명(KIS_PAPER_* 또는 레거시 KIS_*)이 없어 주문을 차단했습니다.',
      credentialSource: kis.credentialSource,
      credentialWarning: orderCreds.warning,
    }, 409);
  }

  const market = String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  // [v22.1] 종목코드를 한 번만 정규화해 규칙 매칭·중복 락·KIS 전송이 같은 표기를 쓰게 한다.
  const code = canonicalCode(body?.code || body?.symbol, market);
  // [v22.2] code와 symbol이 서로 다른 종목을 가리키면 다른 종목의 규칙이 적용될 수 있으므로 거부한다.
  const symbolCanon = canonicalCode(body?.symbol, market);
  if (code && symbolCanon && symbolCanon !== code) {
    return jsonResponse({ error: 'symbol_mismatch', message: '종목코드(code)와 심볼(symbol)이 서로 다른 종목입니다. 다시 확인해 주세요.' }, 400);
  }
  // [v22.3] 미국 주문 거래소 — 명시값이 있으면표준 코드로 정규화하고, 알 수 없는 값은 거부한다.
  let requestedExchange = null;
  if (market === 'US') {
    const exchRaw = body?.exchange;
    const exchStr = exchRaw === undefined || exchRaw === null ? '' : String(exchRaw).trim();
    if (exchStr !== '') {
      requestedExchange = kisOverseasExchange(exchStr);
      if (!requestedExchange) {
        return jsonResponse({ error: 'invalid_exchange', message: '해외 주문 거래소(exchange)는 NYSE·NASD·AMEX 중 하나여야 합니다.' }, 400);
      }
    }
  }
  const name = String(body?.name || code).trim().slice(0, 50);
  const quotePrice = new Decimal(Number(body?.price) || 0);
  const qty = new Decimal(Number(body?.quantity) || 0).floor();

  if (!code || !quotePrice.isFinite() || quotePrice.lte(0) || !qty.isFinite() || qty.lte(0)) {
    return jsonResponse({ error: 'invalid_order', message: '종목코드, 가격, 수량(1주 이상)을 확인해 주세요.' }, 400);
  }
  // [v22.1] 검증가와 실제 전송가를 일치시킨다(매수 지정가는 호가단위로 내림).
  const orderPrice = normalizeOrderPrice(quotePrice, market);
  if (orderPrice.lte(0)) {
    return jsonResponse({ error: 'invalid_order', message: '호가단위 보정 후 주문가가 0 이하가 되어 주문할 수 없습니다.' }, 400);
  }
  // [v22.1] 비시뮬레이션 주문은 안전장치 저장소(킬스위치·락·규칙) 없이 진행할 수 없다.
  if (kis.mode !== 'simulation' && !hasKv(env)) {
    return jsonResponse({ error: 'kv_unavailable', message: '🔴 안전장치 저장소가 연결되지 않아 실제·모의 주문을 차단했습니다.' }, 503);
  }
  // [v22.3] PIN 미설정 시 실주문(KIS 모의투자·실전 주문)을 fail-closed 차단한다 — 안전 시뮬레이션은 허용.
  if (kis.mode !== 'simulation') {
    const pinDenied = await requirePinEnabled(env, jsonResponse, request);
    if (pinDenied) return pinDenied;
  }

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
    const rMarket = String(r.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
    if (rMarket !== market) return false;
    // [v22.1] 저장 규칙의 코드도 같은 정규화를 적용(005930.KS 규칙 우회 차단).
    const rCode = canonicalCode(r.code, rMarket);
    const rSym = canonicalCode(r.symbol, rMarket);
    // [v22.2] 규칙은 실제 주문 종목(normalized code)과의 일치만으로 선택한다(symbol 불일치는 위에서 거부됨).
    if (rCode && rCode === code) return true;
    if (rSym && rSym === code) return true;
    return false;
  });
  // [v22.10] 관찰 전용(observationOnly)·HOLD·QUARANTINE 매매법은 주문을 하드 차단한다.
  //  요청의 strategyId·strategyName 또는 매칭된 저장 규칙의 strategyName/strategyId 를 기준으로 판정한다.
  const policyGate = await evaluateStrategyOrderPolicy(env, {
    strategyId: body?.strategyId || body?.strategy_id || body?.savedStrategyId || matchedRule?.strategyId || '',
    strategyName: body?.strategyName || matchedRule?.strategyName || '',
  });
  if (policyGate.blocked) {
    await appendAuditLog(env, { type: 'ORDER_BLOCKED', status: policyGate.error === OBSERVATION_ONLY_BLOCK_REASON ? 'OBSERVATION_ONLY' : 'STRATEGY_POLICY_UNKNOWN', message: `매매법 실행 자격 차단: ${policyGate.matchedName || policyGate.strategyName || '-'} (${body?.name || body?.code}) ${policyGate.reasons.join(', ')}` });
    return jsonResponse({
      error: policyGate.error,
      reason: policyGate.error,
      message: policyGate.message,
      reasons: policyGate.reasons,
      strategyName: policyGate.strategyName,
      matchedStrategyId: policyGate.matchedId,
    }, policyGate.status);
  }
  // [v22.3] 미국 주문 거래소 확정 — 기본값 NASD 추정 금지. 요청 또는 저장 규칙에 명시된 거래소만 허용.
  let orderExchange = null;
  if (market === 'US') {
    const ruleExchange = matchedRule ? kisOverseasExchange(matchedRule.exchange) : null;
    orderExchange = requestedExchange || ruleExchange;
    if (!orderExchange) {
      return jsonResponse({
        error: 'exchange_required',
        message: '🇺🇸 미국 주문은 거래소(exchange: NASD·NYSE·AMEX)를 반드시 명시해야 합니다. 기본값으로 추정해 주문하지 않습니다.',
        allowedExchanges: ['NASD', 'NYSE', 'AMEX'],
      }, 400);
    }
    if (requestedExchange && ruleExchange && requestedExchange !== ruleExchange) {
      return jsonResponse({
        error: 'exchange_mismatch',
        message: `요청 거래소(${requestedExchange})가 저장된 자동매매 규칙의 거래소(${ruleExchange})와 달라 오주문 방지를 위해 차단했습니다.`,
      }, 400);
    }
  }
  const envCap = Number(env?.MAX_ORDER_KRW) > 0 ? Number(env.MAX_ORDER_KRW) : 1500000;
  const serverCap = Math.min(envCap, matchedRule && Number(matchedRule.maxOrderKrw) > 0 ? Number(matchedRule.maxOrderKrw) : Infinity);
  const clientCap = Number(body?.maxOrderKrw) > 0 ? Number(body.maxOrderKrw) : Infinity;
  const maxOrderKrw = new Decimal(Math.min(serverCap, clientCap));
  // 기준가: 저장된 규칙의 entryPrice를 우선(서버 정책), 없을 때만 요청 refPrice를 쓴다.
  const refPriceValue = matchedRule && Number(matchedRule.entryPrice) > 0
    ? Number(matchedRule.entryPrice)
    : (Number(body?.refPrice) > 0 ? Number(body.refPrice) : 0);
  const refPrice = new Decimal(refPriceValue || 0);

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
  let budgetCap = Infinity;
  if (body?.budgetKrw !== undefined && body?.budgetKrw !== null && body?.budgetKrw !== '') {
    const budget = Number(body.budgetKrw);
    if (!Number.isFinite(budget) || budget < 0) return jsonResponse({ error: 'invalid_budget', message: '자동매매 투입 한도를 올바른 금액으로 입력해 주세요.' }, 400);
    budgetCap = budget;
  }
  // [v22.1] 저장된 규칙의 투자 한도(budgetKrw)도 서버 상한으로 강제한다.
  if (matchedRule && Number(matchedRule.budgetKrw) > 0) budgetCap = Math.min(budgetCap, Number(matchedRule.budgetKrw));
  if (orderKrw.gt(budgetCap)) {
    return jsonResponse({ error: 'budget_exceeded', message: `자동매매 투입 한도(${Math.round(budgetCap).toLocaleString('ko-KR')}원)를 초과하는 주문입니다. 투자금 또는 수량을 조정해 주세요.` }, 400);
  }

  // [안전장치 4] Fat-Finger 이상 가격 (±20% 이탈) 차단
  if (refPrice.gt(0)) {
    const dev = orderPrice.minus(refPrice).abs().div(refPrice).mul(100);
    if (dev.gt(20)) {
      return jsonResponse({ error: 'fat_finger_blocked', message: `🛡️ 주문가가 기준가 대비 ${dev.toFixed(1)}% 이탈하여 오주문 방지를 위해 차단되었습니다.` }, 400);
    }
  }

  // ── [안전장치 2 + 멱등성] KV 비원자성 방어: 멱등성 키 저널 + 원자적 락 가드 (v22.3) ──
  //  · 멱등성 키: 요청 헤더 Idempotency-Key 또는 body.idempotencyKey (미지정 시 자동 키 = 60초 중복 방지용)
  //  · 멱등성 저널: DO 바인딩 시 DO storage 에서 "확인+예약(PENDING)"을 원자적으로 처리한다.
  //    (KV 저널은 같은 키 초당 1회 쓰기 제한·지연 읽기 때문에 DO 미바인딩 환경의 최선노력 폴백으로만 사용)
  //  · 락: Durable Object 코디네이터(원자적) → 미바인딩 시 KV 최선노력(재조회 검증). 실전(live)은 DO 없으면 차단.
  const idemRaw = (request && request.headers && typeof request.headers.get === 'function')
    ? (request.headers.get('Idempotency-Key') || body?.idempotencyKey || '')
    : (body?.idempotencyKey || '');
  const idemInput = String(idemRaw || '').trim();
  if (idemInput && !/^[A-Za-z0-9_.:-]{8,96}$/.test(idemInput)) {
    return jsonResponse({ error: 'invalid_idempotency_key', message: '멱등성 키(idempotencyKey / Idempotency-Key)는 영문·숫자·._:- 조합 8~96자여야 합니다.' }, 400);
  }
  // [v22.3] 지문에 확정 거래소(orderExchange)까지 포함 — 거래소만 다른 주문을 같은 주문으로 오인하지 않는다.
  const orderFingerprint = hashText([market, orderExchange || '', code, qty.toString(), orderPrice.toString(), kis.mode].join('|'));
  const idemKey = idemInput || `auto-${orderFingerprint}`;
  const idemTtlMs = idemInput ? 24 * 60 * 60 * 1000 : 60000;
  const idemHoldMs = 24 * 60 * 60 * 1000; // PENDING·UNKNOWN 은 자동 키여도 최소 24시간 보존(fail-closed)
  const idemStoreKey = `order_idem:${idemKey}`;
  const useDoIdem = hasCoordinator(env);
  const idemOwner = `ord-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const idemMeta = {
    code, market, exchange: market === 'US' ? orderExchange : null,
    qty: qty.toString(), price: orderPrice.toString(), mode: kis.mode,
    source: idemInput ? 'client' : 'auto',
  };

  // 기존 저널 레코드를 멱등 재응답/충돌 응답으로 변환한다(없으면 null → 신규 진행).
  const replayFromJournal = (prev) => {
    if (!prev || typeof prev !== 'object') return null;
    if (prev.fingerprint && prev.fingerprint !== orderFingerprint) {
      return jsonResponse({ error: 'idempotency_key_conflict', message: '같은 멱등성 키가 다른 주문 내용(종목·거래소·수량·가격·모드)에 이미 사용되었습니다. 새 주문은 새 키로 요청해 주세요.' }, 409);
    }
    // 이미 확정된 주문은 재전송하지 않고 같은 결과를 그대로 돌려준다(멱등 재응답).
    if (prev.state === 'ACCEPTED' || prev.state === 'SIMULATED') {
      return jsonResponse({ ok: true, idempotentReplay: true, idempotencyKey: idemKey, order: prev.order || null });
    }
    if (prev.state === 'UNKNOWN') {
      return jsonResponse({ error: 'kis_order_unknown', idempotentReplay: true, message: `같은 멱등성 키의 이전 주문 응답을 확인하지 못했습니다(자동 재전송 금지). 체결 내역을 확인한 뒤 수동으로 처리해 주세요: ${prev.message || ''}`.trim() }, 502);
    }
    // PENDING(처리 중) 이거나 직전 요청이 결과를 남기지 못한 경우 — 재전송 금지.
    return jsonResponse({ error: 'order_in_progress', idempotentReplay: true, message: '같은 멱등성 키의 주문이 이미 처리 중이거나 직전 처리 결과가 확정되지 않았습니다. 체결 내역을 확인한 뒤 수동으로 처리해 주세요.' }, 409);
  };

  if (useDoIdem) {
    // ① 멱등성 확인+예약을 DO 단일 직렬화 구간에서 원자적으로 수행(키 단위 경쟁 불가).
    //    예약은 짧은 TTL(15초)로만 잡고, KIS 전송 직전에 24시간 PENDING 으로 승격한다
    //    (응답 유실·미전송 경로에서의 장시간 예약 누수 방지).
    const begun = await idemBegin(env, idemKey, idemOwner, orderFingerprint, 15000, idemMeta);
    if (!begun.ok) {
      await idemFinishRetry(env, idemKey, idemOwner, 'RELEASED', {}, null, 2);
      return jsonResponse({ error: 'order_idempotency_unavailable', message: '주문 중복 방지 기록(원자적 코디네이터)을 확인하지 못해 주문을 차단했습니다.' }, 503);
    }
    if (begun.status === 'conflict') {
      return jsonResponse({ error: 'idempotency_key_conflict', message: '같은 멱등성 키가 다른 주문 내용(종목·거래소·수량·가격·모드)에 이미 사용되었습니다. 새 주문은 새 키로 요청해 주세요.' }, 409);
    }
    if (begun.status === 'existing') {
      return replayFromJournal(begun.existing) || jsonResponse({ error: 'order_in_progress', idempotentReplay: true, message: '같은 멱등성 키의 주문이 이미 처리 중입니다. 체결 내역을 확인해 주세요.' }, 409);
    }
  } else {
    // KV 최선노력 저널(DO 미바인딩 환경: 안전 시뮬레이션·모의투자 전용).
    const idemRes = await kvGetChecked(env, idemStoreKey, null);
    if (!idemRes.ok) {
      return jsonResponse({ error: 'order_idempotency_unavailable', message: '주문 중복 방지 기록을 확인하지 못해 주문을 차단했습니다.' }, 503);
    }
    const prevIdem = idemRes.value;
    if (prevIdem && typeof prevIdem === 'object' && Number(prevIdem.expiresAt) > Date.now()) {
      const replay = replayFromJournal(prevIdem);
      if (replay) return replay;
    }
  }

  const lockCode = code.replace(/[^A-Za-z0-9._-]/g, '_');
  const lockKey = `order_lock:${lockCode}:${qty.toString()}`;
  const lockOwner = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const lockTtlMs = 60000;
  let lockBackend = 'none';

  // 주문을 보내지 않았음이 확정된 경우(락 실패·확인문 누락·확정 거절·미전송)만 예약을 풀어 재시도를 허용한다.
  const releaseJournalReservation = async () => {
    if (useDoIdem) {
      await idemFinishRetry(env, idemKey, idemOwner, 'RELEASED', {}, null, 3);
      return;
    }
    if (hasKv(env)) {
      await kvPut(env, idemStoreKey, { idemKey, state: 'RELEASED', expiresAt: 0, updatedAt: new Date().toISOString() }, { expirationTtl: 60 });
    }
  };

  if (useDoIdem) {
    const lockRes = await claimCoordinatorLock(env, lockKey, lockOwner, lockTtlMs);
    if (!lockRes.ok) {
      await releaseJournalReservation();
      return jsonResponse({ error: 'order_lock_unavailable', message: '중복 주문 방지 락(원자적 코디네이터)을 확인하지 못해 주문을 차단했습니다.' }, 503);
    }
    if (!lockRes.acquired) {
      await releaseJournalReservation();
      return jsonResponse({ error: 'duplicate_order_blocked', message: '🛡️ 60초 이내 동일 종목 중복 주문이 감지되어 안전장치가 차단했습니다.' }, 409);
    }
    // [v22.3] 배포 전환기 보호: 구버전이 KV에 남긴 활성 중복 주문 락도 확인한다(DO 락과 별개 저장소).
    const legacyRes = await kvGetChecked(env, lockKey, null);
    if (!legacyRes.ok) {
      await releaseOrderLock(env, lockKey, lockOwner);
      await releaseJournalReservation();
      return jsonResponse({ error: 'order_lock_unavailable', message: '중복 주문 방지 락을 확인하지 못해 주문을 차단했습니다.' }, 503);
    }
    const legacy = legacyRes.value;
    // dual:true 는 이 버전이 전환기 호환용으로 남긴 자기 레코드이므로 '오래된 락'으로 보지 않는다.
    const legacyActive = Boolean(legacy && typeof legacy === 'object' && legacy.released !== true && legacy.dual !== true
      && (Number(legacy.expiresAt) > Date.now() || (Number(legacy.ts) > 0 && Date.now() - Number(legacy.ts) < lockTtlMs)));
    if (legacyActive) {
      await releaseOrderLock(env, lockKey, lockOwner);
      await releaseJournalReservation();
      return jsonResponse({ error: 'duplicate_order_blocked', message: '🛡️ 60초 이내 동일 종목 중복 주문이 감지되어 안전장치가 차단했습니다.' }, 409);
    }
    // [v22.3] 전환기 구버전 인스턴스(DO 락을 모름)도 중복을 보도록 KV 락을 best-effort 로 남긴다(dual 표시).
    if (hasKv(env)) {
      await kvPut(env, lockKey, { ts: Date.now(), expiresAt: Date.now() + lockTtlMs, code, market, owner: lockOwner, dual: true });
    }
    lockBackend = 'durable-object';
  } else {
    // [v22.3] 실전(실제 돈) 주문은 원자적 직렬화(DO) 없이 진행하지 않는다(fail-closed).
    if (kis.mode === 'live') {
      return jsonResponse({ error: 'atomic_guard_unavailable', message: '🔴 실전 주문은 원자적 주문 락(Durable Object 코디네이터)이 연결되어야만 실행할 수 있습니다. 잠시 후 다시 시도하거나 바인딩을 확인해 주세요.' }, 503);
    }
    const kvVerifyRaw = env?.KV_LOCK_VERIFY_MS;
    const kvVerifyMs = kvVerifyRaw !== undefined && kvVerifyRaw !== null && kvVerifyRaw !== '' && Number.isFinite(Number(kvVerifyRaw)) ? Number(kvVerifyRaw) : undefined;
    const kvLock = await claimKvLock(env.LEARNING_KV, lockKey, lockOwner, lockTtlMs, { verifyDelayMs: kvVerifyMs });
    if (!kvLock.ok) {
      return jsonResponse({ error: 'order_lock_unavailable', message: '중복 주문 방지 락을 확인·저장하지 못해 주문을 차단했습니다.' }, 503);
    }
    if (!kvLock.acquired) {
      return jsonResponse({ error: 'duplicate_order_blocked', message: '🛡️ 60초 이내 동일 종목 중복 주문이 감지되어 안전장치가 차단했습니다.' }, 409);
    }
    lockBackend = kvLock.backend === 'kv' ? 'kv-best-effort' : kvLock.backend;
  }

  // KV 폴백 저널 — KIS 호출 전에 PENDING 으로 기록해, 중간에 응답이 끊겨도 재전송을 막는다.
  let pendingJournal = null;
  if (!useDoIdem) {
    pendingJournal = {
      idemKey, fingerprint: orderFingerprint, source: idemInput ? 'client' : 'auto', state: 'PENDING',
      code, market, exchange: market === 'US' ? orderExchange : null,
      qty: qty.toString(), price: orderPrice.toString(), mode: kis.mode, lockKey,
      createdAt: new Date().toISOString(), expiresAt: Date.now() + idemHoldMs,
    };
    const journalSaved = await kvPut(env, idemStoreKey, pendingJournal, { expirationTtl: Math.ceil(idemHoldMs / 1000) });
    if (hasKv(env) && !journalSaved) {
      await releaseOrderLock(env, lockKey, lockOwner);
      return jsonResponse({ error: 'order_guard_unavailable', message: '주문 멱등성 기록을 저장하지 못해 주문을 차단했습니다.' }, 503);
    }
  }
  const finishJournal = async (state, extra = {}) => {
    if (useDoIdem) {
      const patch = {};
      if (extra.order) patch.order = extra.order;
      if (extra.message !== undefined) patch.message = String(extra.message || '').slice(0, 240);
      // ACCEPTED/SIMULATED: 명시 키=24h, 자동 키=60s 재응답 보존. UNKNOWN: 항상 24h 보존(자동 재전송 금지).
      const expiresAt = state === 'UNKNOWN' ? (Date.now() + idemHoldMs) : (Date.now() + idemTtlMs);
      const res = await idemFinishRetry(env, idemKey, idemOwner, state, patch, expiresAt, 3);
      return Boolean(res.ok && res.updated === true);
    }
    const rec = { ...pendingJournal, ...extra, state, updatedAt: new Date().toISOString() };
    if (state === 'ACCEPTED' || state === 'SIMULATED') rec.expiresAt = Date.now() + idemTtlMs;
    if (state === 'UNKNOWN') rec.expiresAt = Date.now() + idemHoldMs;
    const ttlMs = Math.max(60000, Number(rec.expiresAt) - Date.now());
    return await kvPut(env, idemStoreKey, rec, { expirationTtl: Math.ceil(ttlMs / 1000) });
  };
  // 재시도 가능한 확정 실패(미전송·확정 거절·확인문 누락): 저널 만료 + 락 해제.
  const abandonOrder = async (extra = {}) => {
    if (useDoIdem) {
      await idemFinishRetry(env, idemKey, idemOwner, 'RELEASED', {}, null, 3);
    } else {
      await kvPut(env, idemStoreKey, { ...pendingJournal, ...extra, state: 'RELEASED', expiresAt: 0, updatedAt: new Date().toISOString() }, { expirationTtl: 60 });
    }
    await releaseOrderLock(env, lockKey, lockOwner);
  };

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
      exchange: market === 'US' ? orderExchange : undefined,
      lockBackend,
      status: 'SIMULATED_OK',
      message: `🧪 [안전 시뮬레이션 체결] 실제 자금 출금 없이 ${name}(${code}) ${qty.toString()}주 주문 검증 완료 (${orderKrw.toNumber().toLocaleString('ko-KR')}원)`,
    };
    await finishJournal('SIMULATED', { order: simOrder });
    await appendAuditLog(env, { type: 'KIS_SIMULATION', status: 'OK', message: simOrder.message });
    return jsonResponse({ ok: true, order: simOrder });
  }

  // 실전 모드일 때 2중 확인 문자 필수 검증
  if (kis.mode === 'live' && String(body?.confirmLive || '') !== 'LIVE_ORDER_CONFIRMED') {
    await abandonOrder({ message: 'live_confirm_required' });
    return jsonResponse({ error: 'live_confirm_required', message: '실전 주문은 2단계 최종 확인이 필요합니다.' }, 400);
  }

  // KIS 전송 직전: 짧은 예약(15초)을 24시간 PENDING 으로 승격한다. 승격 실패 시 전송하지 않는다.
  if (useDoIdem) {
    const promoted = await idemFinishRetry(env, idemKey, idemOwner, 'PENDING', {}, Date.now() + idemHoldMs, 3);
    if (!(promoted.ok && promoted.updated === true)) {
      // 승격 응답이 유실됐을 수 있으므로(DO 에는 반영됨) 미전송 확정 경로로 예약 해제를 재시도한다.
      await abandonOrder({ message: 'promotion_failed' });
      if (!promoted.ok) {
        return jsonResponse({ error: 'order_guard_unavailable', message: '주문 멱등성 기록(원자적 코디네이터)을 갱신하지 못해 주문을 전송하지 않았습니다.' }, 503);
      }
      return jsonResponse({ error: 'order_in_progress', message: '같은 멱등성 키의 주문이 이미 다른 요청에서 처리 중입니다.' }, 409);
    }
  }

  // 한국투자증권 공식 REST API 주문 전송 (모의투자 Paper 또는 실전 Live)
  try {
    const isLive = kis.mode === 'live';
    // 토큰 발급 실패는 주문이 전송되지 않은 확정 실패다(재전송 위험 없음).
    let token;
    try { token = await getKisAccessToken(env, isLive); }
    catch (e) { const err = new Error(String(e?.message || e)); err.kisOutcome = 'NOT_SENT'; throw err; }
    const baseUrl = isLive ? 'https://openapi.koreainvestment.com:9443' : 'https://openapivts.koreainvestment.com:29443';
    // [v22.10] 해당 모드에서 해석된 자격증명·계좌를 사용한다(전용 슬롯 우선, 없을 때만 레거시 폴백).
    const acctRaw = String((orderCreds && orderCreds.accountNo) || '').replace(/[^0-9]/g, '');
    const CANO = acctRaw.slice(0, 8);
    const ACNT_PRDT_CD = acctRaw.slice(8, 10) || '01';

    if (market === 'KR') {
      const trId = isLive ? 'TTTC0802U' : 'VTTC0802U';
      // [v22.0] 주문 POST는 멱등하지 않으므로 pRetry 자동 재전송을 제거했다(이중 체결 방지).
      const kisRes = await postKisOrder(`${baseUrl}/uapi/domestic-stock/v1/trading/order-cash`, {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
        appkey: orderCreds.appKey,
        appsecret: orderCreds.appSecret,
        tr_id: trId,
      }, {
        CANO,
        ACNT_PRDT_CD,
        PDNO: code,
        ORD_DVSN: '00', // 지정가
        ORD_QTY: qty.toString(),
        ORD_UNPR: orderPrice.toFixed(0),
      });

      const msg = `✅ [KIS ${isLive ? '실전' : '모의'} 주문 접수] ${name}(${code}) ${qty.toString()}주 (주문번호 ${kisRes.output?.ODNO || '-'})`;
      const orderSummary = { orderId: kisRes.output?.ODNO || '', mode: kis.mode, code, name, quantity: qty.toNumber(), price: orderPrice.toNumber(), message: msg };
      const journalOk = await finishJournal('ACCEPTED', { order: orderSummary });
      if (!journalOk) await appendAuditLog(env, { type: 'ORDER_JOURNAL_FAILED', status: 'WARN', message: `KIS 주문 접수 후 멱등성 저널 기록 실패(재요청은 fail-closed 유지): ${name}(${code}) ${qty.toString()}주` });
      await appendAuditLog(env, { type: 'KIS_ORDER', status: kis.mode.toUpperCase(), message: msg });
      return jsonResponse({ ok: true, idempotencyKey: idemKey, order: orderSummary });
    } else {
      const trId = isLive ? 'TTTT1002U' : 'VTTT1002U';
      // [v22.0] 주문 POST는 멱등하지 않으므로 pRetry 자동 재전송을 제거했다(이중 체결 방지).
      // [v22.3] 거래소 코드는 검증·확정된 orderExchange 만 사용한다(기본값 NASD 추정 제거).
      const kisRes = await postKisOrder(`${baseUrl}/uapi/overseas-stock/v1/trading/order`, {
        'Content-Type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
        appkey: orderCreds.appKey,
        appsecret: orderCreds.appSecret,
        tr_id: trId,
      }, {
        CANO,
        ACNT_PRDT_CD,
        OVRS_EXCG_CD: orderExchange,
        PDNO: code.toUpperCase(),
        ORD_QTY: qty.toString(),
        OVRS_ORD_UNPR: orderPrice.toFixed(2),
        ORD_SVR_DVSN_CD: '0',
        ORD_DVSN: '00',
      });

      const msg = `✅ [KIS 미국 ${isLive ? '실전' : '모의'} 주문 접수] ${name}(${code}) ${qty.toString()}주 (${orderExchange}, 주문번호 ${kisRes.output?.ODNO || '-'})`;
      const orderSummary = { orderId: kisRes.output?.ODNO || '', mode: kis.mode, code, name, market, exchange: orderExchange, quantity: qty.toNumber(), price: orderPrice.toNumber(), message: msg };
      const journalOk = await finishJournal('ACCEPTED', { order: orderSummary });
      if (!journalOk) await appendAuditLog(env, { type: 'ORDER_JOURNAL_FAILED', status: 'WARN', message: `KIS 주문 접수 후 멱등성 저널 기록 실패(재요청은 fail-closed 유지): ${name}(${code}) ${qty.toString()}주` });
      await appendAuditLog(env, { type: 'KIS_ORDER', status: kis.mode.toUpperCase(), message: msg });
      return jsonResponse({ ok: true, idempotencyKey: idemKey, order: orderSummary });
    }
  } catch (e) {
    const errMsg = String(e?.message || e).slice(0, 200);
    // [v22.0] 응답을 받지 못한 주문은 "접수 여부 불명(UNKNOWN_ORDER)"으로 구분한다 — 자동 재전송 금지, 체결 조회 후 수동 확인.
    // [v22.1] postKisOrder가 판정한 kisOutcome(UNKNOWN/REJECTED/NOT_SENT)을 우선 신뢰한다.
    const ambiguous = e?.kisOutcome === 'UNKNOWN'
      || (e?.kisOutcome !== 'REJECTED' && e?.kisOutcome !== 'NOT_SENT'
        && /fetch failed|network|timeout|timed out|aborted|Unexpected end|JSON|에러/i.test(errMsg) && !/KIS HTTP|rt_cd|msg1/i.test(errMsg));
    await appendAuditLog(env, { type: ambiguous ? 'KIS_ORDER_UNKNOWN' : 'KIS_ORDER_ERROR', status: ambiguous ? 'UNKNOWN_ORDER' : 'FAILED', message: `${name} 주문 ${ambiguous ? '응답 불명(재전송 금지)' : '오류'}: ${errMsg}` });
    if (ambiguous) {
      // 접수 여부 불명은 저널에 UNKNOWN 으로 고정(24h)하고 락·키를 유지해 같은 멱등성 키의 재전송을 막는다.
      await finishJournal('UNKNOWN', { message: errMsg });
      return jsonResponse({ error: 'kis_order_unknown', idempotencyKey: idemKey, message: `KIS 주문 응답을 확인하지 못했습니다(자동 재전송 금지). 체결 내역을 확인한 뒤 수동으로 처리해 주세요: ${errMsg}` }, 502);
    }
    // 토큰 발급 실패(NOT_SENT)·확정 거절(REJECTED)은 주문이 접수되지 않았으므로 락·저널을 풀어 재시도를 허용한다.
    await abandonOrder({ message: errMsg, error: 'kis_order_failed' });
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
  // [v22.3] PIN 미설정 시 매매 모드 전환(민감 API)을 fail-closed 로 차단한다.
  const pinDenied = await requirePinEnabled(env, jsonResponse, request);
  if (pinDenied) return pinDenied;

  // 실전 모드로 변경 시 안전 확인 검증
  if (targetMode === 'live' && body?.confirm !== 'LIVE_MODE_CONFIRMED') {
    return jsonResponse({ error: 'confirm_required', message: '실전 모드 전환을 위해 confirm: "LIVE_MODE_CONFIRMED"가 필요합니다.' }, 400);
  }

  // [v22.10] 실전 전환 자격증명 게이트 — 실전 전용 슬롯(KIS_LIVE_*) 또는 레거시 폴백이 있어야만 전환한다.
  //          모의 전용 키(KIS_PAPER_*)만 있는 상태에서 실전 URL로 조용히 전환되는 것을 막는다.
  if (targetMode === 'live') {
    const liveCreds = resolveKisCredentials(env, 'live');
    if (!liveCreds.hasCredentials) {
      return jsonResponse({
        error: 'live_credentials_missing',
        message: '🔴 실전 전환에는 KIS_LIVE_APP_KEY·KIS_LIVE_APP_SECRET·KIS_LIVE_ACCOUNT_NO(또는 레거시 KIS_APP_KEY·KIS_APP_SECRET·KIS_ACCOUNT_NO)가 모두 필요합니다. 모의투자 전용 키만으로는 실전 서버로 전환하지 않습니다.',
        kis: getKisConfigStatus(env, targetMode),
        credentialWarning: liveCreds.warning,
      }, 409);
    }
  }

  // [v22.1] 모드 저장 실패를 성공으로 응답하지 않는다(실제 모드가 live로 남는 사고 방지).
  const modeSaved = await kvPut(env, 'kis_mode_override', targetMode);
  if (hasKv(env) && !modeSaved) {
    return jsonResponse({ ok: false, error: 'mode_store_failed', message: '매매 모드 변경을 저장하지 못해 기존 모드를 유지했습니다.' }, 503);
  }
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
  // [v22.3] KV 비원자성 방어 — DO 락(가능 시, 30초 TTL) + strict read + 쓰기 직전 revision 재검증.
  const nowIso = new Date().toISOString();
  const fx = await fetchUsdKrwRate();
  const guarded = await withStateMutation(env, 'paper_account_v1', null, async ({ value, exists }) => {
    if (!exists) {
      return { write: false, noAccount: true };
    }
    if (paperAccountCorrupt(value)) {
      return { write: false, status: 503, body: { error: 'paper_store_corrupt', message: '가상계좌 데이터 형식이 올바르지 않아 청산을 중단했습니다(기존 상태 보존).' } };
    }
    const rawPaper = value;
    const account = { ...defaultPaperAccount(), ...rawPaper, positions: Array.isArray(rawPaper.positions) ? rawPaper.positions : [] };

    const closedDayPositions = [];
    const preservedSwingPositions = [];
    const remaining = [];
    account.history = Array.isArray(account.history) ? account.history : [];

    for (const pos of account.positions) {
      if (!pos || typeof pos !== 'object') continue;
      const isDay = pos.strategyType === 'DAY_TRADING' || pos.zeroOvernight === true;
      const qty = Number(pos.quantity ?? pos.qty) || 0;
      if (isDay) {
        // [v22.1] 청산 전에 실시간 시세를 조회한다. 조회 실패 시 마지막 평가가·평단가로 대체하고 출처를 명시한다.
        const liveQuote = await fetchLatestQuote(pos.symbol);
        const hasLiveQuote = Number.isFinite(liveQuote) && liveQuote > 0;
        const lastPrice = Number(pos.currentPrice) > 0 ? Number(pos.currentPrice) : 0;
        const price = hasLiveQuote ? liveQuote : (lastPrice > 0 ? lastPrice : (Number(pos.avgPrice) || 0));
        const priceSource = hasLiveQuote ? 'live' : (lastPrice > 0 ? 'lastEvaluated' : 'avgPrice');
        const rate = pos.market === 'US' ? fx.rate : 1;
        const proceedsKrw = new Decimal(price).mul(qty).mul(rate).round().toNumber();
        const pnlKrw = new Decimal(proceedsKrw).minus(Number(pos.costKrw) || 0).round().toNumber();
        account.cashKrw = new Decimal(account.cashKrw || 0).plus(proceedsKrw).round().toNumber();
        account.realizedPnlKrw = new Decimal(account.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
        if (pnlKrw >= 0) account.wins = (account.wins || 0) + 1; else account.losses = (account.losses || 0) + 1;
        closedDayPositions.push({
          id: pos.id, code: pos.code, name: pos.name, qty, price, proceedsKrw, pnlKrw,
          priceStale: !hasLiveQuote, priceSource,
          reason: '15:15 Zero-Overnight 규율에 따른 단타 전량 강제 청산',
        });
        account.history.unshift({
          ts: nowIso, action: 'AUTO_ZERO_OVERNIGHT', name: pos.name, code: pos.code, price, quantity: qty,
          amountKrw: proceedsKrw, pnlKrw, priceSource, note: `15:15 당일 단타 전량 강제청산 (Zero-Overnight${hasLiveQuote ? '' : ' · 시세 대체 ' + priceSource})`,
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
    if (closedDayPositions.length === 0) {
      return { write: false, account, closedDayPositions, preservedSwingPositions };
    }
    return { write: true, value: account, account, closedDayPositions, preservedSwingPositions };
  }, { lockTtlMs: 30000, lockWaitMs: 1500 });
  const guardErr = paperGuardError(guarded, jsonResponse);
  if (guardErr) return guardErr;
  if (guarded.noAccount) {
    return jsonResponse({ ok: true, closedDayPositions: [], preservedSwingPositions: [], message: '가상계좌가 없어 청산할 포지션이 없습니다.', timestamp: nowIso });
  }
  if (!guarded.closedDayPositions) return jsonResponse(guarded.body, guarded.status || 503);
  const closedDayPositions = guarded.closedDayPositions;
  const preservedSwingPositions = guarded.preservedSwingPositions;
  const account = guarded.account;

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
    timestamp: nowIso,
    guard: guarded.guard,
  });
}
