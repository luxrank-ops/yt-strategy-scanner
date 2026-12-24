// ==========================================================================
// src/alerts-cron.js — 장중 5분 Cron 자동 감시 & 텔레그램 실시간 알림 엔진 (v15.0)
// GitHub 검증 오픈소스:
// 1. sindresorhus/p-retry (v9.0.0) : 텔레그램/시세 API 일시 장애 자동 재시도
// 2. MikeMcl/decimal.js (v10.6.0)  : 자동 익절/손절 손익 정밀 계산
// 3. AES-GCM-256 (src/security.js) : 텔레그램 Bot Token & Chat ID 암호화 저장
// ==========================================================================

import Decimal from 'decimal.js';
import pRetry from 'p-retry';
import { encryptSensitive, decryptSensitive } from './security.js';
import { fetchUsdKrwRate } from './trade-engine.js';

const TG_CONFIG_KEY = 'telegram_config_v1';
const ALERT_HISTORY_KEY = 'alert_history_v1';
const CRON_LAST_RUN_KEY = 'cron_last_run_v1';
const ALERT_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 동일 규칙 4시간 중복 알림 방지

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

async function appendAlertHistory(env, item) {
  const prev = await kvGet(env, ALERT_HISTORY_KEY, []);
  const arr = Array.isArray(prev) ? prev : [];
  arr.unshift({
    id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    ts: new Date().toISOString(),
    ...item,
  });
  await kvPut(env, ALERT_HISTORY_KEY, arr.slice(0, 30));
}

async function resolveTelegramCreds(env) {
  if (env?.TELEGRAM_BOT_TOKEN && env?.TELEGRAM_CHAT_ID) {
    return {
      source: 'env_secret',
      enabled: true,
      botToken: String(env.TELEGRAM_BOT_TOKEN).trim(),
      chatId: String(env.TELEGRAM_CHAT_ID).trim(),
    };
  }
  const stored = await kvGet(env, TG_CONFIG_KEY, null);
  if (!stored || !stored.encBotToken || !stored.encChatId) {
    return { source: 'none', enabled: false, botToken: '', chatId: '' };
  }
  const [botToken, chatId] = await Promise.all([
    decryptSensitive(env, stored.encBotToken),
    decryptSensitive(env, stored.encChatId),
  ]);
  return {
    source: 'kv_encrypted',
    enabled: stored.enabled !== false && Boolean(botToken && chatId),
    botToken: botToken.trim(),
    chatId: chatId.trim(),
  };
}

