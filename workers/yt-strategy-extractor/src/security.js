// ==========================================================================
// src/security.js — 개인 PIN 잠금 · panva/jose JWT · PBKDF2/AES-GCM 암호화 엔진 (v14.0)
// GitHub 검증 오픈소스: panva/jose (v6.x, MIT) + Web Crypto API 네이티브
//
// 보안 원칙:
// 1. 평문 PIN 절대 저장 금지 (PBKDF2-SHA256 100,000회 + 16바이트 랜덤 Salt)
// 2. 민감 설정(텔레그램 봇 토큰 등)은 저장 전 반드시 AES-GCM-256 암호화
// 3. 세션 인증은 HS256 서명 JWT (7일 유효)로 검증
// 4. 브루트포스 방어: 5회 연속 실패 시 15분간 자동 잠금(429)
// ==========================================================================

import { SignJWT, jwtVerify } from 'jose';

const AUTH_CONFIG_KEY = 'auth_config_v1';
const AUTH_SECRET_KEY = 'auth_jwt_secret_v1';
const AUTH_LOCKOUT_KEY = 'auth_lockout_v1';
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000; // 15분

function hasKv(env) {
  return Boolean(env && env.LEARNING_KV && typeof env.LEARNING_KV.get === 'function' && typeof env.LEARNING_KV.put === 'function');
}

async function kvGet(env, key, fallback = null) {
  if (!hasKv(env)) return fallback;
  try {
    const raw = await env.LEARNING_KV.get(key);
    return raw ? JSON.parse(raw) : fallback;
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

/** [v22.1] 보안 설정 조회용 strict KV — 키 부재(null)와 조회·파싱 오류를 구분한다(fail-closed 판단용). */
async function kvGetStrict(env, key, fallback = null) {
  if (!hasKv(env)) return { ok: true, value: fallback, hasStore: false };
  try {
    const raw = await env.LEARNING_KV.get(key);
    if (!raw) return { ok: true, value: fallback, hasStore: true };
    return { ok: true, value: JSON.parse(raw), hasStore: true };
  } catch (e) {
    return { ok: false, value: fallback, hasStore: true, error: String(e?.message || e).slice(0, 120) };
  }
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 상수 시간 바이트 비교 (타이밍 공격 차단) */
function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** 서버 마스터 시크릿 키 확보 (환경 Secret 최우선, 미설정 시 KV에 256-bit 랜덤 생성) */
async function getMasterSecretString(env) {
  if (env && env.APP_AUTH_SECRET && String(env.APP_AUTH_SECRET).length >= 16) {
    return String(env.APP_AUTH_SECRET);
  }
  // [v22.1] 조회 오류를 '최초 실행'으로 오인해 새 시크릿으로 교체(기존 JWT·암호문 전부 무효화)하지 않는다.
  const res = await kvGetStrict(env, AUTH_SECRET_KEY, null);
  if (!res.ok) throw new Error('auth_secret_unavailable');
  const stored = res.value;
  if (stored && stored.secret) return stored.secret;
  if (!hasKv(env)) throw new Error('auth_secret_unavailable');
  const rand = new Uint8Array(32);
  crypto.getRandomValues(rand);
  const secret = bytesToBase64(rand);
  const saved = await kvPut(env, AUTH_SECRET_KEY, { secret, createdAt: new Date().toISOString() });
  if (!saved) throw new Error('auth_secret_store_failed');
  return secret;
}

/** PBKDF2-SHA256 (100,000회) PIN 해싱 */
async function hashPin(pin, saltBytes) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
    baseKey,
    256
  );
  return new Uint8Array(bits);
}

/** AES-GCM-256 키 파생 (텔레그램 토큰 등 민감 데이터 암호화용) */
async function getAesKey(env) {
  const secret = await getMasterSecretString(env);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** 민감 문자열 AES-GCM 암호화 */
export async function encryptSensitive(env, plainText) {
  const key = await getAesKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(String(plainText || ''))
  );
  return `enc:v1:${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuf))}`;
}

/** 민감 문자열 AES-GCM 복호화 */
export async function decryptSensitive(env, encoded) {
  const s = String(encoded || '');
  if (!s.startsWith('enc:v1:')) return s;
  const parts = s.split(':');
  if (parts.length !== 4) return '';
  try {
    const key = await getAesKey(env);
    const iv = base64ToBytes(parts[2]);
    const cipher = base64ToBytes(parts[3]);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new TextDecoder().decode(plainBuf);
  } catch {
    return '';
  }
}

/** panva/jose HS256 JWT 발급 (7일 유효) */
async function issueJwt(env, pinVersion) {
  const secretStr = await getMasterSecretString(env);
  const keyBytes = new TextEncoder().encode(secretStr);
  return new SignJWT({ sub: 'owner', role: 'owner', pv: pinVersion || 1 })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(keyBytes);
}

/** 요청의 Bearer JWT 검증 */
export async function verifyRequestToken(request, env, expectedPinVersion) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return { valid: false, reason: 'missing_token' };
  const token = auth.slice(7).trim();
  if (!token) return { valid: false, reason: 'empty_token' };
  try {
    const secretStr = await getMasterSecretString(env);
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secretStr), { algorithms: ['HS256'] });
    if (expectedPinVersion && Number(payload.pv) !== Number(expectedPinVersion)) {
      return { valid: false, reason: 'pin_changed' };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: 'invalid_or_expired' };
  }
}