/** 공식 Telegram Bot API 발송 (p-retry 적용) */
export async function sendTelegramAlert(env, text, tag = 'SIGNAL') {
  const creds = await resolveTelegramCreds(env);
  if (!creds.enabled || !creds.botToken || !creds.chatId) {
    await appendAlertHistory(env, { tag, delivered: false, message: String(text).slice(0, 180), note: '텔레그램 미연동 (로그만 기록)' });
    return { sent: false, reason: 'telegram_not_configured' };
  }
  try {
    const res = await pRetry(async () => {
      const r = await fetch(`https://api.telegram.org/bot${encodeURIComponent(creds.botToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: creds.chatId,
          text: String(text).slice(0, 3800),
          disable_web_page_preview: true,
        }),
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.description || `Telegram HTTP ${r.status}`);
      return d;
    }, { retries: 2, minTimeout: 400 });
    await appendAlertHistory(env, { tag, delivered: true, message: String(text).slice(0, 180) });
    return { sent: true, messageId: res?.result?.message_id || null };
  } catch (e) {
    const errMsg = String(e?.message || e).slice(0, 140);
    await appendAlertHistory(env, { tag, delivered: false, message: String(text).slice(0, 180), note: errMsg });
    return { sent: false, reason: errMsg };
  }
}

async function fetchQuoteSafe(symbol) {
  const sym = String(symbol || '').trim();
  if (!sym) return null;
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`, { headers: BROWSER_HEADERS });
    if (!res.ok) return null;
    const d = await res.json();
    const p = Number(d?.chart?.result?.[0]?.meta?.regularMarketPrice);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

/** 한국장(09:00~15:35 KST) 또는 미국장(22:25~05:10 KST) 정규장 여부 판별 */
function getActiveMarketSession(nowDate = new Date()) {
  const kst = new Date(nowDate.getTime() + 9 * 3600 * 1000);
  const day = kst.getUTCDay(); // 0=Sun, 6=Sat
  const mins = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  const isKrOpen = day >= 1 && day <= 5 && mins >= 540 && mins <= 935;
  const isUsOpen = (day >= 1 && day <= 5 && mins >= 1345) || (day >= 2 && day <= 6 && mins <= 310);
  return { isKrOpen, isUsOpen, kstIso: kst.toISOString().replace('Z', '+09:00') };
}

/** 장중 5분 Cron 자동 감시 코어 (수동 즉시 실행 공용) */
export async function runScheduledMonitor(env, options = {}) {
  const force = Boolean(options.force);
  const session = getActiveMarketSession();
  if (!force && !session.isKrOpen && !session.isUsOpen) {
    const skipped = {
      ts: new Date().toISOString(),
      kst: session.kstIso,
      skipped: true,
      reason: '정규장 외 시간대 (한국장 09:00~15:35 / 미국장 22:25~05:10 KST 자동 감시)',
      checkedPaper: 0,
      checkedRules: 0,
      triggered: [],
    };
    await kvPut(env, CRON_LAST_RUN_KEY, skipped);
    return skipped;
  }

  const [paper, rules, killSwitch, fx] = await Promise.all([
    kvGet(env, 'paper_account_v1', { initialSeedKrw: 10000000, cashKrw: 10000000, positions: [], history: [], realizedPnlKrw: 0, wins: 0, losses: 0 }),
    kvGet(env, 'auto_trade_rules_v1', []),
    kvGet(env, 'trade_kill_switch', { active: false }),
    fetchUsdKrwRate(),
  ]);

  const triggered = [];
  let checkedPaper = 0;
  let checkedRules = 0;

  // 1. B안 가상 포지션 자동 익절/손절 감시
  const positions = Array.isArray(paper.positions) ? paper.positions : [];
  if (positions.length > 0) {
    const nextPositions = [];
    let paperChanged = false;
    for (const pos of positions) {
      if (!force) {
        if (pos.market === 'KR' && !session.isKrOpen) { nextPositions.push(pos); continue; }
        if (pos.market === 'US' && !session.isUsOpen) { nextPositions.push(pos); continue; }
      }
      checkedPaper++;
      const livePrice = await fetchQuoteSafe(pos.symbol);
      if (!livePrice) { nextPositions.push(pos); continue; }

      const rate = pos.market === 'US' ? fx.rate : 1;
      const evalKrw = new Decimal(livePrice).mul(pos.quantity).mul(rate).round().toNumber();
      const pnlKrw = new Decimal(evalKrw).minus(pos.costKrw).round().toNumber();
      const pnlPct = pos.costKrw > 0 ? new Decimal(pnlKrw).div(pos.costKrw).mul(100).toDecimalPlaces(2).toNumber() : 0;

      if (pos.targetPrice > 0 && livePrice >= pos.targetPrice) {
        paperChanged = true;
        paper.cashKrw = new Decimal(paper.cashKrw).plus(evalKrw).round().toNumber();
        paper.realizedPnlKrw = new Decimal(paper.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
        paper.wins = (paper.wins || 0) + 1;
        const msg = `🎯 [가상 자동 익절 체결]\n종목: ${pos.name} (${pos.code})\n체결가: ${livePrice.toLocaleString('ko-KR')}\n손익: +${pnlKrw.toLocaleString('ko-KR')}원 (+${pnlPct}%)`;
        paper.history = Array.isArray(paper.history) ? paper.history : [];
        paper.history.unshift({ ts: new Date().toISOString(), action: 'CRON_AUTO_TP', name: pos.name, code: pos.code, price: livePrice, quantity: pos.quantity, amountKrw: evalKrw, pnlKrw, note: 'Cron 자동 익절' });
        triggered.push(msg);
        await sendTelegramAlert(env, msg, 'AUTO_TP');
      } else if (pos.stopLoss > 0 && livePrice <= pos.stopLoss) {
        paperChanged = true;
        paper.cashKrw = new Decimal(paper.cashKrw).plus(evalKrw).round().toNumber();
        paper.realizedPnlKrw = new Decimal(paper.realizedPnlKrw || 0).plus(pnlKrw).round().toNumber();
        paper.losses = (paper.losses || 0) + 1;
        const msg = `🛡️ [가상 자동 손절 체결]\n종목: ${pos.name} (${pos.code})\n체결가: ${livePrice.toLocaleString('ko-KR')}\n손익: ${pnlKrw.toLocaleString('ko-KR')}원 (${pnlPct}%)`;
        paper.history = Array.isArray(paper.history) ? paper.history : [];
        paper.history.unshift({ ts: new Date().toISOString(), action: 'CRON_AUTO_SL', name: pos.name, code: pos.code, price: livePrice, quantity: pos.quantity, amountKrw: evalKrw, pnlKrw, note: 'Cron 자동 손절' });
        triggered.push(msg);
        await sendTelegramAlert(env, msg, 'AUTO_SL');
      } else {
        nextPositions.push({ ...pos, currentPrice: livePrice, evalKrw, pnlKrw, pnlPct });
      }
    }
    if (paperChanged) {
      paper.positions = nextPositions;
      paper.history = (paper.history || []).slice(0, 60);
      paper.updatedAt = new Date().toISOString();
      await kvPut(env, 'paper_account_v1', paper);
    }
  }

  // 2. C안 활성 예약 규칙 진입가·목표가·손절가 도달 감시 (킬스위치 OFF 시에만)
  const activeRules = (Array.isArray(rules) ? rules : []).filter((r) => r && r.enabled);
  if (!killSwitch?.active && activeRules.length > 0) {
    let rulesDirty = false;
    const nowMs = Date.now();
    for (const rl of activeRules) {
      if (!force) {
        if (rl.market === 'KR' && !session.isKrOpen) continue;
        if (rl.market === 'US' && !session.isUsOpen) continue;
      }
      checkedRules++;
      const sym = rl.market === 'KR' && /^\d{6}$/.test(String(rl.code || '')) ? `${rl.code}.KS` : (rl.symbol || rl.code);
      const livePrice = await fetchQuoteSafe(sym);
      if (!livePrice) continue;
      const lastNotified = Number(rl.lastAlertAt || 0);
      if (!force && (nowMs - lastNotified) < ALERT_COOLDOWN_MS) continue;

      if (rl.entryPrice > 0 && livePrice <= rl.entryPrice * 1.005) {
        const msg = `⚡ [C안 매수권 도달 알림]\n종목: ${rl.name} (${rl.code})\n현재가: ${livePrice.toLocaleString('ko-KR')} (예약 진입가 ${Number(rl.entryPrice).toLocaleString('ko-KR')})\n예정 수량: ${rl.quantity}주 · 전략: ${rl.strategyName}`;
        triggered.push(msg);
        await sendTelegramAlert(env, msg, 'ENTRY_SIGNAL');
        rl.lastAlertAt = nowMs;
        rulesDirty = true;
      } else if (rl.targetPrice > 0 && livePrice >= rl.targetPrice) {
        const msg = `🎯 [C안 목표가 도달 알림]\n종목: ${rl.name} (${rl.code})\n현재가: ${livePrice.toLocaleString('ko-KR')} ≥ 목표가 ${Number(rl.targetPrice).toLocaleString('ko-KR')}`;
        triggered.push(msg);
        await sendTelegramAlert(env, msg, 'TARGET_HIT');
        rl.lastAlertAt = nowMs;
        rulesDirty = true;
      } else if (rl.stopLoss > 0 && livePrice <= rl.stopLoss) {
        const msg = `🚨 [C안 손절가 이탈 경고]\n종목: ${rl.name} (${rl.code})\n현재가: ${livePrice.toLocaleString('ko-KR')} ≤ 손절가 ${Number(rl.stopLoss).toLocaleString('ko-KR')}`;
        triggered.push(msg);
        await sendTelegramAlert(env, msg, 'STOP_WARNING');
        rl.lastAlertAt = nowMs;
        rulesDirty = true;
      }
    }
    if (rulesDirty) {
      await kvPut(env, 'auto_trade_rules_v1', rules);
    }
  }

  const summary = {
    ts: new Date().toISOString(),
    kst: session.kstIso,
    skipped: false,
    forced: force,
    killSwitchActive: Boolean(killSwitch?.active),
    checkedPaper,
    checkedRules,
    triggeredCount: triggered.length,
    triggered: triggered.slice(0, 10),
  };
  await kvPut(env, CRON_LAST_RUN_KEY, summary);
  return summary;
}

/** GET /api/alerts/config */
export async function handleGetAlertsConfig(env, jsonResponse) {
  const [creds, history, lastCron] = await Promise.all([
    resolveTelegramCreds(env),
    kvGet(env, ALERT_HISTORY_KEY, []),
    kvGet(env, CRON_LAST_RUN_KEY, null),
  ]);
  const maskedChat = creds.chatId ? `${creds.chatId.slice(0, 3)}***${creds.chatId.slice(-2)}` : '';
  return jsonResponse({
    ok: true,
    configured: Boolean(creds.botToken && creds.chatId),
    enabled: creds.enabled,
    source: creds.source,
    maskedChatId: maskedChat,
    cronSchedule: '평일 5분 주기 자동 감시 (한국장 09:00~15:35 / 미국장 22:25~05:10 KST)',
    lastCronRun: lastCron,
    history: (Array.isArray(history) ? history : []).slice(0, 15),
  });
}

/** POST /api/alerts/config — 텔레그램 봇 토큰 & Chat ID AES-GCM 암호화 저장 */
export async function handleSaveAlertsConfig(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const botToken = String(body?.botToken || '').trim();
  const chatId = String(body?.chatId || '').trim();
  const enabled = body?.enabled !== false;

  const prev = await kvGet(env, TG_CONFIG_KEY, {});
  const next = {
    enabled,
    encBotToken: botToken ? await encryptSensitive(env, botToken) : (prev.encBotToken || ''),
    encChatId: chatId ? await encryptSensitive(env, chatId) : (prev.encChatId || ''),
    updatedAt: new Date().toISOString(),
  };
  if (!next.encBotToken || !next.encChatId) {
    return jsonResponse({ error: 'missing_credentials', message: '텔레그램 Bot Token과 Chat ID를 모두 입력해 주세요.' }, 400);
  }
  await kvPut(env, TG_CONFIG_KEY, next);
  return jsonResponse({
    ok: true,
    configured: true,
    enabled: next.enabled,
    message: '🔔 텔레그램 알림 설정을 AES-GCM으로 암호화하여 안전하게 저장했습니다!',
  });
}

/** POST /api/alerts/test */
export async function handleTestAlert(env, jsonResponse) {
  const nowKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  const res = await sendTelegramAlert(
    env,
    `✅ [유튜브 매매법 스캐너 실시간 알림 테스트]\n시각(KST): ${nowKst}\n장중 5분 자동 감시 Cron 및 텔레그램 연동이 정상 작동 중입니다!`,
    'TEST'
  );
  if (!res.sent) {
    return jsonResponse({ ok: false, error: res.reason, message: `알림 발송 실패: ${res.reason} (Bot Token과 Chat ID를 확인해 주세요)` }, 400);
  }
  return jsonResponse({ ok: true, messageId: res.messageId, message: '📨 휴대폰 텔레그램으로 테스트 알림을 성공적으로 보냈습니다!' });
}

/** POST /api/alerts/run-now — 수동 즉시 감시 실행 */
export async function handleRunMonitorNow(env, jsonResponse) {
  const summary = await runScheduledMonitor(env, { force: true });
  return jsonResponse({
    ok: true,
    summary,
    message: `🛰️ 즉시 감시 완료: 가상 포지션 ${summary.checkedPaper}건 · C안 규칙 ${summary.checkedRules}건 점검 (발동 ${summary.triggeredCount}건)`,
  });
}