/**
 * [v22.3] PIN 보안 잠금이 실제로 활성(enabled === true) 상태인지 검사한다.
 * 실전 전환 전 안전장치: 실주문·민감 거래 API 는 PIN 미설정 시 fail-closed 로 차단한다.
 *  - KV 조회 실패 → 503 auth_config_unavailable
 *  - 형식 손상 → 503 auth_config_invalid
 *  - PIN 미설정(enabled !== true) → 428 pin_setup_required (명확한 안내 + setup 경로)
 *  - request 가 주어졌고 PIN 이 활성 상태면, 같은 설정의 PIN 버전으로 JWT 도 반드시 검증한다.
 *    (라우터의 requireAuthIfEnabled 와 이 핸들러 가드가 서로 다른 KV 조회를 보고 판단하는
 *     이중 조회 경쟁에서 JWT 없이 통과하는 틈을 막는다.)
 */
export async function checkPinEnabled(env, request = null) {
  const cfgRes = await kvGetStrict(env, AUTH_CONFIG_KEY, null);
  if (!cfgRes.ok) {
    return {
      ok: false,
      status: 503,
      body: { ok: false, error: 'auth_config_unavailable', message: '🔐 보안 설정을 확인할 수 없어 요청을 차단했습니다. 잠시 후 다시 시도해 주세요.' },
    };
  }
  const cfg = cfgRes.value;
  if (cfg === null) {
    return {
      ok: false,
      status: 428,
      body: {
        ok: false,
        error: 'pin_setup_required',
        message: '🔐 실주문·민감 거래 기능은 개인 PIN 보안 잠금을 설정한 뒤에만 사용할 수 있습니다. 먼저 PIN을 등록해 주세요.',
        setupEndpoint: '/api/auth/setup',
        setupMethod: 'POST',
      },
    };
  }
  if (typeof cfg !== 'object' || Array.isArray(cfg) || (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean')) {
    return {
      ok: false,
      status: 503,
      body: { ok: false, error: 'auth_config_invalid', message: '🔐 보안 설정 형식이 손상되어 요청을 차단했습니다. 보안 설정을 다시 저장해 주세요.' },
    };
  }
  if (cfg.enabled !== true) {
    return {
      ok: false,
      status: 428,
      body: {
        ok: false,
        error: 'pin_setup_required',
        message: '🔐 실주문·민감 거래 기능은 개인 PIN 보안 잠금을 설정한 뒤에만 사용할 수 있습니다. 먼저 PIN을 등록해 주세요.',
        setupEndpoint: '/api/auth/setup',
        setupMethod: 'POST',
      },
    };
  }
  if (request) {
    const check = await verifyRequestToken(request, env, cfg.version || 1);
    if (!check.valid) {
      return {
        ok: false,
        status: 401,
        body: {
          ok: false,
          error: 'auth_required',
          reason: check.reason,
          message: '🔐 개인 보안 잠금이 활성화되어 있습니다. PIN을 입력해 잠금을 해제해 주세요.',
        },
      };
    }
  }
  return { ok: true };
}

/** 라우터/핸들러용 래퍼 — 통과면 null, 차단이면 jsonResponse 를 반환한다. */
export async function requirePinEnabled(env, jsonResponse, request = null) {
  const res = await checkPinEnabled(env, request);
  return res.ok ? null : jsonResponse(res.body, res.status);
}

/** 보호 API 인증 가드 — 잠금이 켜져 있을 때만 JWT 강제 검증 */
export async function requireAuthIfEnabled(request, env, jsonResponse) {
  const cfgRes = await kvGetStrict(env, AUTH_CONFIG_KEY, { enabled: false });
  // [v22.1] 인증 설정을 읽지 못하면 '잠금 미설정'으로 간주하던 fail-open을 차단한다.
  if (!cfgRes.ok) {
    return jsonResponse({ error: 'auth_config_unavailable', message: '🔐 보안 설정을 확인할 수 없어 요청을 차단했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
  }
  const cfg = cfgRes.value;
  // [v22.2] 형식이 손상된 인증 설정(null·비객체·enabled 비불리언)은 '잠금 해제'로 간주하지 않는다.
  if (cfg === null) {
    return jsonResponse({ error: 'auth_config_invalid', message: '🔐 보안 설정 형식이 손상되어 요청을 차단했습니다. 보안 설정을 다시 저장해 주세요.' }, 503);
  }
  if (typeof cfg !== 'object' || (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean')) {
    return jsonResponse({ error: 'auth_config_invalid', message: '🔐 보안 설정 형식이 손상되어 요청을 차단했습니다. 보안 설정을 다시 저장해 주세요.' }, 503);
  }
  if (!cfg.enabled) return null; // 미설정 시 기존 사용성 100% 유지
  const check = await verifyRequestToken(request, env, cfg.version || 1);
  if (check.valid) return null;
  return jsonResponse({
    error: 'auth_required',
    reason: check.reason,
    message: '🔐 개인 보안 잠금이 활성화되어 있습니다. PIN을 입력해 잠금을 해제해 주세요.',
  }, 401);
}

/** GET /api/auth/status */
export async function handleAuthStatus(request, env, jsonResponse) {
  const [cfgRes, lockRes] = await Promise.all([
    kvGetStrict(env, AUTH_CONFIG_KEY, { enabled: false, version: 1 }),
    kvGetStrict(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 }),
  ]);
  if (!cfgRes.ok) return jsonResponse({ error: 'auth_config_unavailable', message: '보안 설정 상태를 확인하지 못했습니다.' }, 503);
  const cfg = cfgRes.value;
  const lock = lockRes.ok ? lockRes.value : { fails: 0, lockedUntil: 0 };
  const enabled = Boolean(cfg && cfg.enabled);
  let unlocked = !enabled;
  if (enabled) {
    const check = await verifyRequestToken(request, env, cfg.version || 1);
    unlocked = check.valid;
  }
  const now = Date.now();
  const lockedUntil = (lock && lock.lockedUntil > now) ? lock.lockedUntil : null;
  return jsonResponse({
    ok: true,
    enabled,
    unlocked,
    lockedUntil,
    authEngine: 'panva/jose@6.x + WebCrypto PBKDF2-SHA256 / AES-GCM-256',
    updatedAt: cfg?.updatedAt || null,
  });
}

/** [v22.1] PIN 검증 + 실패 횟수/ 잠금 공통 처리 (login·setup·disable 모두 같은 브루트포스 방어 적용) */
async function verifyPinWithLockout(env, cfg, lock, pin) {
  const now = Date.now();
  if (lock && lock.lockedUntil > now) {
    const mins = Math.max(1, Math.ceil((lock.lockedUntil - now) / 60000));
    return {
      ok: false, status: 429, error: 'too_many_attempts', lockedUntil: lock.lockedUntil,
      message: `🚨 PIN 5회 연속 오입력으로 약 ${mins}분간 잠겼습니다. 잠시 후 다시 시도해 주세요.`,
    };
  }
  let matched = false;
  try {
    const calc = await hashPin(pin, base64ToBytes(cfg.salt));
    matched = timingSafeEqual(calc, base64ToBytes(cfg.hash));
  } catch { matched = false; }
  if (matched) return { ok: true };

  const fails = (Number(lock?.fails) || 0) + 1;
  const lockedUntil = fails >= MAX_FAILED_ATTEMPTS ? (now + LOCKOUT_MS) : 0;
  await kvPut(env, AUTH_LOCKOUT_KEY, { fails: lockedUntil ? 0 : fails, lockedUntil });
  return {
    ok: false,
    status: lockedUntil ? 429 : 401,
    error: lockedUntil ? 'too_many_attempts' : 'wrong_pin',
    lockedUntil: lockedUntil || null,
    remainingAttempts: Math.max(0, MAX_FAILED_ATTEMPTS - fails),
    message: lockedUntil
      ? '🚨 PIN 5회 오입력으로 15분간 보안 잠금되었습니다.'
      : `PIN이 올바르지 않습니다. (남은 시도: ${MAX_FAILED_ATTEMPTS - fails}회)`,
  };
}

/** POST /api/auth/setup — PIN 최초 등록 또는 변경 */
export async function handleAuthSetup(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const newPin = String(body?.pin || '').trim();
  const currentPin = String(body?.currentPin || '').trim();

  if (newPin.length < 4 || newPin.length > 20) {
    return jsonResponse({ error: 'invalid_pin', message: '보안 PIN(비밀번호)은 4자~20자 사이로 입력해 주세요.' }, 400);
  }

  const cfgRes = await kvGetStrict(env, AUTH_CONFIG_KEY, { enabled: false, version: 0 });
  if (!cfgRes.ok) return jsonResponse({ error: 'auth_config_unavailable', message: '🔐 보안 설정을 읽지 못해 PIN 변경을 거부했습니다.' }, 503);
  const cfg = cfgRes.value;
  if (cfg && cfg.enabled) {
    // 이미 잠금이 켜져 있다면 현재 PIN 또는 유효 토큰 검증 필수
    const checkTok = await verifyRequestToken(request, env, cfg.version || 1);
    if (!checkTok.valid) {
      if (!currentPin) return jsonResponse({ error: 'invalid_current_pin', message: '현재 PIN이 일치하지 않습니다.' }, 401);
      const lockRes = await kvGetStrict(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 });
      const lock = lockRes.ok ? lockRes.value : { fails: 0, lockedUntil: 0 };
      const pinCheck = await verifyPinWithLockout(env, cfg, lock, currentPin);
      if (!pinCheck.ok) {
        return jsonResponse({ error: pinCheck.error, remainingAttempts: pinCheck.remainingAttempts, lockedUntil: pinCheck.lockedUntil || null, message: pinCheck.message }, pinCheck.status);
      }
    }
  }

  // [v22.2] 설정을 저장하기 전에 서명 시크릿을 확보해, 시크릿 준비 실패 시 새 PIN만 반영되는 상태를 막는다.
  try { await getMasterSecretString(env); }
  catch (e) {
    return jsonResponse({ ok: false, error: 'auth_secret_unavailable', message: '보안 서명 키를 준비하지 못해 PIN 변경을 취소했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
  }

  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await hashPin(newPin, salt);
  const nextVersion = (Number(cfg?.version) || 0) + 1;

  // [v22.1] 설정 저장 실패를 성공으로 응답하지 않는다(저장 확인 전 토큰 발급 금지).
  const savedCfg = await kvPut(env, AUTH_CONFIG_KEY, {
    enabled: true,
    version: nextVersion,
    salt: bytesToBase64(salt),
    hash: bytesToBase64(hash),
    updatedAt: new Date().toISOString(),
  });
  if (!savedCfg) {
    return jsonResponse({ ok: false, error: 'auth_store_failed', message: '보안 설정을 저장하지 못해 PIN 변경을 취소했습니다.' }, 503);
  }
  await kvPut(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 });

  let token = '';
  try { token = await issueJwt(env, nextVersion); }
  catch (e) { return jsonResponse({ ok: false, error: 'auth_secret_unavailable', message: '보안 서명 키를 준비하지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503); }
  return jsonResponse({
    ok: true,
    enabled: true,
    token,
    message: '🔐 개인 보안 잠금(PIN + jose JWT)이 안전하게 활성화되었습니다!',
  });
}

/** POST /api/auth/login — PIN 검증 및 JWT 발급 (5회 실패 시 15분 잠금) */
export async function handleAuthLogin(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const pin = String(body?.pin || '').trim();

  const [cfgRes, lockRes] = await Promise.all([
    kvGetStrict(env, AUTH_CONFIG_KEY, { enabled: false }),
    kvGetStrict(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 }),
  ]);
  // [v22.1] 설정 조회 실패 시 '잠금 없음'으로 통과시키지 않는다.
  if (!cfgRes.ok) return jsonResponse({ error: 'auth_config_unavailable', message: '🔐 보안 설정을 확인할 수 없어 잠시 후 다시 시도해 주세요.' }, 503);
  const cfg = cfgRes.value;
  const lock = lockRes.ok ? lockRes.value : { fails: 0, lockedUntil: 0 };

  if (!cfg || !cfg.enabled) {
    return jsonResponse({ ok: true, enabled: false, message: '보안 잠금이 설정되어 있지 않습니다.' });
  }

  const pinCheck = await verifyPinWithLockout(env, cfg, lock, pin);
  if (!pinCheck.ok) {
    return jsonResponse({
      error: pinCheck.error,
      remainingAttempts: pinCheck.remainingAttempts,
      lockedUntil: pinCheck.lockedUntil || null,
      message: pinCheck.message,
    }, pinCheck.status);
  }

  await kvPut(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 });
  let token = '';
  try { token = await issueJwt(env, cfg.version || 1); }
  catch (e) { return jsonResponse({ ok: false, error: 'auth_secret_unavailable', message: '보안 서명 키를 준비하지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503); }
  return jsonResponse({
    ok: true,
    enabled: true,
    token,
    message: '🔓 보안 잠금이 해제되었습니다.',
  });
}

/** POST /api/auth/disable — 보안 잠금 해제 (현재 PIN 검증 필수) */
export async function handleAuthDisable(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const currentPin = String(body?.currentPin || '').trim();
  const [cfgRes, lockRes] = await Promise.all([
    kvGetStrict(env, AUTH_CONFIG_KEY, { enabled: false }),
    kvGetStrict(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 }),
  ]);
  if (!cfgRes.ok) return jsonResponse({ error: 'auth_config_unavailable', message: '🔐 보안 설정을 확인할 수 없어 잠시 후 다시 시도해 주세요.' }, 503);
  const cfg = cfgRes.value;
  const lock = lockRes.ok ? lockRes.value : { fails: 0, lockedUntil: 0 };
  if (!cfg || !cfg.enabled) {
    return jsonResponse({ ok: true, enabled: false, message: '이미 보안 잠금이 해제되어 있습니다.' });
  }
  // [v22.1] disable도 login과 같은 실패 횟수·잠금 정책을 적용한다(PIN 무차별 대입 차단).
  const pinCheck = await verifyPinWithLockout(env, cfg, lock, currentPin);
  if (!pinCheck.ok) {
    return jsonResponse({ error: pinCheck.error, remainingAttempts: pinCheck.remainingAttempts, lockedUntil: pinCheck.lockedUntil || null, message: pinCheck.message }, pinCheck.status);
  }
  const savedCfg = await kvPut(env, AUTH_CONFIG_KEY, { enabled: false, version: (Number(cfg.version) || 1) + 1, updatedAt: new Date().toISOString() });
  if (!savedCfg) {
    return jsonResponse({ ok: false, error: 'auth_store_failed', message: '잠금 해제 상태를 저장하지 못했습니다. 기존 잠금이 유지됩니다.' }, 503);
  }
  await kvPut(env, AUTH_LOCKOUT_KEY, { fails: 0, lockedUntil: 0 });
  return jsonResponse({ ok: true, enabled: false, message: '🔓 개인 보안 잠금이 해제되었습니다.' });
}
