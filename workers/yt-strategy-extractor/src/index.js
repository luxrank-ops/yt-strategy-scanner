// yt-strategy-extractor — YouTube/PDF/Image/문서 매매법 추출 + A·B·C 통합 매매 실행 Worker (v11.0.0)
// Cloudflare Worker (ES Module).
// Secrets: GEMINI_API_KEY (필수), YOUTUBE_API_KEY (선택)
//   KIS 모의투자: KIS_PAPER_APP_KEY / KIS_PAPER_APP_SECRET / KIS_PAPER_ACCOUNT_NO (선택)
//   KIS 실전:     KIS_LIVE_APP_KEY / KIS_LIVE_APP_SECRET / KIS_LIVE_ACCOUNT_NO (선택 — 실전 전환 시 필수)
//   레거시 호환:  KIS_APP_KEY / KIS_APP_SECRET / KIS_ACCOUNT_NO (모드별 전용 슬롯이 없을 때만 사용)
// KV Binding: LEARNING_KV

import { fetchGeminiSafe, GEMINI_MODELS } from './gemini-proxy.js';
import { withStateMutation } from './kv-concurrency.js';
import { fetchArenaSafe, arenaModel, hasArenaKey } from './arena-provider.js';
import '../../../js/strategy-inputs.js';
import '../../../js/strategy-duplicates.js';
import '../../../js/strategy-documents.js';
import { handleSystemDeepAudit } from './deep-audit.js';
import { detectStrategyObservation } from './strategy-policy.js';
import {
  parseOptionalNumber,
  resolveParam,
  valueQuotedInSource,
  assessRiskReward,
  detectCollapsedParams,
  buildEffectiveFilters,
  classifyExecutability,
  computePass2Budget,
  findDuplicateCandidates,
  groupDuplicateStrategies,
  canonicalScore,
  buildMergePreview,
} from './strategy-guard.js';
import {
  autoUpgradeAndValidate,
  evaluateOosGate,
  applyOosQuarantine,
  summarizeOosGate,
  INTAKE_COST_MODEL,
} from './intake-gate.js';
import {
  runMakerPipeline,
  parseMakerArenaResponse,
  buildMakerArenaPrompt,
  sanitizeArenaModel,
  MAKER_ARENA_DEFAULT_MODEL,
} from './strategy-maker.js';
import {
  MAKER_SKILL_KV_KEY,
  createDefaultSkillState,
  normalizeSkillState,
  evolveSkillState,
  summarizeSkillState,
  diffSkillWeights,
} from './maker-evolve.js';
import {
  generateAndStoreFvgDailyReport,
  handleGetFvgReportLatest,
  handleGetFvgReportByDate,
  handleRunFvgReportNow,
  handleSaveFvgReportConfig,
} from './fvg-report-cron.js';
import {
  handleGetHfConfig,
  handleSaveHfConfig,
  handleHfSentiment,
  handleHfForecast,
} from './huggingface.js';
import {
  handleGetAlertsConfig,
  handleSaveAlertsConfig,
  handleTestAlert,
  handleRunMonitorNow,
  runScheduledMonitor,
} from './alerts-cron.js';
import {
  handleAuthStatus,
  handleAuthSetup,
  handleAuthLogin,
  handleAuthDisable,
  requireAuthIfEnabled,
} from './security.js';
// [v22.15] 페이퍼 캔들 엔진(가상 원장 전용 · 실주문 0줄 · paper_candle:* KV 격리)
import { handlePaperCandleStatus, handlePaperCandleTick, runPaperCandleTick } from './candle-engine.js';
// [v22.20] 페이퍼 캔들 Arena 장후 진단·가설 생성기(제안 전용 · 실주문 0줄 · paper_candle:arena:* KV 격리)
import { runPaperCandleArenaDaily } from './paper-candle-arena.js';
import {
  handleTradeStatus,
  handleKillSwitch,
  handleGetPaperAccount,
  handleResetPaperAccount,
  handlePaperBuy,
  handlePaperEvaluate,
  handlePaperClosePosition,
  handleGetAutoTradeRules,
  handleKisBalance,
  handleKisPositions,
  handleKisOrderHistory,
  handleKisSellOrder,
  handleSaveAutoTradeRule,
  handleToggleAutoTradeRule,
  handleDeleteAutoTradeRule,
  handleExecuteAutoTrade,
  handleToggleKisMode,
  handleScreenDayTradingCandidates,
  handleZeroOvernightExecution,
} from './trade-engine.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  // v22.5.1 핫픽스: 미니앱(v22.12+, PR #29)이 보내는 X-Yt-Auth 보조 헤더를 허용해야
  // luxrank-ops.github.io 에서 오는 CORS preflight 가 통과한다.
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Yt-Auth',
  'Access-Control-Max-Age': '86400',
};

const VERSION = '22.5.1';
const MODELS = GEMINI_MODELS;
const PRIMARY_MODEL = MODELS[0];
const VALID_MARKETS = ['ALL', 'KR', 'KOSPI', 'KOSDAQ', 'US'];
const MAX_TRANSCRIPT_CHARS = 16000;
const MAX_LESSONS = 15;
const { parseYouTubeId, parseVideoInputs, splitMemoBlocks, matchMemoBlocks, memoText, publicMemos } = globalThis.YTStrategyInputs;
const { evidenceFromStrategy } = globalThis.YTStrategyDuplicates;
const documentTools = globalThis.YTStrategyDocuments;
const KEYWORDS_RE = /(매수|매도|손절|익절|RSI|이평|이동평균|거래량|돌파|눌림|분할|조건|비중|골든크로스|정배열|지지|저항)/gi;

const MA_CANON = {
  PRICE_NEAR_MA20: 'PRICE_NEAR_MA20',
  MA5_ABOVE_MA20: 'MA5_ABOVE_MA20',
  GOLDEN_CROSS: 'GOLDEN_CROSS',
  pullback: 'PRICE_NEAR_MA20',
  PULLBACK: 'PRICE_NEAR_MA20',
  BREAKOUT: 'MA5_ABOVE_MA20',
  breakout: 'MA5_ABOVE_MA20',
  golden: 'GOLDEN_CROSS',
  GOLD: 'GOLDEN_CROSS',
};
const MA_ALIAS = {
  PRICE_NEAR_MA20: 'pullback',
  MA5_ABOVE_MA20: 'breakout',
  GOLDEN_CROSS: 'golden',
};

async function readJsonLimited(request, maxBytes = 65536) {
  const cl = Number(request.headers.get('content-length') || 0);
  if (cl > maxBytes) {
    const err = new Error('payload_too_large');
    err.status = 413;
    throw err;
  }
  const text = await request.text();
  if (text.length > maxBytes) {
    const err = new Error('payload_too_large');
    err.status = 413;
    throw err;
  }
  try { return JSON.parse(text); } catch {
    const err = new Error('invalid_json');
    err.status = 400;
    throw err;
  }
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS },
  });
}

const MAX_PDF_FILES = 10;
const MAX_IMAGE_FILES = 10;
const MAX_PDF_TEXT_CHARS = 60000;
const MAX_PDF_RAW_BYTES = 6 * 1024 * 1024; // 6MB raw (≈8MB base64)
const MAX_IMAGE_RAW_BYTES = 5 * 1024 * 1024; // 5MB raw
const ALLOWED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const PDF_MAGIC_B64_PREFIX = 'JVBERi0'; // "%PDF-" in Base64

function sanitizePdfName(raw) {
  return String(raw || 'document.pdf')
    .replace(/[\r\n<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'document.pdf';
}

function validatePdfInputs(body) {
  const rawPdfText = String(body?.pdfText || '').trim().slice(0, MAX_PDF_TEXT_CHARS);
  const pdfNames = [];
  if (Array.isArray(body?.pdfName)) {
    body.pdfName.slice(0, MAX_PDF_FILES).forEach((n) => {
      const sn = sanitizePdfName(n);
      if (sn) pdfNames.push(sn);
    });
  } else if (body?.pdfName) {
    pdfNames.push(sanitizePdfName(body.pdfName));
  }

  const validPdfFiles = [];
  if (Array.isArray(body?.pdfFiles)) {
    if (body.pdfFiles.length > MAX_PDF_FILES) {
      return { error: 'too_many_pdfs', status: 400, message: `PDF 파일은 최대 ${MAX_PDF_FILES}개까지 첨부할 수 있습니다.` };
    }
    for (const f of body.pdfFiles) {
      if (!f || typeof f !== 'object') continue;
      const name = sanitizePdfName(f.name || 'document.pdf');
      let b64 = String(f.base64 || '').trim();
      if (b64.includes(',')) {
        const prefix = b64.slice(0, b64.indexOf(',')).toLowerCase();
        if (prefix && !prefix.includes('application/pdf')) {
          return { error: 'invalid_pdf', status: 400, message: `'${name}' 파일의 MIME 형식이 PDF(application/pdf)가 아닙니다.` };
        }
        b64 = b64.slice(b64.indexOf(',') + 1).trim();
      }
      b64 = b64.replace(/\s+/g, '');
      if (!b64) continue;
      // %PDF- magic bytes check (JVBERi0)
      if (!b64.startsWith(PDF_MAGIC_B64_PREFIX)) {
        return { error: 'invalid_pdf', status: 400, message: `'${name}' 파일이 유효한 PDF(%PDF-) 형식이 아닙니다.` };
      }
      const approxBytes = Math.floor((b64.length * 3) / 4);
      if (approxBytes > MAX_PDF_RAW_BYTES) {
        return { error: 'payload_too_large', status: 413, message: `'${name}' 파일이 너무 큽니다(원본 기준 최대 6MB).` };
      }
      validPdfFiles.push({ name, base64: b64, size: approxBytes });
      if (!pdfNames.includes(name)) pdfNames.push(name);
    }
  }
  return { pdfText: rawPdfText, pdfNames, pdfFiles: validPdfFiles };
}

async function validateDocumentInputs(body) {
  const result = { documentFiles: [], documentNames: [], documentText: '' };
  if (!Array.isArray(body?.documentFiles)) return result;
  if (body.documentFiles.length > documentTools.MAX_FILES) return { error: 'too_many_documents', status: 400, message: `문서 파일은 최대 ${documentTools.MAX_FILES}개까지 첨부할 수 있습니다.` };
  const parts = [];
  for (const file of body.documentFiles) {
    if (!file || typeof file !== 'object') continue;
    const format = documentTools.detect(file.name || '', file.mimeType);
    let name = sanitizePdfName(file.name || ('document.' + (format?.extension || 'txt')));
    if (!format) return { error: 'invalid_document', status: 400, message: `'${name}'은 지원하지 않는 문서 형식입니다.` };
    if (file.name && !name.toLowerCase().endsWith('.' + format.extension)) name = name.slice(0, 120 - format.extension.length - 1) + '.' + format.extension;
    if (Number(file.size || 0) > documentTools.MAX_UPLOAD_BYTES) return { error: 'payload_too_large', status: 413, message: `'${name}' 파일이 너무 큽니다(파일당 최대 10MB).` };
    let text = String(file.text || '').trim();
    if (text) text = documentTools.limit(text);
    if (!text && file.base64) {
      const raw = String(file.base64 || '').trim().replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      if (Math.floor(raw.length * 3 / 4) > documentTools.MAX_RAW_BYTES) return { error: 'payload_too_large', status: 413, message: `'${name}' 원본 문서가 너무 큽니다(최대 6MB). 텍스트를 추출해 다시 첨부해 주세요.` };
      const bytes = documentTools.base64Bytes(file.base64);
      if (!bytes) return { error: 'invalid_document', status: 400, message: `'${name}' 문서 데이터가 올바르지 않습니다.` };
      try { text = (await documentTools.parse(bytes, name, file.mimeType || format.mime)).text; }
      catch (e) { return { error: 'invalid_document', status: 400, message: `'${name}' ${documentTools.message(e)}` }; }
    }
    if (!text) return { error: 'invalid_document', status: 400, message: `'${name}'에서 읽을 수 있는 텍스트가 없습니다. 암호·손상 여부를 확인하거나 PDF/TXT로 저장해 주세요.` };
    result.documentFiles.push({ name, mimeType: format.mime, format: format.extension, label: format.label, text });
    result.documentNames.push(name);
    parts.push(`[${name}]\n${text}`);
  }
  result.documentText = fitDocumentParts(parts, documentTools.MAX_TOTAL_TEXT_CHARS);
  return result;
}

function validateAttachmentCount(pdfCheck, imgCheck, docCheck) {
  const pdfCount = Math.max((pdfCheck.pdfNames || []).length, (pdfCheck.pdfFiles || []).length, pdfCheck.pdfText ? 1 : 0);
  const count = pdfCount + (imgCheck.imageFiles || []).length + (docCheck.documentFiles || []).length;
  if (count > documentTools.MAX_FILES) return { error: 'too_many_attachments', status: 400, message: `문서·이미지는 합쳐서 최대 ${documentTools.MAX_FILES}개까지 첨부할 수 있습니다.` };
  return null;
}

function validateImageInputs(body) {
  const validImages = [];
  if (!Array.isArray(body?.imageFiles)) return { imageFiles: validImages, imageNames: [] };
  if (body.imageFiles.length > MAX_IMAGE_FILES) {
    return { error: 'too_many_images', status: 400, message: `이미지는 최대 ${MAX_IMAGE_FILES}장까지 첨부할 수 있습니다.` };
  }
  const imageNames = [];
  for (const im of body.imageFiles) {
    if (!im || typeof im !== 'object') continue;
    const name = sanitizePdfName(im.name || 'capture.jpg');
    let mimeType = String(im.mimeType || 'image/jpeg').toLowerCase().trim();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    let b64 = String(im.base64 || '').trim();
    if (b64.includes(',')) {
      const prefix = b64.slice(0, b64.indexOf(',')).toLowerCase();
      const m = prefix.match(/data:(image\/[a-z+]+);/);
      if (m && m[1]) mimeType = m[1] === 'image/jpg' ? 'image/jpeg' : m[1];
      b64 = b64.slice(b64.indexOf(',') + 1).trim();
    }
    if (!ALLOWED_IMAGE_MIMES.includes(mimeType)) {
      return { error: 'invalid_image', status: 400, message: `'${name}'은 지원하지 않는 이미지 형식입니다(PNG/JPG/WebP/GIF 지원).` };
    }
    b64 = b64.replace(/\s+/g, '');
    if (!b64) continue;
    const approxBytes = Math.floor((b64.length * 3) / 4);
    if (approxBytes > MAX_IMAGE_RAW_BYTES) {
      return { error: 'payload_too_large', status: 413, message: `'${name}' 이미지가 너무 큽니다(최대 5MB).` };
    }
    validImages.push({ name, mimeType, base64: b64, size: approxBytes });
    imageNames.push(name);
  }
  return { imageFiles: validImages, imageNames };
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function round2(n) { return Math.round(n * 100) / 100; }
function round1(n) { return Math.round(n * 10) / 10; }

function normalizeAuthorKey(author) {
  return String(author || '')
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9가-힣_-]/g, '')
    .slice(0, 60);
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
}

function extractBalanced(str, start) {
  const open = str[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

// ── LEARNING_KV 헬퍼 (미바인딩 시 안전한 무상태 폴백) ──
function hasKv(env) {
  return Boolean(env && env.LEARNING_KV && typeof env.LEARNING_KV.get === 'function' && typeof env.LEARNING_KV.put === 'function');
}

async function kvGetJson(kv, key, fallback = null) {
  if (!kv) return fallback;
  try {
    const raw = await kv.get(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function kvPutJson(kv, key, value) {
  if (!kv) return false;
  try {
    await kv.put(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** [v22.1] 쓰기 경로용 엄격 조회 — 키 부재(null)와 조회·파싱 오류를 구분한다. */
async function kvGetJsonStrict(kv, key, fallback = null) {
  if (!kv) return { ok: true, value: fallback, hasStore: false };
  try {
    const raw = await kv.get(key);
    if (raw === null || raw === undefined || raw === '') return { ok: true, value: fallback, hasStore: true };
    return { ok: true, value: JSON.parse(raw), hasStore: true };
  } catch (e) {
    return { ok: false, value: fallback, hasStore: true, error: String(e?.message || e).slice(0, 120) };
  }
}

function mergeLessons(existing, newItems, maxItems = MAX_LESSONS) {
  const out = [];
  const seen = new Set();
  const candidates = [...(Array.isArray(newItems) ? newItems : []), ...(Array.isArray(existing) ? existing : [])];
  for (const raw of candidates) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) continue;
    const norm = text.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function topKeyOfMap(obj) {
  if (!obj || typeof obj !== 'object') return '';
  let bestK = '', bestV = -1;
  for (const [k, v] of Object.entries(obj)) {
    const n = Number(v) || 0;
    if (n > bestV) { bestV = n; bestK = k; }
  }
  return bestK;
}

async function loadLearningContext(env, videoId, author) {
  const kv = hasKv(env) ? env.LEARNING_KV : null;
  if (!kv) {
    return {
      hasLearningKv: false,
      lessons: [],
      channelProfile: null,
      videoCache: null,
      stats: null,
    };
  }
  const authorKey = normalizeAuthorKey(author);
  const [lessons, channelProfile, videoCache, stats] = await Promise.all([
    kvGetJson(kv, 'global_lessons', []),
    authorKey ? kvGetJson(kv, `channel_profile:${authorKey}`, null) : Promise.resolve(null),
    videoId ? kvGetJson(kv, `video_cache:${videoId}`, null) : Promise.resolve(null),
    kvGetJson(kv, 'stats', null),
  ]);
  return {
    hasLearningKv: true,
    lessons: Array.isArray(lessons) ? lessons.slice(0, MAX_LESSONS) : [],
    channelProfile: channelProfile && typeof channelProfile === 'object' ? channelProfile : null,
    videoCache: videoCache && typeof videoCache === 'object' ? videoCache : null,
    stats: stats && typeof stats === 'object' ? stats : null,
  };
}

async function saveLearningUpdate(env, { videoId, author, strategy, hasTranscript, qualityAudit }) {
  if (!hasKv(env)) return false;
  const kv = env.LEARNING_KV;
  const now = new Date().toISOString();

  // 1. stats 업데이트
  const prevStats = (await kvGetJson(kv, 'stats', null)) || {
    totalRuns: 0,
    transcriptHits: 0,
    transcriptRate: 0,
    avgConfidence: 0,
    missingCounts: {},
    lastRunAt: '',
  };
  const totalRuns = (Number(prevStats.totalRuns) || 0) + 1;
  const transcriptHits = (Number(prevStats.transcriptHits) || 0) + (hasTranscript ? 1 : 0);
  const prevAvg = Number(prevStats.avgConfidence) || 0;
  const avgConfidence = round1(((prevAvg * (totalRuns - 1)) + Number(strategy.confidenceScore || 0)) / totalRuns);
  const missingCounts = prevStats.missingCounts && typeof prevStats.missingCounts === 'object' ? { ...prevStats.missingCounts } : {};
  for (const item of (strategy.missingInfo || [])) {
    const key = String(item || '').trim().slice(0, 60);
    if (!key) continue;
    missingCounts[key] = (Number(missingCounts[key]) || 0) + 1;
  }
  const newStats = {
    totalRuns,
    transcriptHits,
    transcriptRate: round1((transcriptHits / totalRuns) * 100),
    avgConfidence,
    missingCounts,
    lastRunAt: now,
  };

  // 2. global_lessons 업데이트 (자주 놓치는 항목 + 검수 교훈 누적, 최대 15개)
  const prevLessons = await kvGetJson(kv, 'global_lessons', []);
  const freshLessons = [];
  if (qualityAudit && Array.isArray(qualityAudit.refinementNotes)) {
    for (const n of qualityAudit.refinementNotes.slice(0, 3)) freshLessons.push(n);
  }
  for (const m of Object.entries(missingCounts).sort((a, b) => b[1] - a[1]).slice(0, 3)) {
    if (m[1] >= 2) freshLessons.push(`자주 누락되는 항목 점검: ${m[0]}`);
  }
  const nextLessons = mergeLessons(prevLessons, freshLessons, MAX_LESSONS);

  const tasks = [
    kvPutJson(kv, 'stats', newStats),
    kvPutJson(kv, 'global_lessons', nextLessons),
  ];

  // 3. channel_profile 업데이트
  const authorKey = normalizeAuthorKey(author);
  if (authorKey) {
    const prevProf = (await kvGetJson(kv, `channel_profile:${authorKey}`, null)) || {
      author: String(author || '').slice(0, 120),
      runs: 0,
      avgConfidence: 0,
      timeframes: {},
      maRules: {},
      notes: [],
      lastRunAt: '',
    };
    const runs = (Number(prevProf.runs) || 0) + 1;
    const profAvg = round1((((Number(prevProf.avgConfidence) || 0) * (runs - 1)) + Number(strategy.confidenceScore || 0)) / runs);
    const timeframes = { ...(prevProf.timeframes || {}) };
    if (strategy.timeframe) timeframes[strategy.timeframe] = (Number(timeframes[strategy.timeframe]) || 0) + 1;
    const maRules = { ...(prevProf.maRules || {}) };
    if (strategy.maRule) maRules[strategy.maRule] = (Number(maRules[strategy.maRule]) || 0) + 1;
    tasks.push(kvPutJson(kv, `channel_profile:${authorKey}`, {
      author: String(author || prevProf.author || '').slice(0, 120),
      runs,
      avgConfidence: profAvg,
      primaryTimeframe: topKeyOfMap(timeframes),
      primaryMaRule: topKeyOfMap(maRules),
      timeframes,
      maRules,
      notes: Array.isArray(prevProf.notes) ? prevProf.notes.slice(0, 6) : [],
      lastRunAt: now,
    }));
  }

  // 4. video_cache 업데이트
  if (videoId) {
    tasks.push(kvPutJson(kv, `video_cache:${videoId}`, {
      version: VERSION,
      confidenceScore: Number(strategy.confidenceScore || 0),
      strategyName: strategy.name,
      updatedAt: now,
    }));
  }

  // [v22.1] 개별 저장 결과를 확인해 실패를 성공으로 보고하지 않는다.
  const results = await Promise.all(tasks);
  return results.every(Boolean);
}

// 문서의 줄·표 구분을 유지하고, 긴 문서는 파일별로 고르게 샘플링합니다.
function sampleDocumentPart(part, budget) {
  if (part.length <= budget) return part;
  if (budget < 20) return part.slice(0, budget);
  const match = part.match(/^\[[^\]\n]+\]\n/);
  const heading = match ? match[0] : '';
  const content = part.slice(heading.length), available = budget - heading.length;
  if (available < 20) return heading.slice(0, budget).trimEnd();
  const tail = Math.min(Math.floor(available * 0.25), 1200), head = available - tail - 5;
  const first = content.slice(0, head), last = content.slice(-tail);
  const headBoundary = first.lastIndexOf('\n'), tailBoundary = last.indexOf('\n');
  const beginning = headBoundary >= 0 ? first.slice(0, headBoundary) : first;
  const ending = tailBoundary >= 0 ? last.slice(tailBoundary + 1) : last;
  return heading + beginning + '\n...\n' + ending;
}

function fitDocumentParts(parts, maxChars) {
  const valid = parts.filter(Boolean);
  if (valid.join('\n\n').length <= maxChars) return valid.join('\n\n');
  const budgets = valid.map(() => 0);
  let pending = valid.map((_, i) => i), remaining = Math.max(0, maxChars - (valid.length - 1) * 2);
  while (pending.length && remaining > 0) {
    const share = Math.floor(remaining / pending.length);
    const small = pending.filter((i) => valid[i].length <= share);
    if (!small.length) {
      pending.forEach((i, n) => { budgets[i] = share + (n < remaining % pending.length ? 1 : 0); });
      break;
    }
    small.forEach((i) => { budgets[i] = valid[i].length; remaining -= valid[i].length; });
    pending = pending.filter((i) => !small.includes(i));
  }
  return valid.map((part, i) => sampleDocumentPart(part, budgets[i])).join('\n\n');
}

function sampleDocumentText(rawText, maxChars = 45000) {
  const text = String(rawText || '').trim();
  if (text.length <= maxChars) return text;
  return fitDocumentParts(text.split(/\n\n(?=\[[^\]\n]+\]\n)/), maxChars);
}

// 긴 자막 스마트 샘플링: 도입부 + 핵심 키워드 주변 구간 + 마무리 요약 (최대 16,000자)
function sampleTranscript(rawText, maxChars = MAX_TRANSCRIPT_CHARS) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= maxChars) return text;

  const introLen = 2500;
  const outroLen = 2500;
  const ranges = [[0, introLen], [Math.max(0, text.length - outroLen), text.length]];

  const kwRanges = [];
  KEYWORDS_RE.lastIndex = 0;
  let m;
  while ((m = KEYWORDS_RE.exec(text)) !== null) {
    const s = Math.max(0, m.index - 220);
    const e = Math.min(text.length, m.index + m[0].length + 280);
    kwRanges.push([s, e]);
    if (kwRanges.length >= 60) break;
  }

  const all = ranges.concat(kwRanges).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of all) {
    if (!merged.length || r[0] > merged[merged.length - 1][1] + 40) {
      merged.push([r[0], r[1]]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], r[1]);
    }
  }

  const intro = merged.shift();
  const outro = merged.length ? merged.pop() : null;
  let total = intro[1] - intro[0] + (outro ? outro[1] - outro[0] : 0);
  const picked = [intro];
  for (const seg of merged) {
    const len = seg[1] - seg[0];
    if (total + len + 7 <= maxChars) {
      picked.push(seg);
      total += len + 7;
    }
  }
  if (outro) picked.push(outro);
  picked.sort((a, b) => a[0] - b[0]);

  return picked.map(([s, e]) => text.slice(s, e).trim()).filter(Boolean).join('\n...\n').slice(0, maxChars);
}

function pickBestCaptionTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const norm = (t) => String(t?.languageCode || '').toLowerCase();
  const isAsr = (t) => String(t?.kind || '').toLowerCase() === 'asr';
  return (
    tracks.find((t) => norm(t).startsWith('ko') && !isAsr(t)) ||
    tracks.find((t) => norm(t).startsWith('ko')) ||
    tracks.find((t) => norm(t).startsWith('en') && !isAsr(t)) ||
    tracks.find((t) => norm(t).startsWith('en')) ||
    tracks[0]
  );
}

async function fetchWithTimeout(url, opts = {}, ms = 9000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
};

async function fetchOEmbed(videoId, timeoutMs = 6000) {
  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const res = await fetchWithTimeout(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      { headers: { ...BROWSER_HEADERS, Accept: 'application/json' } },
      timeoutMs
    );
    if (!res.ok) return null;
    const data = await res.json();
    return {
      title: String(data.title || '').slice(0, 200),
      author: String(data.author_name || '').slice(0, 120),
      thumbnailUrl: String(data.thumbnail_url || ''),
    };
  } catch { return null; }
}

async function fetchCaptionText(baseUrl) {
  try {
    const url = baseUrl + (baseUrl.includes('fmt=') ? '' : '&fmt=json3');
    const res = await fetchWithTimeout(url, { headers: { ...BROWSER_HEADERS, Accept: '*/*' } }, 7500);
    if (!res.ok) return '';
    const text = await res.text();
    if (!text) return '';
    if (text.trim().startsWith('{')) {
      try {
        const d = JSON.parse(text);
        const events = Array.isArray(d.events) ? d.events : [];
        let out = '';
        for (const ev of events) {
          if (!Array.isArray(ev.segs)) continue;
          out += ev.segs.map((seg) => seg.utf8 || '').join('');
          out += ' ';
        }
        return out.replace(/\s+/g, ' ').trim();
      } catch { /* fall through */ }
    }
    const matches = [...text.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)];
    if (matches.length) {
      return matches.map((m) => decodeHtmlEntities(m[1])).join(' ').replace(/\s+/g, ' ').trim();
    }
    return '';
  } catch { return ''; }
}

async function fetchYouTubeDataApi(videoId, apiKey, timeoutMs = 6500) {
  if (!apiKey) return null;
  try {
    const u = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`;
    const res = await fetchWithTimeout(u, { headers: { Accept: 'application/json' } }, timeoutMs);
    if (!res.ok) return null;
    const data = await res.json();
    const snip = data?.items?.[0]?.snippet;
    if (!snip) return null;
    const thumb = snip.thumbnails?.high?.url || snip.thumbnails?.medium?.url || snip.thumbnails?.default?.url || '';
    return {
      title: String(snip.title || '').slice(0, 200),
      author: String(snip.channelTitle || '').slice(0, 120),
      description: String(snip.description || '').trim(),
      thumbnailUrl: String(thumb),
    };
  } catch { return null; }
}

async function fetchWatchTitle(videoId) {
  try {
    const res = await fetchWithTimeout(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=ko`, { headers: { ...BROWSER_HEADERS, Accept: 'text/html' } }, 4000);
    if (!res.ok) return null;
    const html = await res.text();
    const match = html.match(/<meta[^>]+(?:property|name)=["'](?:og:title|title)["'][^>]+content=["']([^"']*)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["'](?:og:title|title)["']/i);
    return match ? { title: decodeHtmlEntities(match[1]).slice(0, 200) } : null;
  } catch { return null; }
}

async function fetchYouTubeTitle(videoId, env) {
  const jobs = [fetchOEmbed(videoId, 4000)];
  if (env?.YOUTUBE_API_KEY) jobs.push(fetchYouTubeDataApi(videoId, env.YOUTUBE_API_KEY, 4000));
  const sources = await Promise.all(jobs);
  const oembed = sources[0];
  const api = env?.YOUTUBE_API_KEY ? sources[1] : null;
  const title = api?.title || oembed?.title || '';
  if (title) return { title, author: api?.author || oembed?.author || '', thumbnailUrl: api?.thumbnailUrl || oembed?.thumbnailUrl || '' };
  return await fetchWatchTitle(videoId) || { title: '', author: '', thumbnailUrl: '' };
}

async function resolveVideoTitles(videos, env) {
  const result = [];
  for (let i = 0; i < videos.length; i += 3) {
    const chunk = videos.slice(i, i + 3);
    const resolved = await Promise.all(chunk.map(async (video) => {
      try { return { ...video, ...(await fetchYouTubeTitle(video.videoId, env)) }; }
      catch { return { ...video, title: '', author: '', thumbnailUrl: '' }; }
    }));
    result.push(...resolved);
  }
  return result;
}

async function fetchInnertubePlayer(videoId) {
  const clients = [
    { clientName: 'ANDROID', clientVersion: '19.44.38', androidSdkVersion: 34, hl: 'ko', gl: 'KR' },
    { clientName: 'WEB', clientVersion: '2.20241001.01.00', hl: 'ko', gl: 'KR' },
  ];
  for (const client of clients) {
    try {
      const res = await fetchWithTimeout(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': client.clientName === 'ANDROID'
              ? 'com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip'
              : BROWSER_HEADERS['User-Agent'],
            'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8',
          },
          body: JSON.stringify({ videoId, context: { client } }),
        },
        7500
      );
      if (!res.ok) continue;
      const data = await res.json();
      const vd = data?.videoDetails || {};
      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
      if (vd.shortDescription || vd.title || (Array.isArray(tracks) && tracks.length)) {
        return {
          title: String(vd.title || '').slice(0, 200),
          author: String(vd.author || '').slice(0, 120),
          description: String(vd.shortDescription || '').trim(),
          tracks: Array.isArray(tracks) ? tracks : [],
          source: `innertube-${client.clientName.toLowerCase()}`,
        };
      }
    } catch { /* next client */ }
  }
  return null;
}

// youtube-transcript-plus 어댑터 (videoFetch/playerFetch/transcriptFetch 커스텀 fetch + 캐싱/재시도)
let cachedYtp = undefined;
async function loadTranscriptPlus() {
  if (cachedYtp !== undefined) return cachedYtp;
  try {
    const mod = await import('youtube-transcript-plus');
    cachedYtp = mod?.default || mod || null;
  } catch {
    cachedYtp = null;
  }
  return cachedYtp;
}

async function fetchViaTranscriptPlus(videoId) {
  const lib = await loadTranscriptPlus();
  if (!lib || typeof lib.fetchTranscript !== 'function') return null;
  const customFetch = async (input, init) => fetchWithTimeout(input, {
    ...(init || {}),
    headers: { ...BROWSER_HEADERS, ...(init?.headers || {}) },
  }, 7500);
  for (const lang of ['ko', 'en']) {
    try {
      const items = await lib.fetchTranscript(videoId, {
        lang,
        videoFetch: customFetch,
        playerFetch: customFetch,
        transcriptFetch: customFetch,
      });
      if (Array.isArray(items) && items.length) {
        const text = items.map((x) => decodeHtmlEntities(x?.text || '')).join(' ').replace(/\s+/g, ' ').trim();
        if (text.length > 40) return { text, lang, source: 'youtube-transcript-plus' };
      }
    } catch { /* next lang or fallback */ }
  }
  return null;
}

async function fetchYouTubeMeta(videoId, env) {
  const result = {
    title: '', author: '', description: '', hasTranscript: false,
    transcriptSource: 'none', transcript: '', captionLang: '', captionKind: '',
    thumbnailUrl: '', watchStatus: null, metaSource: 'none',
  };
  if (!videoId) return result;

  // 0순위: youtube-transcript-plus 어댑터 (패키지 설치 시 우선 시도, 실패 시 자동 폴백)
  const ytp = await fetchViaTranscriptPlus(videoId);
  if (ytp && ytp.text) {
    result.transcript = ytp.text;
    result.hasTranscript = true;
    result.transcriptSource = 'caption';
    result.captionLang = ytp.lang;
    result.captionKind = 'manual-or-auto';
    result.metaSource = ytp.source;
  }

  if (env?.YOUTUBE_API_KEY) {
    const apiMeta = await fetchYouTubeDataApi(videoId, env.YOUTUBE_API_KEY);
    if (apiMeta) {
      result.title = apiMeta.title;
      result.author = apiMeta.author;
      result.description = apiMeta.description;
      result.thumbnailUrl = apiMeta.thumbnailUrl;
      result.metaSource = 'youtube-data-api-v3';
    }
  }

  const innertube = await fetchInnertubePlayer(videoId);
  if (innertube) {
    if (!result.title && innertube.title) result.title = innertube.title;
    if (!result.author && innertube.author) result.author = innertube.author;
    if (!result.description && innertube.description) result.description = innertube.description;
    if (result.metaSource === 'none') result.metaSource = innertube.source;
    const pick = pickBestCaptionTrack(innertube.tracks);
    if (pick?.baseUrl) {
      const cap = await fetchCaptionText(pick.baseUrl);
      if (cap && cap.length > 40) {
        result.transcript = cap;
        result.hasTranscript = true;
        result.transcriptSource = 'caption';
        result.captionLang = String(pick.languageCode || '');
        result.captionKind = String(pick.kind || 'manual');
      }
    }
  }

  if (!result.title || !result.thumbnailUrl) {
    const oembed = await fetchOEmbed(videoId);
    if (oembed) {
      if (!result.title) result.title = oembed.title;
      if (!result.author) result.author = oembed.author;
      if (!result.thumbnailUrl) result.thumbnailUrl = oembed.thumbnailUrl;
    }
  }

  if (!result.hasTranscript || !result.description) {
    const fetchWatch = async (u) => {
      try {
        const res = await fetchWithTimeout(
          u,
          { headers: { ...BROWSER_HEADERS, Accept: 'text/html,application/xhtml+xml' } },
          7500
        );
        if (result.watchStatus == null) result.watchStatus = res.status;
        if (!res.ok) return '';
        return await res.text();
      } catch { return ''; }
    };
    let watch = await fetchWatch(`https://www.youtube.com/watch?v=${videoId}&hl=ko&bpctr=9999999999&has_verified=1`);
    if (!watch || !/(attributedDescription|shortDescription)/.test(watch)) {
      const alt = await fetchWatch(`https://m.youtube.com/watch?v=${videoId}&hl=ko`);
      if (alt && /(attributedDescription|shortDescription)/.test(alt)) watch = alt;
      else if (!watch && alt) watch = alt;
    }
    if (watch) {
      try {
        if (!result.description) {
          let m = watch.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
          if (!m) m = watch.match(/"attributedDescription":\{"content":"((?:[^"\\]|\\.)*)"/);
          if (m) { try { result.description = JSON.parse(`"${m[1]}"`).trim(); } catch { result.description = m[1]; } }
        }
        if (!result.title) {
          const tm = watch.match(/<meta name="title" content="([^"]*)"/);
          if (tm) result.title = decodeHtmlEntities(tm[1]);
        }
        if (!result.author) {
          const am = watch.match(/"ownerChannelName":"((?:[^"\\]|\\.)*)"/);
          if (am) { try { result.author = JSON.parse(`"${am[1]}"`); } catch { /* ignore */ } }
        }
        if (!result.hasTranscript) {
          const ctIdx = watch.indexOf('"captionTracks":');
          if (ctIdx >= 0) {
            const arrStart = watch.indexOf('[', ctIdx);
            if (arrStart >= 0) {
              const arrStr = extractBalanced(watch, arrStart);
              if (arrStr) {
                try {
                  const pick = pickBestCaptionTrack(JSON.parse(arrStr));
                  if (pick?.baseUrl) {
                    const cap = await fetchCaptionText(pick.baseUrl);
                    if (cap && cap.length > 40) {
                      result.transcript = cap;
                      result.hasTranscript = true;
                      result.transcriptSource = 'caption';
                      result.captionLang = String(pick.languageCode || '');
                      result.captionKind = String(pick.kind || 'manual');
                    }
                  }
                } catch { /* ignore */ }
              }
            }
          }
        }
      } catch { /* ignore */ }
    }
  }

  if (!result.hasTranscript && result.description && result.description.length > 30) {
    result.transcriptSource = 'description';
  }
  return result;
}

function normalizeMaRule(v) {
  const s = String(v || '').trim();
  if (MA_CANON[s]) return MA_CANON[s];
  const up = s.toUpperCase();
  if (MA_CANON[up]) return MA_CANON[up];
  if (/NEAR|PULL|눌림/.test(up + s)) return 'PRICE_NEAR_MA20';
  if (/CROSS|GOLDEN|골든/.test(up + s)) return 'GOLDEN_CROSS';
  if (/ABOVE|BREAK|정배열|돌파/.test(up + s)) return 'MA5_ABOVE_MA20';
  return 'PRICE_NEAR_MA20';
}

function normalizeNoteLevel(v) {
  const s = String(v || '').trim();
  if (s.includes('확정')) return '확정';
  if (s.includes('미확인') || /unknown|unverified/i.test(s)) return '미확인';
  return '추정';
}

// Pass 1 프롬프트: 누적 교훈(global_lessons) + 채널 프로필(channel_profile) 주입
function buildPrompt({ video, manualTranscript, learning }) {
  const parts = [];
  parts.push('당신은 한국/미국 주식 단타·스윙 매매법을 정밀 구조화하는 퀀트 애널리스트입니다 (v4.0 Pass 1 추출).');
  parts.push('아래 유튜브 영상 정보, 자막/설명/직접입력 텍스트 및 첨부 문서·이미지만 근거로, 종목 스캐너용 조건과 상세 매매 시나리오를 JSON으로 정리하세요.');

  if (learning && Array.isArray(learning.activeRules) && learning.activeRules.length) {
    parts.push('');
    parts.push(`[활성 진화 규칙 ${learning.activePromptVersion || 'p1'}]`);
    learning.activeRules.slice(0, 10).forEach((r, i) => parts.push(`${i + 1}. ${r}`));
  }

  if (learning && Array.isArray(learning.lessons) && learning.lessons.length) {
    parts.push('');
    parts.push('[누적 학습 교훈 — 이번 분석에서 반드시 점검]');
    learning.lessons.slice(0, MAX_LESSONS).forEach((l, i) => parts.push(`${i + 1}. ${l}`));
  }

  if (learning && learning.channelProfile) {
    const cp = learning.channelProfile;
    parts.push('');
    parts.push('[채널 프로필 참고]');
    parts.push(`채널: ${cp.author || video.author || '(알 수 없음)'} (누적 ${cp.runs || 0}회 분석, 평균 신뢰도 ${cp.avgConfidence || 0}점)`);
    if (cp.primaryTimeframe) parts.push(`주력 타임프레임: ${cp.primaryTimeframe}`);
    if (cp.primaryMaRule) parts.push(`자주 쓰는 이평 규칙: ${cp.primaryMaRule}`);
    if (Array.isArray(cp.notes) && cp.notes.length) {
      parts.push(`사용자 교정 메모: ${cp.notes.slice(0, 4).join(' / ')}`);
    }
  }

  parts.push('');
  parts.push('[영상 정보]');
  parts.push(`제목: ${video.title || '(없음)'}`);
  parts.push(`채널: ${video.author || '(없음)'}`);
  parts.push(`URL: ${video.url || '(없음)'}`);
  if (video.description) parts.push(`영상 설명(description):\n${String(video.description).slice(0, 4500)}`);
  if (video.transcript) parts.push(`영상 자막(스마트 샘플링):\n${sampleTranscript(video.transcript, MAX_TRANSCRIPT_CHARS)}`);
  if (video.description || video.transcript || manualTranscript) {
    parts.push('[유튜브 원문]');
  }
  if (manualTranscript) parts.push(`사용자 직접 입력 텍스트:\n${sampleTranscript(manualTranscript, MAX_TRANSCRIPT_CHARS)}`);
  if (video.pdfText) {
    const label = (video.pdfNames && video.pdfNames.length) ? video.pdfNames.join(', ') : '첨부문서.pdf';
    parts.push('');
    parts.push(`[첨부 PDF: ${label}]`);
    parts.push(sampleTranscript(video.pdfText, Math.max(MAX_TRANSCRIPT_CHARS, 45000)));
  }
  if (video.hasPdfBinary) {
    parts.push('');
    parts.push(`[첨부 PDF 원본: ${(video.pdfNames || []).join(', ')}] 함께 전달된 PDF 파일을 직접 읽어 전략과 수치를 추출하세요.`);
  }
  if (video.hasImages) {
    parts.push('');
    parts.push(`[첨부 매매법/차트 이미지: ${(video.imageNames || []).join(', ')}] 함께 전달된 이미지 속 글자, 지표 수치(RSI/이평선/거래량/볼린저/손절·익절%), 차트 패턴 및 매매 규칙을 빠짐없이 정밀 판독하여 구조화하세요.`);
  }
  if (video.documentText) {
    parts.push('');
    parts.push(`[첨부 문서: ${(video.documentNames || []).join(', ')}] 아래는 Word·Excel·PowerPoint·한글·Markdown·CSV·텍스트 등에서 추출한 원문입니다. 파일명과 표의 행·열을 구분하고, 문서에 명시된 조건만 근거로 사용하세요.`);
    parts.push(sampleDocumentText(video.documentText, documentTools.MAX_TOTAL_TEXT_CHARS));
  }
  parts.push('');
  parts.push('[출력 규칙 — 반드시 아래 JSON 객체 하나만 반환]');
  parts.push(`{
  "name": "전략 이름(한국어 30자 이내)",
  "summary": "핵심 매매 규칙 요약(한국어 140자 이내)",
  "market": "ALL | KR | KOSPI | KOSDAQ | US 중 하나",
  "maRule": "PRICE_NEAR_MA20 | MA5_ABOVE_MA20 | GOLDEN_CROSS 중 하나",
  "rsiMin": 정수 5~90,
  "rsiMax": 정수 10~95,
  "volumeRatio": 숫자 0.5~10,
  "buyBandPct": 숫자 0.5~10,
  "stopLossPct": 숫자 1~30,
  "sellTargetPct": 숫자 1~60,
  "takeProfitPct": 숫자 2~120,
  "timeframe": "일봉 스윙 | 단타(분봉) | 중장기 등",
  "tradingStyle": "DAY_TRADING | SWING | LONG_TERM 중 하나 (분봉 차트/시초가/당일청산/스캘핑/단타 시 DAY_TRADING)",
  "isDayTrading": true 또는 false,
  "coreLogic": "영상이 전달하려는 핵심 매매 철학·원리 (한국어 2~3문장)",
  "entryConditions": ["구체적 진입 체크리스트(최대 5개)"],
  "exitConditions": ["구체적 매도/익절/손절 규칙(최대 5개)"],
  "avoidConditions": ["영상에서 경고한 진입 금지·주의 상황(최대 4개)"],
  "positionSizing": "분할 매수·비중 관리 힌트(한국어 1~2문장)",
  "confidenceScore": 정수 0~100,
  "conflicts": ["유튜브·PDF·문서·이미지 사이 상충되는 수치/조건 (없으면 빈 배열)"],
  "missingInfo": ["영상·첨부 자료에서 확인되지 않은 항목 목록"],
  "notes": [{"level": "확정 | 추정 | 미확인", "text": "근거 한 줄"}],
  "paramQuotes": {"stopLossPct": "", "sellTargetPct": "", "takeProfitPct": "", "rsiMin": "", "rsiMax": "", "volumeRatio": "", "buyBandPct": ""}
}`);
  parts.push('');
  parts.push('반-환각 및 출처 구분 규칙: 원문에 직접 등장한 수치만 "확정"으로 적고, 문서·이미지 수치를 영상에서 말한 것처럼 섞지 말고 출처(영상/PDF/문서/이미지/미확인)를 구분하세요. 두 소스가 다르면 conflicts 배열에 기록하세요.');
  parts.push('인용 규칙(paramQuotes): stopLossPct·sellTargetPct·takeProfitPct·rsiMin·rsiMax·volumeRatio·buyBandPct 각각에 대해 그 수치의 근거가 된 원문 문장을 원문 그대로(숫자 포함, 200자 이내) 복사해 넣으세요. 원문에 근거가 없으면 해당 값을 빈 문자열로 두고, 숫자를 지어내지 마세요.');
  return parts.join('\n');
}

// Pass 2 프롬프트: 자체 검수·보강
function buildAuditPrompt({ pass1, video, manualTranscript }) {
  const sourceText = [
    video.description ? `[설명]\n${String(video.description).slice(0, 3000)}` : '',
    video.transcript ? `[자막]\n${sampleTranscript(video.transcript, 9000)}` : '',
    manualTranscript ? `[직접입력]\n${sampleTranscript(manualTranscript, 9000)}` : '',
    video.pdfText ? `[PDF]\n${sampleTranscript(video.pdfText, 9000)}` : '',
    video.documentText ? `[문서]\n${sampleDocumentText(video.documentText, 9000)}` : '',
  ].filter(Boolean).join('\n\n');

  return [
    '당신은 엄격한 주식 매매 전략 검수관입니다 (v4.0 Pass 2 자체 검수·보강).',
    '아래 [Pass 1 추출 결과]와 [원문]을 대조해 오류를 수정하고 빠진 디테일을 보강하세요.',
    '',
    '[Pass 1 추출 결과]',
    JSON.stringify(pass1),
    '',
    '[원문]',
    sourceText,
    '',
    '[검수 체크리스트]',
    '1. 원문 근거 없는 수치가 notes에 "확정"으로 잘못 표기됐으면 "추정" 또는 "미확인"으로 하향 조정하세요.',
    '2. 진입 트리거, 분할 매수/매도 비중, 손절·익절 조건, 진입 금지 조건 중 빠진 핵심 디테일이 원문에 있으면 보강하세요.',
    '3. 아래 JSON 형식 하나만 반환하세요.',
    `{
  "refinedStrategy": { ...Pass 1과 동일한 필드 구조... },
  "qualityAudit": {
    "checkedItems": ["검수한 항목(최대 5개)"],
    "downgradedClaims": ["확정→추정/미확인 하향 조정한 항목(최대 4개)"],
    "filledGaps": ["보강한 핵심 디테일(최대 4개)"],
    "refinementNotes": ["다음 분석에 반영할 교훈 1~2줄(최대 3개)"]
  }
}`,
  ].join('\n');
}

function runLocalAudit(strategy, notes, ctx) {
  const checkedItems = ['RSI 범위 및 손절/익절 순서 검증', '반-환각 신뢰도 상한 점검', '필수 매매 시나리오 필드 점검'];
  const downgradedClaims = [];
  const filledGaps = [];
  const refinementNotes = [];

  if (!ctx.hasTranscript && !ctx.manualTranscript && !ctx.hasPdfText && !ctx.hasPdfBinary && !ctx.hasDocuments && !ctx.hasImages) {
    for (const n of notes) {
      if (n.level === '확정' && !n.text.includes('사용자 직접 입력') && !n.text.includes('영상 자막')) {
        n.level = ctx.transcriptSource === 'description' ? '추정' : '미확인';
        downgradedClaims.push(n.text.slice(0, 60));
      }
    }
    if (!strategy.missingInfo.length) {
      strategy.missingInfo.push('자막 원문 미확보로 세부 진입·손절 수치 검증 불가');
      filledGaps.push('missingInfo에 자막 미확보 안내 추가');
    }
    refinementNotes.push('자막 미확보 영상은 원문 수치 확정 표기를 피하고 추정/미확인으로 분리할 것');
  }
  if (!strategy.positionSizing) {
    strategy.positionSizing = '분할 매수 비중이 영상에 명시되지 않아 리스크 분산(예: 2~3회 분할)을 권장합니다.';
    filledGaps.push('분할 매수·비중 관리 기본 안내 보강');
  }
  return {
    mode: 'local',
    checkedItems,
    downgradedClaims: downgradedClaims.slice(0, 4),
    filledGaps: filledGaps.slice(0, 4),
    refinementNotes: refinementNotes.slice(0, 3),
  };
}

async function callGemini(model, apiKey, prompt, timeoutMs = 20000, extraParts = [], env = null) {
  const parts = [{ text: prompt }, ...(Array.isArray(extraParts) ? extraParts : [])];
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      maxOutputTokens: 3072,
    },
  };
  const safeEnv = env || { GEMINI_API_KEY: apiKey };
  const res = await fetchGeminiSafe(safeEnv, model, body, timeoutMs);
  if (!res.ok) {
    const err = new Error(`Gemini ${model} (${res.route}) HTTP ${res.status}: ${String(res.text || '').slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const data = JSON.parse(res.text);
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw new Error(`Gemini ${model} empty response`);
  return text;
}

// Arena API(api.arena.ai, OpenAI 호환) 테스트 경로 전용 호출기 — 기본 Gemini 경로는 건드리지 않는다.
async function callArena(model, prompt, timeoutMs = 20000, extraParts = [], env = null) {
  const parts = [{ text: prompt }, ...(Array.isArray(extraParts) ? extraParts : [])];
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      maxOutputTokens: 3072,
    },
  };
  const res = await fetchArenaSafe(env, model, body, timeoutMs);
  if (!res.ok) {
    const err = new Error(`Arena ${model} HTTP ${res.status}: ${String(res.text || '').slice(0, 300)}`);
    err.status = res.status;
    err.route = res.route;
    throw err;
  }
  const data = JSON.parse(res.text);
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw new Error(`Arena ${model} empty response`);
  return text;
}

function parseJsonLoose(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch { /* continue */ }
  const start = t.indexOf('{');
  if (start >= 0) {
    const bal = extractBalanced(t, start);
    if (bal) {
      try { return JSON.parse(bal); } catch { /* continue */ }
    }
  }
  return null;
}

function sanitizeStringList(arr, maxItems, maxLenEach) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (out.length >= maxItems) break;
    const s = String(item == null ? '' : item).replace(/\s+/g, ' ').trim().slice(0, maxLenEach);
    if (s) out.push(s);
  }
  return out;
}

function sanitizeStrategy(raw, ctx) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const maRule = normalizeMaRule(r.maRule || r.maRuleType || r.maRuleAlias);
  const maxLen = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
  const sourceText = String(ctx?.sourceText || '');

  const isDayTrading = Boolean(
    r.isDayTrading === true ||
    String(r.tradingStyle || '').toUpperCase() === 'DAY_TRADING' ||
    /단타|스캘핑|초단타|분봉|당일|시초가|틱봉|1분|3분|5분|15분/i.test(String(r.timeframe || '')) ||
    /단타|스캘핑|시초가|당일\s*청산|분봉/i.test(String(r.name || '') + ' ' + String(r.summary || ''))
  );
  const tradingStyle = isDayTrading ? 'DAY_TRADING' : (String(r.tradingStyle || '').toUpperCase() === 'LONG_TERM' ? 'LONG_TERM' : 'SWING');
  const defaultCategory = isDayTrading ? '⚡ 단타 매매법' : (r.category || '기타');

  // [v22.0 파라미터 가드] 결측(빈 값·0 이하)과 LLM 값·원문 인용 값을 구분하고 출처(paramMeta)를 남긴다.
  // 기존처럼 결측이 클램프 하한(손절 1% · 1차 익절 1%)으로 붕괴하던 문제를 막는다.
  // [v22.1] 모델이 제시한 원문 인용(paramQuotes)을 실제 원문과 대조해 인정된 경우에만 출처를 'source'로 올린다.
  const normWs = (x) => String(x || '').replace(/\s+/g, ' ').trim();
  const sourceNorm = normWs(sourceText);
  const rawQuotes = r.paramQuotes && typeof r.paramQuotes === 'object' && !Array.isArray(r.paramQuotes) ? r.paramQuotes : {};
  const verifiedQuote = (field) => {
    const q = normWs(rawQuotes[field]).slice(0, 200);
    if (q.length < 2 || !sourceNorm.includes(q)) return '';
    return q;
  };
  const resolve = (field, rawValue, min, max, fallback, round, allowNegative = false) => {
    const parsed = parseOptionalNumber(rawValue, { allowNegative });
    const quote = verifiedQuote(field);
    const quoted = parsed !== null && (valueQuotedInSource(sourceText, field, parsed) || (quote && valueQuotedInSource(quote, field, parsed)));
    const resolved = resolveParam(rawValue, { min, max, fallback, quoted, round, allowNegative });
    if (quote && resolved.origin === 'source') resolved.quote = quote.slice(0, 120);
    return resolved;
  };
  const rParam = {
    rsiMin: resolve('rsiMin', r.rsiMin, 5, 90, 40, Math.round),
    rsiMax: resolve('rsiMax', r.rsiMax, 10, 95, 62, Math.round),
    volumeRatio: resolve('volumeRatio', r.volumeRatio, 0.5, 10, 1.2, round2),
    buyBandPct: resolve('buyBandPct', r.buyBandPct, 0.5, 10, isDayTrading ? 1.0 : 2.0, round2),
    // 손절률은 '-4%'처럼 음수로 반환되어도 절대값으로 해석한다.
    stopLossPct: resolve('stopLossPct', r.stopLossPct, 1, 30, isDayTrading ? 1.5 : 5.0, round1, true),
    sellTargetPct: resolve('sellTargetPct', r.sellTargetPct, isDayTrading ? 0.5 : 1, 60, isDayTrading ? 2.0 : 8.5, round1),
    takeProfitPct: resolve('takeProfitPct', r.takeProfitPct, isDayTrading ? 1 : 2, 120, isDayTrading ? 3.5 : 16, round1),
  };

  let rsiMin = rParam.rsiMin.value;
  let rsiMax = rParam.rsiMax.value;
  if (rsiMin >= rsiMax) {
    if (rsiMax - 1 >= 5) {
      rsiMin = Math.max(5, rsiMax - 10);
      rParam.rsiMin = { ...rParam.rsiMin, value: rsiMin, origin: 'clamped', clamped: true };
    } else {
      rsiMax = Math.min(95, rsiMin + 10);
      rParam.rsiMax = { ...rParam.rsiMax, value: rsiMax, origin: 'clamped', clamped: true };
    }
  }
  let sellTargetPct = rParam.sellTargetPct.value;
  let takeProfitPct = rParam.takeProfitPct.value;
  if (takeProfitPct < sellTargetPct) {
    takeProfitPct = Math.min(120, round1(sellTargetPct + 4));
    rParam.takeProfitPct = { ...rParam.takeProfitPct, value: takeProfitPct, origin: 'clamped', clamped: true };
  }

  const marketRaw = String(r.market || '').trim().toUpperCase();
  const market = VALID_MARKETS.includes(marketRaw) ? marketRaw : 'ALL';

  const hasRichSource = ctx.manualTranscript || ctx.hasTranscript || ctx.hasPdfText || ctx.hasPdfBinary || ctx.hasDocuments || ctx.hasImages;
  let confidenceScore = Math.round(clampNum(
    r.confidenceScore,
    0,
    100,
    hasRichSource ? 72 : (ctx.transcriptSource === 'description' ? 50 : 25)
  ));
  if (!hasRichSource && ctx.transcriptSource === 'description') confidenceScore = Math.min(confidenceScore, 65);
  if (!hasRichSource && ctx.transcriptSource !== 'description') confidenceScore = Math.min(confidenceScore, 40);

  const rawNotes = Array.isArray(r.notes) ? r.notes
    : (Array.isArray(r.analysis_status?.notes) ? r.analysis_status.notes : []);

  const strategy = {
    name: maxLen(r.name, 30) || (isDayTrading ? '단타 돌파 전략' : '유튜브 추출 전략'),
    summary: maxLen(r.summary, 180) || '영상에서 추출한 매매 조건',
    market,
    maRule,
    maRuleAlias: MA_ALIAS[maRule] || 'any',
    rsiMin,
    rsiMax,
    volumeRatio: rParam.volumeRatio.value,
    buyBandPct: rParam.buyBandPct.value,
    stopLossPct: rParam.stopLossPct.value,
    sellTargetPct: rParam.sellTargetPct.value,
    takeProfitPct: rParam.takeProfitPct.value,
    timeframe: maxLen(r.timeframe, 30) || (isDayTrading ? '단타 (분봉)' : '일봉 스윙'),
    tradingStyle,
    isDayTrading,
    category: defaultCategory,
    coreLogic: maxLen(r.coreLogic, 420),
    entryConditions: sanitizeStringList(r.entryConditions, 5, 140),
    exitConditions: sanitizeStringList(r.exitConditions, 5, 140),
    avoidConditions: sanitizeStringList(r.avoidConditions, 4, 140),
    positionSizing: maxLen(r.positionSizing, 240) || (isDayTrading ? '단타 비중 5~10% 소액 분산 및 당일 전량 청산 권장' : '분할 매수 권장'),
    confidenceScore,
    missingInfo: sanitizeStringList(r.missingInfo, 6, 120),
  };

  const notes = [];
  if (ctx.hasPdfText || ctx.hasPdfBinary) {
    notes.push({ level: '확정', text: ctx.hasPdfBinary ? '첨부 PDF 원본(멀티모달)을 분석에 포함했습니다.' : '첨부 PDF 텍스트를 추출해 분석에 포함했습니다.' });
  }
  if (ctx.hasDocuments) notes.push({ level: '확정', text: '첨부 문서에서 텍스트를 추출해 분석에 포함했습니다.' });
  if (ctx.hasImages) notes.push({ level: '확정', text: '첨부 이미지를 분석에 포함했습니다.' });
  if (ctx.manualTranscript) {
    notes.push({ level: '확정', text: '사용자 직접 입력 텍스트를 기반으로 정밀 분석했습니다.' });
  } else if (ctx.hasTranscript) {
    notes.push({ level: '확정', text: `영상 자막(${ctx.captionKind === 'asr' ? '자동' : '수동'} · ${ctx.captionLang || '언어'})을 확보해 분석했습니다.` });
  } else if (ctx.transcriptSource === 'description') {
    notes.push({ level: '추정', text: '영상 자막 미확보 — 영상 설명란(제목·챕터·요약)만 참고해 추정했습니다.' });
  } else if (ctx.videoId) {
    notes.push({ level: '미확인', text: '영상 자막·설명을 확보하지 못해 제목/채널 정보만으로 추정했습니다.' });
  } else if (!ctx.hasPdfText && !ctx.hasPdfBinary && !ctx.hasDocuments && !ctx.hasImages) {
    notes.push({ level: '미확인', text: '영상 정보 없이 최소 입력만으로 추정했습니다.' });
  }
  for (const n of rawNotes) {
    if (notes.length >= 8) break;
    let level = '추정', text = '';
    if (typeof n === 'string') {
      if (n.includes('확정')) level = '확정';
      else if (n.includes('미확인')) level = '미확인';
      text = n;
    } else if (n && typeof n === 'object') {
      level = normalizeNoteLevel(n.level ?? n.status);
      text = String(n.text ?? n.message ?? n.label ?? '');
    }
    text = text.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!text) continue;
    notes.push({ level, text });
  }
  const finalEvidence = evidenceFromStrategy(r, notes, ctx.sourceText);
  if (r.conditionEvidence && typeof r.conditionEvidence === 'object') {
    Object.keys(finalEvidence).forEach((key) => { if (r.conditionEvidence[key] === false) finalEvidence[key] = false; });
  }
  strategy.conditionEvidence = finalEvidence;
  // [v22.0] 파라미터 출처 메타 + 손익비/실행적격성 진단(값은 바꾸지 않는다)
  strategy.paramMeta = Object.fromEntries(Object.entries(rParam).map(([key, v]) => [key, { origin: v.origin, rawValue: v.rawValue, clamped: Boolean(v.clamped), ...(v.quote ? { quote: v.quote } : {}) }]));
  strategy.riskCheck = assessRiskReward(strategy);
  strategy.executability = classifyExecutability(strategy);
  return { strategy, notes };
}

function inputVideoList(body) {
  const values = [];
  if (body?.url) values.push(body.url);
  if (Array.isArray(body?.urls)) values.push(...body.urls);
  else if (body?.urls) values.push(body.urls);
  return parseVideoInputs(values);
}

function emptyPdfInputs() { return { pdfText: '', pdfNames: [], pdfFiles: [] }; }
function emptyImageInputs() { return { imageFiles: [], imageNames: [] }; }
function emptyDocumentInputs() { return { documentFiles: [], documentNames: [], documentText: '' }; }

function publicUnmatched(notes) {
  return publicMemos(notes).map((note, index) => ({ ...note, reason: String(notes[index]?.reason || '').slice(0, 40), candidates: Array.isArray(notes[index]?.candidates) ? notes[index].candidates.slice(0, 20) : [] }));
}

function memoSignature(notes) { return (Array.isArray(notes) ? notes : []).map((note) => `${note.id}:${note.method || ''}:${note.text || ''}`).join('\n'); }

async function handleExtract(request, env, provider = 'gemini') {
  let body;
  try { body = await readJsonLimited(request, 24 * 1024 * 1024); } catch (e) { return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: e.message === 'payload_too_large' ? '요청 본문이 너무 큽니다(최대 10MB).' : '요청 본문이 JSON이 아닙니다.' }, e.status || 400); }
  const parsed = inputVideoList(body);
  const rawUrl = String(body?.url || '').trim();
  const manualTranscript = String(body?.manualTranscript || '').trim();
  const pdfCheck = validatePdfInputs(body);
  if (pdfCheck.error) return jsonResponse({ error: pdfCheck.error, message: pdfCheck.message }, pdfCheck.status || 400);
  const imgCheck = validateImageInputs(body);
  if (imgCheck.error) return jsonResponse({ error: imgCheck.error, message: imgCheck.message }, imgCheck.status || 400);
  const docCheck = await validateDocumentInputs(body);
  if (docCheck.error) return jsonResponse({ error: docCheck.error, message: docCheck.message }, docCheck.status || 400);
  const countError = validateAttachmentCount(pdfCheck, imgCheck, docCheck);
  if (countError) return jsonResponse({ error: countError.error, message: countError.message }, countError.status);
  const hasAttachments = Boolean(pdfCheck.pdfText || pdfCheck.pdfFiles.length || imgCheck.imageFiles.length || docCheck.documentFiles.length);
  if (!parsed.videos.length && !manualTranscript && !hasAttachments) {
    if (parsed.invalid.length) return jsonResponse({ error: 'invalid_url', message: '유효한 유튜브 영상 URL이 아닙니다.', invalid: parsed.invalid }, 400);
    return jsonResponse({ error: 'missing_input', message: '유튜브 URL, 수동 자막, 문서 파일 또는 이미지 중 하나는 필요합니다.' }, 400);
  }
  if (parsed.videos.length > 1 || (parsed.videos.length && parsed.invalid.length)) {
    return handleBatchExtract({ ...body, manualTranscript }, parsed, pdfCheck, imgCheck, docCheck, env, provider);
  }
  if (parsed.videos.length === 1) {
    const video = parsed.videos[0];
    const blocks = splitMemoBlocks(manualTranscript);
    const autoMemo = body?.memoMode !== 'selected' && (blocks.length > 1 || blocks.some((block) => block.title || block.videoId || block.videoIds?.length > 1));
    return extractSingle({ ...body, url: video.inputUrl, manualTranscript }, env, { pdfCheck, imgCheck, docCheck, video, autoMemo, overrides: body?.memoOverrides, matchedMemos: body?.memoMode === 'selected' ? publicMemos(body?.matchedMemos) : [], provider });
  }
  return extractSingle({ ...body, url: '', manualTranscript }, env, { pdfCheck, imgCheck, docCheck, invalid: parsed.invalid, provider });
}

async function handleVideoMetadata(request, env) {
  let body;
  try { body = await readJsonLimited(request, 65536); } catch (e) { return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: '영상 URL 목록을 JSON으로 보내 주세요.' }, e.status || 400); }
  const parsed = inputVideoList(body);
  if (!parsed.videos.length) return jsonResponse({ error: 'missing_input', message: '유효한 유튜브 영상 URL을 입력해 주세요.', invalid: parsed.invalid }, 400);
  const videos = await resolveVideoTitles(parsed.videos, env);
  return jsonResponse({ videos, invalid: parsed.invalid, duplicates: parsed.duplicates });
}

async function handleBatchExtract(body, parsed, pdfCheck, imgCheck, docCheck, env, provider = 'gemini') {
  const videos = await resolveVideoTitles(parsed.videos, env);
  let blocks = splitMemoBlocks(body.manualTranscript, videos);
  let matching = matchMemoBlocks(blocks, videos, body?.memoOverrides);
  const allowAttachments = videos.length === 1;
  const jobs = new Map();
  const run = async (video) => {
    const notes = matching.byVideo[video.videoId] || [];
    const options = { video, matchedMemos: notes, pdfCheck: allowAttachments ? pdfCheck : emptyPdfInputs(), imgCheck: allowAttachments ? imgCheck : emptyImageInputs(), docCheck: allowAttachments ? docCheck : emptyDocumentInputs(), memoMode: 'selected', provider };
    try {
      const response = await extractSingle({ ...body, url: video.inputUrl, manualTranscript: memoText(notes), memoMode: 'selected' }, env, options);
      const data = await response.json();
      if (data.video?.title) { video.title = data.video.title; video.author = data.video.author || video.author; }
      return { ...data, status: response.ok ? 'success' : 'error', ok: response.ok, video: { ...video, ...(data.video || {}) }, matchedMemos: publicMemos(notes) };
    } catch (e) {
      return { status: 'error', ok: false, error: 'internal_error', message: String(e?.message || e).slice(0, 300), video, matchedMemos: publicMemos(notes) };
    }
  };
  for (const video of videos) {
    const notes = matching.byVideo[video.videoId] || [];
    jobs.set(video.videoId, { result: await run(video), signature: memoSignature(notes) });
  }
  blocks = splitMemoBlocks(body.manualTranscript, videos);
  matching = matchMemoBlocks(blocks, videos, body?.memoOverrides);
  for (const video of videos) {
    const previous = jobs.get(video.videoId);
    const notes = matching.byVideo[video.videoId] || [];
    if (previous.result.ok && memoSignature(notes) !== previous.signature) jobs.set(video.videoId, { result: await run(video), signature: memoSignature(notes) });
  }
  const results = videos.map((video) => jobs.get(video.videoId).result);
  parsed.invalid.forEach((entry) => results.push({ status: 'error', ok: false, error: 'invalid_url', message: entry.message, input: entry.input, video: { title: '', url: entry.input, videoId: null } }));
  const succeeded = results.filter((result) => result.ok).length;
  const attachmentsSkipped = !allowAttachments && Boolean(pdfCheck.pdfText || pdfCheck.pdfFiles.length || imgCheck.imageFiles.length || docCheck.documentFiles.length);
  return jsonResponse({
    batch: true,
    results,
    duplicates: parsed.duplicates,
    invalid: parsed.invalid,
    unmatchedMemos: publicUnmatched(matching.unmatched),
    attachmentsSkipped,
    summary: { total: results.length, succeeded, failed: results.length - succeeded, duplicates: parsed.duplicates.length, invalid: parsed.invalid.length, unmatchedMemos: matching.unmatched.length },
  });
}

async function extractSingle(body, env, options = {}) {
  const startedAt = Date.now();
  const TOTAL_BUDGET_MS = 23000;
  const url = String(body?.url || '').trim();
  let manualTranscript = String(body?.manualTranscript || '').trim();
  const pdfCheck = options.pdfCheck || validatePdfInputs(body);
  const imgCheck = options.imgCheck || validateImageInputs(body);
  const docCheck = options.docCheck || await validateDocumentInputs(body);
  if (pdfCheck.error) return jsonResponse({ error: pdfCheck.error, message: pdfCheck.message }, pdfCheck.status || 400);
  if (imgCheck.error) return jsonResponse({ error: imgCheck.error, message: imgCheck.message }, imgCheck.status || 400);
  if (docCheck.error) return jsonResponse({ error: docCheck.error, message: docCheck.message }, docCheck.status || 400);
  const countError = validateAttachmentCount(pdfCheck, imgCheck, docCheck);
  if (countError) return jsonResponse({ error: countError.error, message: countError.message }, countError.status);
  const provider = options.provider === 'arena' ? 'arena' : 'gemini';
  const { pdfText, pdfNames, pdfFiles } = pdfCheck;
  const { imageFiles, imageNames } = imgCheck;
  const { documentText, documentNames } = docCheck;
  const hasPdfText = Boolean(pdfText);
  const hasPdfBinary = pdfFiles.length > 0;
  const hasImages = imageFiles.length > 0;
  const hasDocuments = docCheck.documentFiles.length > 0;
  if (!url && !manualTranscript && !hasPdfText && !hasPdfBinary && !hasImages && !hasDocuments) {
    return jsonResponse({ error: 'missing_input', message: '유튜브 URL, 수동 자막, 문서 파일 또는 이미지 중 하나는 필요합니다.' }, 400);
  }
  if (provider === 'arena') {
    if (!hasArenaKey(env)) return jsonResponse({ error: 'missing_arena_key', message: 'ARENA_API_KEY Secret이 설정되지 않았습니다.' }, 503);
    if (pdfFiles.length > 0) return jsonResponse({ error: 'arena_pdf_unsupported', message: 'Arena 테스트 경로는 PDF 바이너리 직접 첨부를 지원하지 않습니다. 텍스트 추출 결과나 수동 메모로 시도해 주세요.' }, 400);
  } else if (!env.GEMINI_API_KEY) return jsonResponse({ error: 'missing_gemini_key', message: 'GEMINI_API_KEY Secret이 설정되지 않았습니다.' }, 503);

  const videoId = parseYouTubeId(url);
  const meta = videoId ? await fetchYouTubeMeta(videoId, env) : {
    title: '', author: '', description: '', hasTranscript: false, transcriptSource: 'none',
    transcript: '', captionLang: '', captionKind: '', thumbnailUrl: '', watchStatus: null, metaSource: 'none',
  };
  if (options.video?.title && !meta.title) meta.title = options.video.title;
  if (options.video?.author && !meta.author) meta.author = options.video.author;
  if (options.video?.thumbnailUrl && !meta.thumbnailUrl) meta.thumbnailUrl = options.video.thumbnailUrl;
  if (videoId && !meta.title && !meta.description && !meta.hasTranscript && (meta.watchStatus === 404 || meta.watchStatus === 410) && !manualTranscript && !hasPdfText && !hasPdfBinary && !hasImages && !hasDocuments) {
    return jsonResponse({ error: 'video_unavailable', message: '영상을 찾을 수 없거나 비공개·삭제된 영상입니다. URL을 확인해 주세요.', video: { title: '', url: `https://www.youtube.com/watch?v=${videoId}`, inputUrl: options.video?.inputUrl || url, videoId } }, 404);
  }

  let matchedMemos = Array.isArray(options.matchedMemos) ? options.matchedMemos : [];
  let unmatchedMemos = [];
  if (options.autoMemo && videoId) {
    const blocks = splitMemoBlocks(manualTranscript, [{ videoId, title: meta.title }]);
    const matching = matchMemoBlocks(blocks, [{ videoId, title: meta.title }], options.overrides);
    matchedMemos = matching.byVideo[videoId] || [];
    unmatchedMemos = matching.unmatched;
    manualTranscript = memoText(matchedMemos);
  } else if (body?.memoMode === 'selected' && !matchedMemos.length && manualTranscript) {
    matchedMemos = splitMemoBlocks(manualTranscript).map((block) => ({ ...block, method: 'manual' }));
  } else if (manualTranscript && videoId && !matchedMemos.length) {
    matchedMemos = splitMemoBlocks(manualTranscript).map((block) => ({ ...block, method: 'single' }));
  }

  const learning = await loadLearningContext(env, videoId, meta.author);
  const evoState = await loadEvolutionState(env);
  const activeVerEntry = getActiveVersionEntry(evoState.registry);
  learning.activePromptVersion = evoState.registry.activePromptVersion;
  learning.activeRules = activeVerEntry && Array.isArray(activeVerEntry.rules) ? activeVerEntry.rules : [];

  const video = {
    title: meta.title,
    author: meta.author,
    url: videoId ? `https://www.youtube.com/watch?v=${videoId}` : (url || ''),
    inputUrl: options.video?.inputUrl || (videoId ? url : ''),
    videoId: videoId || null,
    thumbnailUrl: meta.thumbnailUrl || null,
    hasTranscript: Boolean(meta.hasTranscript),
    transcriptSource: manualTranscript ? 'manual' : meta.transcriptSource,
    captionLang: meta.captionLang || null,
    captionKind: meta.captionKind || null,
    hasDescription: Boolean(meta.description),
    metaSource: meta.metaSource,
    watchStatus: meta.watchStatus,
  };

  // Pass 1: 추출
  const pass1Prompt = buildPrompt({
    video: { ...video, description: meta.description, transcript: meta.transcript, pdfText, pdfNames, hasPdfBinary, imageNames, hasImages, documentText, documentNames, hasDocuments },
    manualTranscript,
    learning,
  });

  let rawText = '', usedModel = '', errors = [];
  const candidateModels = provider === 'arena' ? [arenaModel(env)] : MODELS;
  // [v22.1] 메타데이터 수집에 쓴 시간도 차감해 Pass 1 시도마다 남은 전체 예산(23초) 안에서 타임아웃을 잡는다.
  const PASS1_RESERVE_MS = 2500;
  const remainingForPass1 = () => TOTAL_BUDGET_MS - (Date.now() - startedAt) - PASS1_RESERVE_MS;
  for (const model of candidateModels) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const callBudget = remainingForPass1();
      if (callBudget < 4000) { errors.push(`${model}#${attempt}: budget_exhausted`); break; }
      const callTimeout = Math.min(20000, callBudget);
      try {
        const pdfParts = provider === 'arena' ? [] : pdfFiles.map((pf) => ({ inlineData: { mimeType: 'application/pdf', data: pf.base64 } }));
        const imgParts = imageFiles.map((im) => ({ inlineData: { mimeType: im.mimeType, data: im.base64 } }));
        const mediaParts = pdfParts.concat(imgParts);
        rawText = provider === 'arena'
          ? await callArena(model, pass1Prompt, callTimeout, mediaParts, env)
          : await callGemini(model, env.GEMINI_API_KEY, pass1Prompt, callTimeout, mediaParts, env);
        usedModel = model;
        break;
      } catch (e) {
        errors.push(`${model}#${attempt}: ${e.message}`);
        const retryable = e.status === 503 || e.status === 429 || e.status === 500;
        if (!retryable || attempt === 2) break;
        await new Promise((r) => setTimeout(r, 350));
      }
    }
    if (rawText) break;
  }
  if (!rawText) {
    const joined = errors.join(' | ');
    let reason = 'upstream_error';
    let lastStatus = null;
    if (/HTTP 429|RESOURCE_EXHAUSTED|quota/i.test(joined)) { reason = 'quota_exceeded_429'; lastStatus = 429; }
    else if (/HTTP 401|HTTP 403|API_KEY_INVALID|PERMISSION_DENIED/i.test(joined)) { reason = 'invalid_api_key_403'; lastStatus = 403; }
    else if (/User location is not supported|FAILED_PRECONDITION/i.test(joined)) { reason = 'region_blocked_400'; lastStatus = 400; }
    else if (/HTTP 404|NOT_FOUND/i.test(joined)) { reason = 'model_not_found_404'; lastStatus = 404; }
    else if (/HTTP 400|INVALID_ARGUMENT/i.test(joined)) { reason = 'bad_request_400'; lastStatus = 400; }
    else if (/AbortError|timeout|timed out/i.test(joined)) { reason = 'timeout'; lastStatus = 504; }
    else if (/HTTP 5\d\d/i.test(joined)) { reason = 'upstream_5xx'; lastStatus = 503; }
    if (/HTTP 402|out_of_credits|insufficient_credits|paid_credits_required/i.test(joined)) { reason = 'arena_credits_exhausted'; lastStatus = 402; }
    else if (/HTTP 401|missing_or_invalid_bearer_token|invalid_or_inactive_api_key/i.test(joined)) { reason = 'invalid_api_key_403'; lastStatus = 401; }
    const suggestionMap = {
      arena_credits_exhausted: 'Arena API 무료/선불 크레딧이 부족합니다(402). 크레딧을 충전하거나 기본 Gemini 경로를 이용해 주세요.',
      quota_exceeded_429: 'Gemini API 호출 한도(429)에 도달했습니다. 잠시 후 다시 시도하거나 키 할당량을 확인해 주세요.',
      invalid_api_key_403: 'Worker의 GEMINI_API_KEY 설정 또는 권한을 확인해 주세요.',
      region_blocked_400: 'Cloudflare 일시적 리전 경유 제한이 감지되었습니다. 잠시 후 다시 시도해 주세요.',
      model_not_found_404: '사용 중인 Gemini 모델명이 유효하지 않습니다. Worker를 최신 버전으로 재배포해 주세요.',
      bad_request_400: hasPdfBinary ? 'PDF 바이너리 요청이 거부되었습니다. 텍스트 추출(PDF.js) 결과나 수동 메모로 다시 시도해 주세요.' : '요청 형식이 거부되었습니다. 입력 내용을 줄이거나 수동 메모로 다시 시도해 주세요.',
      timeout: '분석 제한 시간을 초과했습니다. 긴 텍스트·대용량 PDF는 핵심 페이지만 나누어 시도해 주세요.',
      upstream_5xx: 'Gemini 서버 일시 장애입니다. 잠시 후 다시 시도해 주세요.',
      upstream_error: 'Gemini API 응답을 받지 못했습니다. 잠시 후 다시 시도해 주세요.',
    };
    return jsonResponse({
      error: provider === 'arena' ? 'arena_failed' : 'gemini_failed',
      provider,
      reason,
      lastStatus,
      hasPdfBinary,
      message: suggestionMap[reason] || 'Gemini API 호출에 실패했습니다.',
      details: errors.map((e) => e.slice(0, 200)),
      video,
    }, 502);
  }

  let parsed = parseJsonLoose(rawText);
  if (!parsed) {
    await recordEvolutionAfterRun(env, { qualityReport: null, strategy: null, ctx: { hasTranscript: meta.hasTranscript, manualTranscript: Boolean(manualTranscript) }, parseFailed: true, usedFallback: false });
    return jsonResponse({ error: 'parse_failed', message: provider === 'arena' ? 'Arena 응답을 JSON으로 해석하지 못했습니다.' : 'Gemini 응답을 JSON으로 해석하지 못했습니다.', raw: rawText.slice(0, 500), video }, 502);
  }

  const ctx = {
    manualTranscript: Boolean(manualTranscript),
    hasTranscript: meta.hasTranscript,
    hasPdfText,
    hasPdfBinary,
    hasDocuments,
    hasImages,
    transcriptSource: meta.transcriptSource,
    captionLang: meta.captionLang,
    captionKind: meta.captionKind,
    videoId: videoId || '',
    // [v22.1] 프롬프트에 실제로 전달한 샘플(자막·PDF·문서)이 인용 검증에서 잘려 빠지지 않도록 상한을 넓힌다.
    sourceText: [manualTranscript, meta.description, meta.transcript, pdfText, documentText].filter(Boolean).join('\n').slice(0, 120000),
  };

  let { strategy, notes } = sanitizeStrategy(parsed, ctx);
  let qualityAudit;

  // Pass 2: 자체 검수·보강 (v22.0 — 응답 직렬화용 1000ms를 예약하고 타임아웃을 9000ms로 제한한다.
  // 기존 Math.min(12000, remainingMs)는 남은 예산을 전부 소진해 응답 여유를 남기지 않았다.)
  const remainingMs = TOTAL_BUDGET_MS - (Date.now() - startedAt);
  const hasReviewableSource = Boolean(ctx.hasTranscript || ctx.manualTranscript || ctx.hasPdfText || ctx.hasDocuments || (meta.description && meta.description.length > 80));
  const pass2Budget = computePass2Budget(remainingMs);
  const canRunLlmPass2 = hasReviewableSource && pass2Budget.mode === 'full';
  let reviewStatus = hasReviewableSource ? 'skipped_budget' : 'local';
  const pass2StartedAt = Date.now();
  let pass2ElapsedMs = 0;

  if (canRunLlmPass2) {
    reviewStatus = 'pending';
    try {
      const auditPrompt = buildAuditPrompt({
        pass1: { ...strategy, notes },
        video: { ...video, description: meta.description, transcript: meta.transcript, pdfText, documentText },
        manualTranscript,
      });
      const pass2Raw = provider === 'arena'
        ? await callArena(usedModel || arenaModel(env), auditPrompt, pass2Budget.timeoutMs, [], env)
        : await callGemini(usedModel || PRIMARY_MODEL, env.GEMINI_API_KEY, auditPrompt, pass2Budget.timeoutMs, [], env);
      pass2ElapsedMs = Date.now() - pass2StartedAt;
      const pass2Parsed = parseJsonLoose(pass2Raw);
      const refinedRaw = pass2Parsed && pass2Parsed.refinedStrategy;
      const validRefined = Boolean(refinedRaw && typeof refinedRaw === 'object' && !Array.isArray(refinedRaw)
        && typeof refinedRaw.name === 'string' && refinedRaw.name.trim()
        && (Array.isArray(refinedRaw.entryConditions) || Array.isArray(refinedRaw.exitConditions) || typeof refinedRaw.summary === 'string'));
      // [v22.1] 잘린 JSON·빈 객체를 '검수 완료'로 표시하지 않는다 — catch의 로컬 검수 경로로 보낸다.
      if (!validRefined) throw new Error('pass2_invalid_response');
      {
        const refined = sanitizeStrategy(refinedRaw, ctx);
        // [v22.0] Pass 2가 Pass 1의 보정값(기본값·클램프)을 그대로 돌려준 경우 출처를 승계한다.
        // (그대로 두면 기본값으로 채워진 손절·익절이 LLM 값(llm)으로 둔갑해 실행 가능으로 오분류된다.)
        const prevMeta = strategy.paramMeta && typeof strategy.paramMeta === 'object' ? strategy.paramMeta : {};
        const nextMeta = { ...(refined.strategy.paramMeta && typeof refined.strategy.paramMeta === 'object' ? refined.strategy.paramMeta : {}) };
        for (const key of Object.keys(prevMeta)) {
          const prev = prevMeta[key], next = nextMeta[key];
          if (!prev || !next) continue;
          if ((prev.origin === 'default' || prev.origin === 'clamped') && next.origin !== 'source'
            && Math.abs(Number(refined.strategy[key]) - Number(strategy[key])) < 1e-9) {
            nextMeta[key] = { ...next, origin: prev.origin, clamped: Boolean(prev.clamped) };
          }
        }
        refined.strategy.paramMeta = nextMeta;
        refined.strategy.riskCheck = assessRiskReward(refined.strategy);
        refined.strategy.executability = classifyExecutability(refined.strategy);
        strategy = refined.strategy;
        notes = refined.notes;
      }
      const qa = pass2Parsed && pass2Parsed.qualityAudit && typeof pass2Parsed.qualityAudit === 'object' ? pass2Parsed.qualityAudit : {};
      qualityAudit = {
        mode: 'llm',
        checkedItems: sanitizeStringList(qa.checkedItems, 5, 120),
        downgradedClaims: sanitizeStringList(qa.downgradedClaims, 4, 120),
        filledGaps: sanitizeStringList(qa.filledGaps, 4, 120),
        refinementNotes: sanitizeStringList(qa.refinementNotes, 3, 140),
      };
      reviewStatus = 'done';
    } catch (e) {
      pass2ElapsedMs = Date.now() - pass2StartedAt;
      // Pass 2 실패·타임아웃 시에도 Pass 1 결과(strategy/notes)는 그대로 보존한다.
      qualityAudit = runLocalAudit(strategy, notes, ctx);
      reviewStatus = /AbortError|timeout|timed out|HTTP 504/i.test(String(e?.message || e)) ? 'timeout' : 'failed';
      qualityAudit.pass1Preserved = true;
    }
  } else {
    qualityAudit = runLocalAudit(strategy, notes, ctx);
  }
  qualityAudit.reviewStatus = reviewStatus;
  qualityAudit.pass2Budget = { mode: pass2Budget.mode, timeoutMs: pass2Budget.timeoutMs, remainingMs: Math.max(0, Math.round(remainingMs)), elapsedMs: pass2ElapsedMs }; 

  // 이전 캐시 비교 (신뢰도 개선 폭 & 업그레이드 여부)
  const prevConfidence = learning.videoCache && Number.isFinite(Number(learning.videoCache.confidenceScore))
    ? Number(learning.videoCache.confidenceScore)
    : null;
  const confidenceDelta = prevConfidence !== null ? Math.round(strategy.confidenceScore - prevConfidence) : null;
  const upgradedFromVersion = learning.videoCache && learning.videoCache.version ? String(learning.videoCache.version) : null;

  // 학습 데이터 자동 저장 (실패해도 응답은 정상 반환)
  const savedToKv = await saveLearningUpdate(env, {
    videoId: videoId || '',
    author: meta.author,
    strategy,
    hasTranscript: Boolean(ctx.hasTranscript || ctx.manualTranscript),
    qualityAudit,
  });

  const qualityReport = evaluateStrategyQuality(strategy, notes, ctx, learning.channelProfile);
  const evoResult = await recordEvolutionAfterRun(env, {
    qualityReport,
    strategy,
    ctx,
    parseFailed: false,
    usedFallback: qualityAudit?.mode === 'local',
  });

  const sourceBreakdown = {
    hasYoutube: Boolean(videoId || meta.hasTranscript || meta.description || manualTranscript),
    hasPdfText,
    hasPdfBinary,
    pdfNames,
    hasDocuments,
    documentNames,
    hasImages,
    imageNames,
    conflicts: sanitizeStringList(parsed.conflicts, 5, 140),
  };
  if (videoId) {
    strategy.sourceUrl = video.inputUrl || video.url;
    strategy.sourceVideoTitle = video.title || '';
  }
  if (matchedMemos.length) strategy.matchedMemos = publicMemos(matchedMemos);

  return jsonResponse({
    version: VERSION,
    provider,
    sourceBreakdown,
    activePromptVersion: evoResult.activePromptVersion,
    autoRolledBack: evoResult.autoRolledBack,
    rolledBackTo: evoResult.rolledBackTo || null,
    qualityReport,
    reviewStatus,
    strategy,
    analysis_status: { notes },
    qualityAudit,
    confidenceDelta,
    prevConfidence,
    upgradedFromVersion,
    learning: {
      hasLearningKv: learning.hasLearningKv,
      appliedLessonsCount: learning.lessons.length,
      usedChannelProfile: Boolean(learning.channelProfile),
      savedToKv,
    },
    video,
    matchedMemos: publicMemos(matchedMemos),
    unmatchedMemos: publicUnmatched(unmatchedMemos),
    invalid: options.invalid || [],
    model: usedModel,
    extractedAt: new Date().toISOString(),
  });
}

async function handleFeedback(request, env) {
  let body;
  try { body = await readJsonLimited(request, 32768); } catch (e) { return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: e.message === 'payload_too_large' ? '요청 본문이 너무 큽니다(최대 32KB).' : '요청 본문이 JSON이 아닙니다.' }, e.status || 400); }
  const correction = String(body?.correction || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!correction) {
    return jsonResponse({ error: 'missing_correction', message: '교정 내용(correction)을 입력해 주세요.' }, 400);
  }
  const url = String(body?.url || '').trim();
  const videoId = String(body?.videoId || parseYouTubeId(url) || '').trim();
  const channel = String(body?.channel || '').trim().slice(0, 120);
  const correctedFields = body?.correctedFields && typeof body.correctedFields === 'object' ? body.correctedFields : null;

  if (!hasKv(env)) {
    return jsonResponse({
      ok: true,
      storedInKv: false,
      message: 'LEARNING_KV가 바인딩되지 않아 임시 확인만 완료했습니다. wrangler.toml에 LEARNING_KV를 연결하면 다음 분석부터 자동 반영됩니다.',
      correction,
    });
  }

  const kv = env.LEARNING_KV;
  const lessonLine = channel ? `[교정·${channel}] ${correction}` : `[교정] ${correction}`;
  const prevLessons = await kvGetJson(kv, 'global_lessons', []);
  const nextLessons = mergeLessons(prevLessons, [lessonLine], MAX_LESSONS);
  await kvPutJson(kv, 'global_lessons', nextLessons);

  const authorKey = normalizeAuthorKey(channel);
  if (authorKey) {
    const prevProf = (await kvGetJson(kv, `channel_profile:${authorKey}`, null)) || {
      author: channel,
      runs: 0,
      avgConfidence: 0,
      timeframes: {},
      maRules: {},
      notes: [],
      lastRunAt: '',
    };
    const nextNotes = mergeLessons(prevProf.notes || [], [correction], 6);
    await kvPutJson(kv, `channel_profile:${authorKey}`, {
      ...prevProf,
      author: channel || prevProf.author,
      notes: nextNotes,
      lastRunAt: new Date().toISOString(),
    });
  }

  const fbCandidates = await kvGetJson(kv, 'rule_candidates', []);
  const cList = Array.isArray(fbCandidates) ? fbCandidates : [];
  const pat = correction.slice(0, 80);
  const existingCand = cList.find((c) => c && c.pattern === pat);
  if (existingCand) {
    existingCand.count = (Number(existingCand.count) || 0) + 1;
    existingCand.updatedAt = new Date().toISOString();
  } else {
    cList.unshift({
      id: `rc_fb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      pattern: pat,
      count: 2, // 사용자 직접 교정은 즉시 후보 승격 가능
      ruleText: channel ? `[${channel}] ${correction}` : correction,
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }
  await kvPutJson(kv, 'rule_candidates', cList.slice(0, MAX_CANDIDATES));

  return jsonResponse({
    ok: true,
    storedInKv: true,
    videoId: videoId || null,
    channel: channel || null,
    appliedLessonsCount: nextLessons.length,
    message: '교정 내용이 누적 학습 교훈에 저장됐습니다. 다음 전략 분석부터 자동 반영됩니다.',
    hasCorrectedFields: Boolean(correctedFields),
  });
}

async function handleLearningStats(env) {
  if (!hasKv(env)) {
    return jsonResponse({
      version: VERSION,
      hasLearningKv: false,
      totalRuns: 0,
      avgConfidence: 0,
      transcriptRate: 0,
      topMissingItems: [],
      activeLessons: [],
      lastRunAt: null,
    });
  }
  const kv = env.LEARNING_KV;
  const [stats, lessons] = await Promise.all([
    kvGetJson(kv, 'stats', {}),
    kvGetJson(kv, 'global_lessons', []),
  ]);
  const missingCounts = stats && stats.missingCounts && typeof stats.missingCounts === 'object' ? stats.missingCounts : {};
  const topMissingItems = Object.entries(missingCounts)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 5)
    .map(([item, count]) => ({ item, count: Number(count) || 0 }));

  return jsonResponse({
    version: VERSION,
    hasLearningKv: true,
    totalRuns: Number(stats?.totalRuns) || 0,
    avgConfidence: Number(stats?.avgConfidence) || 0,
    transcriptRate: Number(stats?.transcriptRate) || 0,
    topMissingItems,
    activeLessons: Array.isArray(lessons) ? lessons.slice(0, MAX_LESSONS) : [],
    lastRunAt: stats?.lastRunAt || null,
  });
}



// ── v6.0 자체 성장형 엔진 (Quality Scoreboard + Evolution Registry + Auto-Rollback) ──
const MAX_GOLDEN_CASES = 20;
const MAX_CANDIDATES = 20;
const ROLLBACK_SCORE_DROP = 5;

function defaultEvolutionRegistry() {
  return {
    activePromptVersion: 'p1',
    history: [
      {
        version: 'p1',
        rules: ['원문 근거 없는 수치는 확정 표기 금지', '진입/청산/손절/익절 및 분할 비중을 구체적으로 구분'],
        avgScore: 0,
        sampleCount: 0,
        createdAt: new Date().toISOString(),
        status: 'active',
      },
    ],
  };
}

function defaultStabilityLog() {
  return {
    totalAttempts: 0,
    parseFailures: 0,
    fallbackCount: 0,
    transcriptHits: 0,
    autoRollbacks: [],
    recentEvents: [],
  };
}

function evaluateStrategyQuality(strategy, notes, ctx, channelProfile) {
  const s = strategy && typeof strategy === 'object' ? strategy : {};
  const nList = Array.isArray(notes) ? notes : [];
  const weakPoints = [];
  const hasRich = Boolean(ctx?.hasTranscript || ctx?.manualTranscript || ctx?.hasPdfText || ctx?.hasPdfBinary || ctx?.hasDocuments || ctx?.hasImages);
  const hasDesc = ctx?.transcriptSource === 'description';

  // 1. 근거 명확성 (0..25)
  let evidenceClarity = hasRich ? 25 : (hasDesc ? 14 : 4);
  if (!hasRich) weakPoints.push(hasDesc ? '자막 미확보(설명란 기반)' : '자막·설명 미확보');

  // 2. 반-환각 준수 (0..25)
  let antiHallucination = 25;
  if (!hasRich) {
    const badConfirmed = nList.filter((n) => n && n.level === '확정' && !String(n.text || '').includes('사용자 직접 입력') && !String(n.text || '').includes('영상 자막')).length;
    if (badConfirmed > 0) {
      antiHallucination = Math.max(0, 25 - badConfirmed * 8);
      weakPoints.push('근거 부족 상태에서 확정 표기 감지');
    }
    if (Number(s.confidenceScore) > 70) {
      antiHallucination = Math.max(0, antiHallucination - 5);
      weakPoints.push('원문 부족 대비 신뢰도 과대 추정');
    }
  }

  // 3. 규칙 구체성 (0..25)
  let ruleSpecificity = 0;
  if (Array.isArray(s.entryConditions) && s.entryConditions.length >= 2) ruleSpecificity += 5;
  else weakPoints.push('진입 조건 2개 미만');
  if (Array.isArray(s.exitConditions) && s.exitConditions.length >= 2) ruleSpecificity += 5;
  else weakPoints.push('청산/손절 조건 2개 미만');
  if (Array.isArray(s.avoidConditions) && s.avoidConditions.length >= 1) ruleSpecificity += 5;
  else weakPoints.push('진입 금지/주의 조건 누락');
  if (String(s.positionSizing || '').trim().length >= 5) ruleSpecificity += 5;
  else weakPoints.push('분할 매수/비중 관리 누락');
  if (String(s.coreLogic || '').trim().length >= 10) ruleSpecificity += 5;
  else weakPoints.push('핵심 원리 설명 부족');

  // 4. 수치 안전성 (0..15)
  let numericSafety = 15;
  const numsValid = [s.rsiMin, s.rsiMax, s.volumeRatio, s.buyBandPct, s.stopLossPct, s.sellTargetPct, s.takeProfitPct].every((v) => Number.isFinite(Number(v)));
  if (!numsValid) { numericSafety -= 8; weakPoints.push('비정상 수치(NaN/Infinity) 감지'); }
  if (!(Number(s.rsiMin) < Number(s.rsiMax))) { numericSafety -= 4; weakPoints.push('RSI 최소≥최대 역전'); }
  if (!(Number(s.stopLossPct) > 0 && Number(s.buyBandPct) > 0)) { numericSafety -= 4; weakPoints.push('손절/매수밴드 0 이하'); }
  if (Number(s.sellTargetPct) > Number(s.takeProfitPct)) { numericSafety -= 3; weakPoints.push('1차 매도>최종 익절 역전'); }
  numericSafety = Math.max(0, numericSafety);

  // 5. 채널 일관성 (0..10)
  let channelConsistency = 6;
  if (channelProfile && typeof channelProfile === 'object' && channelProfile.runs >= 1) {
    let matches = 0;
    if (channelProfile.primaryTimeframe && s.timeframe === channelProfile.primaryTimeframe) matches++;
    if (channelProfile.primaryMaRule && s.maRule === channelProfile.primaryMaRule) matches++;
    channelConsistency = matches === 2 ? 10 : (matches === 1 ? 8 : 5);
  }

  const totalScore = Math.min(100, Math.max(0, evidenceClarity + antiHallucination + ruleSpecificity + numericSafety + channelConsistency));
  const suggestedRulePatch = weakPoints.length
    ? `다음 분석에서 보완 필수: ${weakPoints.slice(0, 2).join(', ')}`
    : '';

  return {
    totalScore,
    breakdown: {
      evidenceClarity,
      antiHallucination,
      ruleSpecificity,
      numericSafety,
      channelConsistency,
    },
    weakPoints,
    suggestedRulePatch,
    // [v22.0] 기존 점수 계산은 그대로 두고, 손익비·실행적격성진단을 하위 호환 선택 필드로 덧붙인다.
    riskCheck: s.riskCheck && typeof s.riskCheck === 'object' ? s.riskCheck : assessRiskReward(s),
    executability: s.executability && typeof s.executability === 'object' ? s.executability : classifyExecutability(s),
    evaluatedAt: new Date().toISOString(),
  };
}

async function loadEvolutionState(env) {
  if (!hasKv(env)) {
    return {
      hasLearningKv: false,
      registry: defaultEvolutionRegistry(),
      candidates: [],
      goldenCases: [],
      stabilityLog: defaultStabilityLog(),
    };
  }
  const kv = env.LEARNING_KV;
  const [registry, candidates, goldenCases, stabilityLog] = await Promise.all([
    kvGetJson(kv, 'evolution_registry', null),
    kvGetJson(kv, 'rule_candidates', []),
    kvGetJson(kv, 'golden_cases', []),
    kvGetJson(kv, 'stability_log', null),
  ]);
  return {
    hasLearningKv: true,
    registry: registry && Array.isArray(registry.history) && registry.history.length ? registry : defaultEvolutionRegistry(),
    candidates: Array.isArray(candidates) ? candidates : [],
    goldenCases: Array.isArray(goldenCases) ? goldenCases : [],
    stabilityLog: stabilityLog && typeof stabilityLog === 'object' ? { ...defaultStabilityLog(), ...stabilityLog } : defaultStabilityLog(),
  };
}

function getActiveVersionEntry(registry) {
  const hist = Array.isArray(registry?.history) ? registry.history : [];
  return hist.find((h) => h.version === registry.activePromptVersion) || hist.find((h) => h.status === 'active') || hist[0];
}

async function recordEvolutionAfterRun(env, { qualityReport, strategy, ctx, parseFailed, usedFallback }) {
  if (!hasKv(env)) return { autoRolledBack: false, activePromptVersion: 'p1', candidatesCreated: 0 };
  const kv = env.LEARNING_KV;
  const now = new Date().toISOString();
  const state = await loadEvolutionState(env);
  const registry = state.registry;
  const stability = state.stabilityLog;
  const candidates = state.candidates;
  const golden = state.goldenCases;

  stability.totalAttempts = (Number(stability.totalAttempts) || 0) + 1;
  if (parseFailed) stability.parseFailures = (Number(stability.parseFailures) || 0) + 1;
  if (usedFallback) stability.fallbackCount = (Number(stability.fallbackCount) || 0) + 1;
  if (ctx?.hasTranscript || ctx?.manualTranscript) stability.transcriptHits = (Number(stability.transcriptHits) || 0) + 1;

  // Update active version rolling average score
  const activeEntry = getActiveVersionEntry(registry);
  let autoRolledBack = false;
  let rolledBackTo = null;
  if (activeEntry && qualityReport && !parseFailed) {
    const prevN = Number(activeEntry.sampleCount) || 0;
    const prevAvg = Number(activeEntry.avgScore) || 0;
    activeEntry.sampleCount = prevN + 1;
    activeEntry.avgScore = round1(((prevAvg * prevN) + Number(qualityReport.totalScore || 0)) / (prevN + 1));
  }

  // Auto-rollback check: if non-baseline version has >=2 samples and avgScore drops >=5 below previous stable version
  if (activeEntry && registry.history.length >= 2 && activeEntry.version !== 'p1') {
    const prevStable = [...registry.history].reverse().find((h) => h.version !== activeEntry.version && h.status !== 'rolled_back' && Number(h.sampleCount) >= 1);
    const shouldRollbackByScore = prevStable && Number(activeEntry.sampleCount) >= 2 && (Number(activeEntry.avgScore) <= Number(prevStable.avgScore) - ROLLBACK_SCORE_DROP);
    const shouldRollbackByParse = Boolean(parseFailed && activeEntry.sampleCount >= 1);
    if ((shouldRollbackByScore || shouldRollbackByParse) && prevStable) {
      activeEntry.status = 'rolled_back';
      prevStable.status = 'active';
      registry.activePromptVersion = prevStable.version;
      autoRolledBack = true;
      rolledBackTo = prevStable.version;
      stability.autoRollbacks = [
        { from: activeEntry.version, to: prevStable.version, reason: shouldRollbackByParse ? 'parse_failure' : 'score_drop', at: now },
        ...(Array.isArray(stability.autoRollbacks) ? stability.autoRollbacks : []),
      ].slice(0, 10);
    }
  }

  // Rule candidate generation (weakPoints/missingInfo >= 2 occurrences)
  let candidatesCreated = 0;
  const patterns = [
    ...(Array.isArray(qualityReport?.weakPoints) ? qualityReport.weakPoints : []),
    ...(Array.isArray(strategy?.missingInfo) ? strategy.missingInfo : []),
  ];
  for (const rawP of patterns) {
    const pat = String(rawP || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!pat) continue;
    let found = candidates.find((c) => c && c.pattern === pat);
    if (found) {
      found.count = (Number(found.count) || 0) + 1;
      found.updatedAt = now;
    } else {
      found = {
        id: `rc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        pattern: pat,
        count: 1,
        ruleText: `반복 약점 보완: ‘${pat}’ 항목을 원문 근거 기준으로 명확히 점검·기재하세요.`,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      };
      candidates.unshift(found);
      candidatesCreated++;
    }
  }
  const trimmedCandidates = candidates.slice(0, MAX_CANDIDATES);

  // Golden case accumulation (totalScore >= 80, no secrets/PII)
  if (qualityReport && Number(qualityReport.totalScore) >= 80 && strategy) {
    golden.unshift({
      id: `gc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      strategyName: String(strategy.name || '').slice(0, 60),
      timeframe: String(strategy.timeframe || '').slice(0, 30),
      maRule: String(strategy.maRule || 'PRICE_NEAR_MA20'),
      rsiMin: Number(strategy.rsiMin) || 40,
      rsiMax: Number(strategy.rsiMax) || 62,
      volumeRatio: Number(strategy.volumeRatio) || 1.2,
      buyBandPct: Number(strategy.buyBandPct) || 1.5,
      stopLossPct: Number(strategy.stopLossPct) || 4.5,
      sellTargetPct: Number(strategy.sellTargetPct) || 8.5,
      takeProfitPct: Number(strategy.takeProfitPct) || 16,
      entryConditions: Array.isArray(strategy.entryConditions) ? strategy.entryConditions.slice(0, 5) : [],
      exitConditions: Array.isArray(strategy.exitConditions) ? strategy.exitConditions.slice(0, 5) : [],
      avoidConditions: Array.isArray(strategy.avoidConditions) ? strategy.avoidConditions.slice(0, 4) : [],
      positionSizing: String(strategy.positionSizing || '').slice(0, 200),
      coreLogic: String(strategy.coreLogic || '').slice(0, 300),
      score: Number(qualityReport.totalScore),
      sourceType: ctx?.manualTranscript ? 'manual' : (ctx?.hasTranscript ? 'caption' : 'description'),
      createdAt: now,
    });
  }
  const trimmedGolden = golden.slice(0, MAX_GOLDEN_CASES);

  stability.recentEvents = [
    { at: now, version: registry.activePromptVersion, score: qualityReport?.totalScore ?? null, autoRolledBack, parseFailed: Boolean(parseFailed) },
    ...(Array.isArray(stability.recentEvents) ? stability.recentEvents : []),
  ].slice(0, 15);

  await Promise.all([
    kvPutJson(kv, 'evolution_registry', registry),
    kvPutJson(kv, 'rule_candidates', trimmedCandidates),
    kvPutJson(kv, 'golden_cases', trimmedGolden),
    kvPutJson(kv, 'stability_log', stability),
  ]);

  return {
    autoRolledBack,
    rolledBackTo,
    activePromptVersion: registry.activePromptVersion,
    candidatesCreated,
  };
}

const DEFAULT_CATEGORIES = ['눌림목/스윙', '단타/돌파', 'RSI/과매도', '추세/이평선', '기타'];
// [보관함 상한 해제] 예전에는 MAX_SAVED_STRATEGIES=100 에서 오래된 항목을 잘라냈다(list.slice(0, 100)).
// 이제 항목 수 상한 없이 누적 보관한다. 아래 값은 Cloudflare KV 단일 값 한도(25MiB)에 대한
// 안전 가드일 뿐이며, 한도에 다가가도 기존 항목을 임의로 삭제하지 않는다.
const SAVED_STRATEGIES_KV_MAX_BYTES = 25 * 1024 * 1024;        // Cloudflare KV value 하드 리미트 25MiB
const SAVED_STRATEGIES_KV_WARN_BYTES = 20 * 1024 * 1024;       // 안전 임계값(경고 메타만 표시)
const SAVED_STRATEGIES_KV_HARD_GUARD_BYTES = 24 * 1024 * 1024; // 이 이상은 새 저장 거부(기존 보관함은 그대로 보존)

function savedStrategiesByteSize(list) {
  try { return new TextEncoder().encode(JSON.stringify(list)).length; } catch { return 0; }
}

function buildSavedStorageMeta(bytes, count) {
  const b = Math.max(0, Number(bytes) || 0);
  const warn = b >= SAVED_STRATEGIES_KV_WARN_BYTES;
  const nearLimit = b >= SAVED_STRATEGIES_KV_HARD_GUARD_BYTES;
  return {
    unlimited: true,
    count: Number(count) || 0,
    bytes: b,
    limitBytes: SAVED_STRATEGIES_KV_MAX_BYTES,
    warnBytes: SAVED_STRATEGIES_KV_WARN_BYTES,
    remainingBytes: Math.max(0, SAVED_STRATEGIES_KV_MAX_BYTES - b),
    warn,
    nearLimit,
    note: nearLimit
      ? 'Cloudflare KV 단일 값 한도(25MiB)에 근접해 새 저장이 거부될 수 있습니다. JSON 백업 후 정리를 권장합니다.'
      : (warn
        ? '보관함 용량이 안전 임계값(20MiB)을 넘었습니다. 항목 수 상한은 없지만 JSON 백업을 권장합니다.'
        : '상한 없이 누적 보관 중입니다.'),
  };
}

// [v22.19] memo 가 객체로 들어와 String() 이 '[object Object]' 로 바꾸던 결함 방어.
//  문자열은 그대로, 객체는 text/message/label/memo 필드를 꺼내고, 배열은 문자열로 이어 붙인다.
function safeMemoText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map((entry) => safeMemoText(entry && typeof entry === 'object' ? (entry.text ?? entry.message ?? entry.label ?? entry.memo ?? '') : entry))
      .filter(Boolean).join(' ');
  }
  if (typeof value === 'object') return safeMemoText(value.text ?? value.message ?? value.label ?? value.memo ?? '');
  return '';
}

// [v22.19] OOS 게이트 응답 필드 — 저장·사전점검 응답에 공통으로 싣는다.
function oosResponseFields(oosGate) {
  if (!oosGate) {
    return { intake_gate_verdict: null, oosGate: null, oos_gate_message: null, observationOnly: false, oos_guidance: null };
  }
  const guidance = oosGate.quarantine ? {
    verdict: oosGate.verdict,
    status: oosGate.verdict === 'FAIL' ? 'fail' : 'hold',
    error: oosGate.verdict === 'FAIL' ? 'oos_failed' : 'oos_hold',
    reasonCodes: oosGate.reasonCodes,
    message: oosGate.message,
    quarantined: true,
    requiresForceRegister: oosGate.requiresForceRegister === true,
    nextAction: oosGate.nextAction,
  } : null;
  return {
    intake_gate_verdict: oosGate.verdict,
    oosGate: summarizeOosGate(oosGate),
    oos_gate_message: oosGate.message,
    observationOnly: oosGate.quarantine === true,
    oos_guidance: guidance,
  };
}

function sanitizeSavedItem(body) {
  const name = String(body?.name || body?.strategy?.name || '저장된 매매법').replace(/\s+/g, ' ').trim().slice(0, 60);
  const category = String(body?.category || '기타').replace(/\s+/g, ' ').trim().slice(0, 30) || '기타';
  const memo = safeMemoText(body?.memo).replace(/\s+/g, ' ').trim().slice(0, 300);
  const now = new Date().toISOString();
  const id = String(body?.id || (`st_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  const strategy = body?.strategy && typeof body.strategy === 'object' ? body.strategy : {};
  const analysis_status = body?.analysis_status && typeof body.analysis_status === 'object' ? body.analysis_status : null;
  const video = body?.video && typeof body.video === 'object' ? body.video : null;
  return { id, name, category, memo, strategy, analysis_status, video, updatedAt: now };
}

function buildCategoriesSummary(list) {
  const counts = {};
  DEFAULT_CATEGORIES.forEach((c) => { counts[c] = 0; });
  for (const item of list) {
    const c = String(item?.category || '기타');
    counts[c] = (counts[c] || 0) + 1;
  }
  return Object.entries(counts).map(([name, count]) => ({ name, count }));
}

function decorateLibraryItem(it) {
  if (!it || typeof it !== 'object') return it;
  const st = it.strategy && typeof it.strategy === 'object' ? it.strategy : {};
  const eff = buildEffectiveFilters(st);
  const collapsed = detectCollapsedParams(st);
  return {
    ...it,
    paramHealth: { collapsed: collapsed.collapsed, matched: collapsed.matched, missing: collapsed.missing, replaced: eff.replaced },
    effectiveFilters: eff.filters,
    riskCheck: st.riskCheck && typeof st.riskCheck === 'object' ? st.riskCheck : assessRiskReward(st),
    executability: st.executability && typeof st.executability === 'object' ? st.executability : classifyExecutability(st),
    // [v22.10] 열람은 그대로 허용하되 실행 자격(관찰 전용 여부)을 표시한다 — 자동매매 실행은 409 observation_only_blocked 로 차단.
    executionPolicy: detectStrategyObservation(it),
  };
}

function buildLibraryHealth(list) {
  const items = Array.isArray(list) ? list : [];
  const summary = { total: items.length, executable: 0, needs_params: 0, concept_only: 0, collapsedParams: 0, missingNumbers: 0, observationOnly: 0 };
  // 항목당 한 번만 decorate해 응답과 건강도 계산에 재사용한다(O(n²) 재계산 방지).
  const decorated = items.map(decorateLibraryItem);
  for (const d of decorated) {
    const level = d?.executability?.level || 'needs_params';
    summary[level] = (summary[level] || 0) + 1;
    if (d?.paramHealth?.collapsed) summary.collapsedParams++;
    if (d?.paramHealth?.missing) summary.missingNumbers++;
    if (d?.executionPolicy?.observationOnly) summary.observationOnly++;
  }
  const groups = groupDuplicateStrategies(items);
  return {
    health: summary,
    duplicates: {
      groupCount: groups.length,
      strategyCount: groups.reduce((n, g) => n + (Array.isArray(g.ids) ? g.ids.length : 0), 0),
      groups: groups.map((g) => ({ groupId: g.groupId, kind: g.kind, reason: g.reason, ids: g.ids, names: g.names, bestId: g.bestId, bestName: g.bestName, bestScore: g.bestScore, runnerUpScore: g.runnerUpScore, needsManualReview: g.needsManualReview })),
    },
    decorated,
  };
}

async function handleGetStrategies(request, env) {
  const reqUrl = new URL(request.url);
  const categoryFilter = String(reqUrl.searchParams.get('category') || '').trim();
  if (!hasKv(env)) {
    return jsonResponse({
      ok: true,
      hasLearningKv: false,
      persisted: false,
      categories: DEFAULT_CATEGORIES.map((name) => ({ name, count: 0 })),
      strategies: [],
      message: 'LEARNING_KV가 미바인딩 상태입니다. 브라우저 보관함(localStorage)을 사용하세요.',
    });
  }
  const all = await kvGetJson(env.LEARNING_KV, 'saved_strategies', []);
  const list = Array.isArray(all) ? all : [];
  const { health, duplicates, decorated } = buildLibraryHealth(list);
  const filtered = categoryFilter && categoryFilter !== 'ALL'
    ? decorated.filter((x) => String(x?.category || '') === categoryFilter)
    : decorated;
  return jsonResponse({
    ok: true,
    hasLearningKv: true,
    persisted: true,
    unlimited: true,
    categories: buildCategoriesSummary(list),
    strategies: filtered,
    health,
    duplicates,
    storage: buildSavedStorageMeta(savedStrategiesByteSize(list), list.length),
  });
}

async function handleSaveStrategy(request, env) {
  let body;
  try { body = await readJsonLimited(request, 65536); } catch (e) { return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: e.message === 'payload_too_large' ? '요청 본문이 너무 큽니다(최대 64KB).' : '요청 본문이 JSON이 아닙니다.' }, e.status || 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !body.strategy || typeof body.strategy !== 'object' || Array.isArray(body.strategy)) {
    return jsonResponse({ error: 'missing_strategy', message: '저장할 전략(strategy) 데이터가 없습니다.' }, 400);
  }
  // [v22.1] 명시적 ID는 손실 변환 없이 전체 형식을 검증한다(문자 제거로 다른 항목을 덮어쓰는 사고 방지).
  if (body.id !== undefined && body.id !== null && body.id !== '') {
    const rawId = String(body.id);
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(rawId)) {
      return jsonResponse({ error: 'invalid_id', message: '전략 ID는 영문·숫자·밑줄(_)·하이픈(-) 조합 1~48자만 허용합니다.' }, 400);
    }
  }
  const item = sanitizeSavedItem(body);
  // ── [v22.4] 매매법 등록 입구 게이트 (0토큰 결정론) ────────────────────────
  //  · 기본 ON: 중복/죽은 신호 감지 → 안전 복원 루프(최대 3라운드) → 복원 불가·중복이면 409 intake_blocked
  //  · skipIntakeGate: true → 기존 클라이언트 호환(우회, 메타 없음)
  //  · forceRegister: true → 경고 확인 후 강제 등록(qualityReport·intakeGate 에 기록)
  const skipIntakeGate = body?.skipIntakeGate === true;
  const forceRegister = body?.forceRegister === true;
  const applyUpgrade = body?.applyUpgrade !== false;
  let intake = null;
  let oosGate = null;
  if (!skipIntakeGate) {
    let existing = [];
    if (hasKv(env)) {
      const storedRes = await kvGetJsonStrict(env.LEARNING_KV, 'saved_strategies', []);
      if (!storedRes.ok) {
        return jsonResponse({ ok: false, error: 'library_read_failed', message: '보관함을 읽지 못해 저장을 중단했습니다(기존 데이터 보존).', persisted: false }, 503);
      }
      if (storedRes.value !== null && storedRes.value !== undefined && !Array.isArray(storedRes.value)) {
        return jsonResponse({ ok: false, error: 'library_corrupt', message: '보관함 데이터 형식이 올바르지 않아 저장을 중단했습니다(기존 데이터 보존).', persisted: false }, 503);
      }
      existing = Array.isArray(storedRes.value) ? storedRes.value : [];
    }
    intake = autoUpgradeAndValidate(item, { existingStrategies: existing, market: item.strategy?.market });
    // [v22.19] 저장 전 OOS 게이트 — 정적 검증 뒤 body.oosBacktest 검증(없음·타임아웃·실패·표본부족·기준미달 → HOLD·관찰 격리)
    oosGate = evaluateOosGate(body?.oosBacktest, { forceRegister });
    if (intake.blocked && !forceRegister) {
      const isDup = intake.duplicates.length > 0;
      const dupNames = intake.duplicates.slice(0, 3).map((d) => d.name).join(', ');
      const deadCodes = intake.remainingIssues.filter((i) => i.deadSignal).map((i) => i.code).join(', ');
      return jsonResponse({
        ok: false,
        error: 'intake_blocked',
        reason: intake.reason || (isDup ? 'duplicate' : 'dead_signal'),
        message: isDup
          ? `기존 보관함과 중복되는 매매법입니다(${dupNames}${intake.duplicates.length > 3 ? ` 외 ${intake.duplicates.length - 3}건` : ''}). 기존 중복 건을 삭제하거나 강제 등록(forceRegister:true)해 주세요.`
          : `죽은 신호(자동 복원 불가) 매매법입니다: ${deadCodes || 'DEAD_SIGNAL'}. 원문 규칙을 보완하거나 강제 등록(forceRegister:true)해 주세요.`,
        blocked: true,
        recommendedAction: intake.recommendedAction,
        duplicates: intake.duplicates,
        issues: intake.remainingIssues,
        originalIssues: intake.issues,
        upgradeSuggestion: intake.upgradeSuggestion,
        qualityReport: intake.qualityReport,
        persisted: false,
        ...oosResponseFields(oosGate),
      }, 409);
    }
    // 자동 복원(업그레이드) 반영 — 원본은 qualityReport.originalParams 에 보존
    if (applyUpgrade && intake.repaired) {
      item.strategy = intake.strategy;
      item.autoUpgraded = true;
    }
    item.qualityReport = intake.qualityReport;
    item.qualityReport.oosGate = summarizeOosGate(oosGate);
    // [v22.19] OOS 게이트 탈락 → [HOLD·관찰] 접두 + 카테고리 HOLD·관찰 + observationOnly=true 강제 격리.
    //  · forceRegister:true 로도 격리는 풀리지 않는다(강제 등록은 정적 차단만 우회).
    //  · applyOosQuarantine 이 item.oosGate 를 기록하고, ADOPT 면 요약만 남긴다.
    if (oosGate.quarantine) applyOosQuarantine(item, oosGate);
    else item.oosGate = summarizeOosGate(oosGate);
    item.intakeGate = {
      action: intake.recommendedAction,
      blocked: intake.blocked,
      forced: Boolean(intake.blocked && forceRegister),
      repaired: intake.repaired,
      grade: intake.grade,
      score: intake.score,
      validationStatus: intake.validationStatus,
      duplicateCount: intake.duplicates.length,
      duplicateIds: intake.duplicates.map((d) => d.id).filter(Boolean),
      costModel: INTAKE_COST_MODEL.label,
      checkedAt: intake.qualityReport.checkedAt,
      intakeGateVerdict: oosGate.verdict,
      oosVerdict: oosGate.verdict,
      observationOnly: oosGate.quarantine,
      oosReasonCodes: oosGate.reasonCodes,
    };
  }
  if (!hasKv(env)) {
    return jsonResponse({
      ok: true,
      hasLearningKv: false,
      persisted: false,
      item,
      intakeGate: intake ? item.intakeGate : null,
      qualityReport: intake ? item.qualityReport : null,
      autoUpgraded: Boolean(intake && intake.repaired && applyUpgrade),
      upgradeSuggestion: intake ? intake.upgradeSuggestion : null,
      ...oosResponseFields(oosGate),
      message: 'LEARNING_KV가 미바인딩 상태여서 서버 대신 브라우저 보관함에 저장됩니다.',
    });
  }

  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증(낙관적 CAS).
  //  · 동시 저장 경쟁으로 한쪽 저장이 유실되는 문제(lost update)를 막는다.
  //  · 키당 초당 1회 쓰기 제한과 충돌하는 KV 락은 쓰지 않는다.
  const duplicatePolicy = String(body?.duplicatePolicy || 'warn').toLowerCase();
  const guarded = await withStateMutation(env, 'saved_strategies', [], async ({ value: stored, exists }) => {
    // [v22.1] 조회 실패·손상된 값을 빈 보관함으로 오인해 기존 데이터를 덮어쓰지 않는다.
    if (exists && stored !== null && !Array.isArray(stored)) {
      return { write: false, status: 503, body: { ok: false, error: 'library_corrupt', message: '보관함 데이터 형식이 올바르지 않아 저장을 중단했습니다(기존 데이터 보존).', persisted: false } };
    }
    const list = Array.isArray(stored) ? stored.slice() : [];
    const storedCount = list.length;
    const storedBytes = savedStrategiesByteSize(list);
    // [v22.0] 저장 시 중복 후보를 경고한다. duplicatePolicy: 'warn'(기본) | 'rejectExact' | 'allow'
    const duplicateCandidates = duplicatePolicy === 'allow' ? [] : findDuplicateCandidates(item, list.filter((x) => x && x.id !== item.id)).slice(0, 5);
    if (duplicatePolicy === 'rejectexact') {
      const exact = duplicateCandidates.find((c) => c.sameSource && c.kind === 'strong');
      if (exact) {
        return {
          write: false, status: 409,
          body: {
            ok: false,
            error: 'duplicate_detected',
            message: `같은 영상에서 추출된 유사 전략이 이미 보관함에 있습니다(${exact.name}). 기존 항목을 갱신하거나 중복을 확인해 주세요.`,
            duplicate: exact,
            duplicateCandidates,
            count: storedCount,
          },
        };
      }
    }
    const idx = list.findIndex((x) => x && x.id === item.id);
    if (idx >= 0) {
      item.createdAt = list[idx].createdAt || item.updatedAt;
      list[idx] = item;
    } else {
      item.createdAt = item.updatedAt;
      list.unshift(item);
    }
    // [보관함 상한 해제] 오래된 전략을 잘라내지 않고 전부 보관한다 (예전: list.slice(0, MAX_SAVED_STRATEGIES)).
    const next = list;
    const serialized = JSON.stringify(next);
    const nextBytes = new TextEncoder().encode(serialized).length;
    if (nextBytes > SAVED_STRATEGIES_KV_HARD_GUARD_BYTES) {
      return {
        write: false, status: 507,
        body: {
          ok: false,
          error: 'storage_limit_reached',
          message: `보관함 저장 용량이 Cloudflare KV 단일 값 한도(25MiB)에 근접해(약 ${(nextBytes / (1024 * 1024)).toFixed(1)}MB) 이번 저장을 거부했습니다. 기존 보관함 ${storedCount}건은 그대로 보존됩니다. JSON 백업 후 오래된 항목을 정리하면 다시 저장할 수 있습니다.`,
          count: storedCount,
          storage: buildSavedStorageMeta(storedBytes, storedCount),
        },
      };
    }
    return {
      write: true, value: next, serialized, status: 200,
      body: {
        ok: true,
        hasLearningKv: true,
        persisted: true,
        unlimited: true,
        item: decorateLibraryItem(item),
        duplicateCandidates,
        duplicatePolicy,
        intakeGate: intake ? item.intakeGate : null,
        qualityReport: intake ? item.qualityReport : null,
        autoUpgraded: Boolean(intake && intake.repaired && applyUpgrade),
        upgradeSuggestion: intake ? intake.upgradeSuggestion : null,
        ...oosResponseFields(oosGate),
        categories: buildCategoriesSummary(next),
        count: next.length,
        storage: buildSavedStorageMeta(nextBytes, next.length),
      },
    };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ ok: false, error: 'library_conflict', message: guarded.message || '보관함을 다른 요청이 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.', persisted: false }, 409);
    }
    if (guarded.error === 'state_write_failed') {
      return jsonResponse({ ok: false, error: 'storage_write_failed', message: `보관함 저장에 실패했습니다(기존 데이터는 그대로 보존): ${String(guarded.detail || '').slice(0, 200)}`.trim(), persisted: false }, 503);
    }
    if (guarded.error === 'state_corrupt') {
      return jsonResponse({ ok: false, error: 'library_corrupt', message: '보관함 데이터 형식이 올바르지 않아 저장을 중단했습니다(기존 데이터 보존).', persisted: false }, 503);
    }
    if (guarded.error === 'state_coordinator_unavailable') {
      return jsonResponse({ ok: false, error: 'library_guard_unavailable', message: '보관함 저장 직렬화 장치를 확인하지 못해 저장을 중단했습니다. 잠시 후 다시 시도해 주세요.', persisted: false }, 503);
    }
    return jsonResponse({ ok: false, error: 'library_read_failed', message: '보관함을 읽지 못해 저장을 중단했습니다(기존 데이터 보존).', persisted: false }, 503);
  }
  return jsonResponse({ ...guarded.body, guard: guarded.guard }, guarded.status || 200);
}

/**
 * POST /api/strategies/preflight — 저장 전 0토큰 입구 게이트 점검 (읽기 전용·KV 쓰기 0건).
 *  요청: { strategy, name?, category?, memo?, video?, id?, analysis_status? } 또는 { candidate: {...} } 또는 전략 객체 자체
 *  응답: 200 { ok:true, dryRun:true, kvWrites:0, recommendedAction, blocked, reason, duplicates, issues,
 *              remainingIssues, upgradeSuggestion:{ before, after, repairs, rounds, grade, validationStatus, costValidation },
 *              qualityReport, grade, score, validationStatus, costValidation, strategy }
 */
async function handlePreflightStrategy(request, env) {
  let body;
  try { body = await readJsonLimited(request, 64 * 1024); } catch (e) {
    return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: e.message === 'payload_too_large' ? '요청 본문이 너무 큽니다(최대 64KB).' : '요청 본문이 JSON이 아닙니다.' }, e.status || 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'missing_strategy', message: '점검할 전략 데이터가 없습니다.' }, 400);
  }
  const raw = (body.candidate && typeof body.candidate === 'object' && !Array.isArray(body.candidate)) ? body.candidate : body;
  const looksLikeStrategy = ['entryConditions', 'exitConditions', 'coreLogic', 'rsiMin', 'rsiMax', 'stopLossPct', 'sellTargetPct', 'takeProfitPct', 'maRule', 'volumeRatio', 'buyBandPct', 'market', 'summary', 'sourceUrl', 'timeframe']
    .some((k) => raw[k] !== undefined);
  const candidate = (raw.strategy && typeof raw.strategy === 'object' && !Array.isArray(raw.strategy))
    ? raw
    : { id: raw.id, name: raw.name, strategy: looksLikeStrategy ? raw : null };
  const strategy = candidate.strategy;
  if (!strategy || typeof strategy !== 'object' || Array.isArray(strategy) || !Object.keys(strategy).length) {
    return jsonResponse({ error: 'missing_strategy', message: '점검할 전략(strategy) 데이터가 없습니다.' }, 400);
  }
  if (candidate.id !== undefined && candidate.id !== null && candidate.id !== '') {
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(String(candidate.id))) {
      return jsonResponse({ error: 'invalid_id', message: '전략 ID는 영문·숫자·밑줄(_)·하이픈(-) 조합 1~48자만 허용합니다.' }, 400);
    }
  }

  let existing = [];
  const hasLearningKv = hasKv(env);
  if (hasLearningKv) {
    const storedRes = await kvGetJsonStrict(env.LEARNING_KV, 'saved_strategies', []);
    if (!storedRes.ok) {
      return jsonResponse({ ok: false, error: 'library_read_failed', message: '보관함을 읽지 못해 등록 전 점검을 계산할 수 없습니다.' }, 503);
    }
    if (storedRes.value !== null && storedRes.value !== undefined && !Array.isArray(storedRes.value)) {
      return jsonResponse({ ok: false, error: 'library_corrupt', message: '보관함 데이터 형식이 올바르지 않아 등록 전 점검을 할 수 없습니다.' }, 503);
    }
    existing = Array.isArray(storedRes.value) ? storedRes.value : [];
  }

  const result = autoUpgradeAndValidate(candidate, { existingStrategies: existing, market: strategy.market });
  // [v22.19] 사전 점검도 oosBacktest 가 오면 같은 OOS 게이트 판정을 계산해 돌려준다(KV 쓰기 0건).
  const preflightOosGate = evaluateOosGate(body?.oosBacktest, { forceRegister: body?.forceRegister === true });
  let quarantinePreview = null;
  if (preflightOosGate.quarantine) {
    const preview = applyOosQuarantine({
      id: candidate.id || null,
      name: String(candidate.name || result.name || strategy.name || '저장된 매매법'),
      category: candidate.category || '기타',
      strategy: { ...result.strategy },
    }, preflightOosGate);
    quarantinePreview = { name: preview.name, category: preview.category, observationOnly: true, verdict: preflightOosGate.verdict };
  }
  return jsonResponse({
    ok: true,
    dryRun: true,
    persisted: false,
    kvWrites: 0,
    hasLearningKv,
    existingCount: existing.length,
    ...result,
    ...oosResponseFields(preflightOosGate),
    quarantinePreview,
  });
}

/** POST /api/strategies/duplicates/preview — 중복 그룹 미리보기(읽기 전용·KV 미변경) */
async function handlePreviewDuplicates(request, env) {
  let body = {};
  try { body = await readJsonLimited(request, 256 * 1024); } catch (e) { return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, e.status || 400); }
  let list = [];
  let source = 'request';
  if (hasKv(env)) {
    const storedRes = await kvGetJsonStrict(env.LEARNING_KV, 'saved_strategies', []);
    if (!storedRes.ok) return jsonResponse({ ok: false, error: 'library_read_failed', message: '보관함을 읽지 못해 중복 미리보기를 계산할 수 없습니다.' }, 503);
    const stored = storedRes.value;
    if (Array.isArray(stored) && stored.length) { list = stored; source = 'kv'; }
  }
  if (!list.length && Array.isArray(body?.strategies)) list = body.strategies;
  if (body?.candidate && typeof body.candidate === 'object') {
    const candidates = findDuplicateCandidates(body.candidate, list).slice(0, 10);
    return jsonResponse({ ok: true, source, count: list.length, candidateDuplicates: candidates });
  }
  const groups = groupDuplicateStrategies(list);
  return jsonResponse({
    ok: true,
    source,
    count: list.length,
    groupCount: groups.length,
    strategyCount: groups.reduce((n, g) => n + g.ids.length, 0),
    groups,
    note: '읽기 전용 미리보기입니다. 보관함 데이터는 변경되지 않았습니다.',
  });
}

/** POST /api/strategies/merge — 중복 전략 병합 미리보기(기본 dryRun=true, 영구 반영 없음) */
async function handleMergeStrategiesPreview(request, env) {
  let body = {};
  try { body = await readJsonLimited(request, 256 * 1024); } catch (e) { return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: '요청 본문이 JSON이 아닙니다.' }, e.status || 400); }
  const ids = Array.from(new Set((Array.isArray(body?.ids) ? body.ids : []).map((x) => String(x))));
  if (ids.length < 2) return jsonResponse({ error: 'invalid_ids', message: '병합할 전략 2건 이상의 id가 필요합니다.' }, 400);
  if (ids.length > 20) return jsonResponse({ error: 'too_many_ids', message: '한 번에 최대 20건까지 병합 미리보기할 수 있습니다.' }, 400);
  let list = [];
  if (hasKv(env)) {
    const storedRes = await kvGetJsonStrict(env.LEARNING_KV, 'saved_strategies', []);
    if (!storedRes.ok) return jsonResponse({ ok: false, error: 'library_read_failed', message: '보관함을 읽지 못해 병합 미리보기를 계산할 수 없습니다.' }, 503);
    if (Array.isArray(storedRes.value)) list = storedRes.value;
  }
  if (!list.length && Array.isArray(body?.strategies)) list = body.strategies;
  const members = ids.map((id) => list.find((x) => x && x.id === id)).filter(Boolean);
  // [v22.1] 일부 ID가 사라졌는데 남은 항목만으로 조용히 병합 미리보기를 만들지 않는다.
  const missingIds = ids.filter((id) => !members.some((m) => m && m.id === id));
  if (missingIds.length) {
    return jsonResponse({ error: 'not_found', message: `병합 대상 중 ${missingIds.length}건을 찾지 못했습니다. 최신 보관함으로 새로고침 후 다시 시도해 주세요.`, missingIds }, 404);
  }
  if (members.length < 2) return jsonResponse({ error: 'not_found', message: '병합 대상 전략을 찾지 못했습니다.' }, 404);
  const ranked = members.map((it) => ({ it, score: canonicalScore(it) }))
    .sort((a, b) => (b.score - a.score) || String(b.it.updatedAt || '').localeCompare(String(a.it.updatedAt || '')) || String(a.it.id || '').localeCompare(String(b.it.id || '')));
  const best = ranked[0].it;
  const others = members.filter((m) => m !== best);
  const merged = buildMergePreview(best, others);
  return jsonResponse({
    ok: true,
    dryRun: true,
    bestId: best.id,
    bestName: best.name || best.strategy?.name || '',
    members: ranked.map((r) => ({ id: r.it.id, name: r.it.name || r.it.strategy?.name || '', score: r.score })),
    needsManualReview: ranked.length > 1 && (ranked[0].score - ranked[1].score) < 8,
    conflicts: merged.conflicts,
    supplementary: merged.supplementary,
    preview: merged.preview,
    note: '미리보기만 계산했습니다. 보관함 데이터는 변경되지 않았으며 영구 병합은 별도 단계에서 활성화합니다.',
  });
}

// DELETE /api/strategies/:id — 입구 게이트의 [기존 중복 건 삭제]·보관함 삭제 버튼이 재사용하는 정본 라우트.
// 응답 정규화: 모든 성공 응답이 { ok, deleted, removed, id, count?, categories?, persisted, hasLearningKv } 형태를 갖는다.
async function handleDeleteStrategy(id, env) {
  let decodedId = '';
  try { decodedId = decodeURIComponent(String(id || '')); } catch { return jsonResponse({ error: 'invalid_id', message: '잘못된 전략 ID 형식입니다.' }, 400); }
  const cleanId = decodedId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  if (!cleanId) return jsonResponse({ error: 'missing_id', message: '삭제할 전략 ID가 없습니다.' }, 400);
  if (!hasKv(env)) {
    return jsonResponse({
      ok: true,
      hasLearningKv: false,
      persisted: false,
      deleted: false,
      removed: null,
      id: cleanId,
      message: 'LEARNING_KV가 미바인딩 상태여서 브라우저 보관함에서만 삭제됩니다.',
    });
  }
  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증.
  const guarded = await withStateMutation(env, 'saved_strategies', [], async ({ value: stored, exists }) => {
    if (exists && stored !== null && !Array.isArray(stored)) {
      return { write: false, status: 503, body: { ok: false, error: 'library_corrupt', message: '보관함 데이터 형식이 올바르지 않아 삭제를 중단했습니다(기존 데이터 보존).', persisted: false } };
    }
    const list = Array.isArray(stored) ? stored : [];
    const next = list.filter((x) => x && x.id !== cleanId);
    const deleted = next.length !== list.length;
    if (!deleted) {
      return { write: false, status: 200, body: { ok: true, hasLearningKv: true, persisted: true, deleted: false, removed: null, id: cleanId, categories: buildCategoriesSummary(list), count: list.length } };
    }
    return {
      write: true, value: next, status: 200,
      body: {
        ok: true,
        hasLearningKv: true,
        persisted: true,
        deleted: true,
        removed: cleanId,
        id: cleanId,
        categories: buildCategoriesSummary(next),
        count: next.length,
      },
    };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ ok: false, error: 'library_conflict', message: guarded.message || '보관함을 다른 요청이 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.', persisted: false }, 409);
    }
    if (guarded.error === 'state_write_failed') {
      return jsonResponse({ ok: false, hasLearningKv: true, persisted: false, error: 'storage_write_failed', message: '보관함 삭제를 저장하지 못했습니다(기존 데이터 보존).' }, 503);
    }
    if (guarded.error === 'state_corrupt') {
      return jsonResponse({ ok: false, error: 'library_corrupt', message: '보관함 데이터 형식이 올바르지 않아 삭제를 중단했습니다(기존 데이터 보존).', persisted: false }, 503);
    }
    if (guarded.error === 'state_coordinator_unavailable') {
      return jsonResponse({ ok: false, error: 'library_guard_unavailable', message: '보관함 저장 직렬화 장치를 확인하지 못해 삭제를 중단했습니다. 잠시 후 다시 시도해 주세요.', persisted: false }, 503);
    }
    return jsonResponse({ ok: false, error: 'library_read_failed', message: '보관함을 읽지 못해 삭제를 중단했습니다(기존 데이터 보존).', persisted: false }, 503);
  }
  return jsonResponse({ ...guarded.body, guard: guarded.guard }, guarded.status || 200);
}

async function handleGetEvolution(env) {
  const st = await loadEvolutionState(env);
  const attempts = Number(st.stabilityLog.totalAttempts) || 0;
  const parseFailRate = attempts > 0 ? round1(((Number(st.stabilityLog.parseFailures) || 0) / attempts) * 100) : 0;
  const fallbackRate = attempts > 0 ? round1(((Number(st.stabilityLog.fallbackCount) || 0) / attempts) * 100) : 0;
  const transcriptRate = attempts > 0 ? round1(((Number(st.stabilityLog.transcriptHits) || 0) / attempts) * 100) : 0;
  const qualifiedCandidates = st.candidates.filter((c) => c && c.status !== 'promoted' && Number(c.count) >= 2);
  return jsonResponse({
    ok: true,
    version: VERSION,
    hasLearningKv: st.hasLearningKv,
    activePromptVersion: st.registry.activePromptVersion,
    registry: st.registry,
    ruleCandidates: qualifiedCandidates.length ? qualifiedCandidates : st.candidates.slice(0, 10),
    goldenCasesCount: st.goldenCases.length,
    stability: {
      totalAttempts: attempts,
      parseSuccessRate: round1(100 - parseFailRate),
      parseFailRate,
      fallbackRate,
      transcriptRate,
      autoRollbacks: Array.isArray(st.stabilityLog.autoRollbacks) ? st.stabilityLog.autoRollbacks : [],
      recentEvents: Array.isArray(st.stabilityLog.recentEvents) ? st.stabilityLog.recentEvents.slice(0, 8) : [],
    },
  });
}

async function handlePromoteEvolution(request, env) {
  let body;
  try { body = await readJsonLimited(request, 32768); } catch (e) {
    return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json' }, e.status || 400);
  }
  if (!hasKv(env)) {
    return jsonResponse({ ok: true, persisted: false, activePromptVersion: 'p1', message: 'LEARNING_KV 미바인딩 상태입니다.' });
  }
  const st = await loadEvolutionState(env);
  const candidateId = String(body?.candidateId || '').trim();
  const customRule = String(body?.ruleText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  let targetCand = candidateId
    ? st.candidates.find((c) => c && c.id === candidateId)
    : st.candidates.find((c) => c && c.status === 'pending' && Number(c.count) >= 2);

  const ruleToAdd = customRule || (targetCand ? targetCand.ruleText : '');
  if (!ruleToAdd) {
    return jsonResponse({ error: 'no_candidate', message: '승격할 개선 규칙 후보가 없습니다.' }, 400);
  }

  const prevActive = getActiveVersionEntry(st.registry);
  if (prevActive) prevActive.status = 'candidate';
  const nextVerNum = st.registry.history.length + 1;
  const nextVer = `p${nextVerNum}`;
  const nextRules = mergeLessons(prevActive?.rules || [], [ruleToAdd], 12);
  st.registry.history.push({
    version: nextVer,
    rules: nextRules,
    avgScore: 0,
    sampleCount: 0,
    createdAt: new Date().toISOString(),
    status: 'active',
  });
  st.registry.activePromptVersion = nextVer;
  if (targetCand) targetCand.status = 'promoted';

  await Promise.all([
    kvPutJson(env.LEARNING_KV, 'evolution_registry', st.registry),
    kvPutJson(env.LEARNING_KV, 'rule_candidates', st.candidates),
  ]);
  return jsonResponse({
    ok: true,
    persisted: true,
    activePromptVersion: nextVer,
    addedRule: ruleToAdd,
    registry: st.registry,
  });
}

async function handleRollbackEvolution(request, env) {
  let body;
  try { body = await readJsonLimited(request, 16384); } catch (e) {
    return jsonResponse({ error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json' }, e.status || 400);
  }
  if (!hasKv(env)) {
    return jsonResponse({ ok: true, persisted: false, activePromptVersion: 'p1', message: 'LEARNING_KV 미바인딩 상태입니다.' });
  }
  const st = await loadEvolutionState(env);
  const current = getActiveVersionEntry(st.registry);
  const requested = String(body?.targetVersion || '').trim();
  const target = requested
    ? st.registry.history.find((h) => h.version === requested)
    : [...st.registry.history].reverse().find((h) => h.version !== st.registry.activePromptVersion && h.status !== 'rolled_back');

  if (!target) {
    return jsonResponse({ error: 'no_target_version', message: '롤백할 이전 안정 버전이 없습니다.' }, 400);
  }
  if (current) current.status = 'rolled_back';
  target.status = 'active';
  st.registry.activePromptVersion = target.version;
  st.stabilityLog.autoRollbacks = [
    { from: current?.version || '', to: target.version, reason: 'manual_rollback', at: new Date().toISOString() },
    ...(Array.isArray(st.stabilityLog.autoRollbacks) ? st.stabilityLog.autoRollbacks : []),
  ].slice(0, 10);

  await Promise.all([
    kvPutJson(env.LEARNING_KV, 'evolution_registry', st.registry),
    kvPutJson(env.LEARNING_KV, 'stability_log', st.stabilityLog),
  ]);
  return jsonResponse({
    ok: true,
    persisted: true,
    activePromptVersion: target.version,
    rolledBackFrom: current?.version || null,
    registry: st.registry,
  });
}

async function handleSelfTestEvolution(env) {
  const st = await loadEvolutionState(env);
  const cases = st.goldenCases.length ? st.goldenCases : [
    {
      strategyName: '기준 눌림목 회귀 케이스',
      timeframe: '일봉 스윙',
      maRule: 'PRICE_NEAR_MA20',
      rsiMin: 40,
      rsiMax: 62,
      volumeRatio: 1.5,
      buyBandPct: 1.5,
      stopLossPct: 4.5,
      sellTargetPct: 8.5,
      takeProfitPct: 16,
      entryConditions: ['20일선 지지 확인', '거래량 1.5배 이상'],
      exitConditions: ['+8.5% 1차 매도', '-4.5% 손절'],
      avoidConditions: ['과열 구간 추격 매수'],
      positionSizing: '3회 분할 매수',
      coreLogic: '20일선 눌림목 지지와 거래량 재유입을 확인하는 표준 스윙 전략',
      sourceType: 'manual',
    },
  ];

  const results = cases.map((gc, idx) => {
    const ctx = { hasTranscript: gc.sourceType === 'caption', manualTranscript: gc.sourceType === 'manual', transcriptSource: gc.sourceType };
    const san = sanitizeStrategy({
      name: gc.strategyName,
      timeframe: gc.timeframe,
      maRule: gc.maRule,
      rsiMin: gc.rsiMin,
      rsiMax: gc.rsiMax,
      volumeRatio: gc.volumeRatio,
      buyBandPct: gc.buyBandPct,
      stopLossPct: gc.stopLossPct,
      sellTargetPct: gc.sellTargetPct,
      takeProfitPct: gc.takeProfitPct,
      entryConditions: gc.entryConditions,
      exitConditions: gc.exitConditions,
      avoidConditions: gc.avoidConditions,
      positionSizing: gc.positionSizing,
      coreLogic: gc.coreLogic,
      confidenceScore: 85,
    }, ctx);
    const qr = evaluateStrategyQuality(san.strategy, san.notes, ctx, null);
    const validNums = san.strategy.rsiMin < san.strategy.rsiMax && san.strategy.stopLossPct > 0 && san.strategy.sellTargetPct <= san.strategy.takeProfitPct;
    const pass = validNums && qr.totalScore >= 70;
    return { index: idx + 1, name: san.strategy.name, score: qr.totalScore, validNums, pass };
  });

  const passed = results.filter((r) => r.pass).length;
  return jsonResponse({
    ok: passed === results.length,
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  });
}

// ==========================================
// [v10.0] 매수 종목 포트폴리오 클라우드 관리(LEARNING_KV) & 장마감 AI 전략 업그레이드
// ==========================================
const MAX_PORTFOLIO_HOLDINGS = 50;

function sanitizeHoldingItem(body) {
  const now = new Date().toISOString();
  const id = String(body?.id || (`hold_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  const code = String(body?.code || body?.symbol || '').replace(/[^A-Za-z0-9.-]/g, '').trim().slice(0, 20);
  const symbol = String(body?.symbol || code).replace(/[^A-Za-z0-9.-]/g, '').trim().slice(0, 20);
  const name = String(body?.name || code || '매수 종목').replace(/\s+/g, ' ').trim().slice(0, 50);
  const market = ['KR', 'US'].includes(String(body?.market || '').toUpperCase()) ? String(body.market).toUpperCase() : (/^\d{6}/.test(code) ? 'KR' : 'US');
  const exchange = String(body?.exchange || market).trim().slice(0, 12);
  const avgPrice = Math.max(0, Number(body?.avgPrice) || 0);
  const quantity = Math.max(0.0001, Number(body?.quantity) || 1);
  const targetPrice = Math.max(0, Number(body?.targetPrice) || 0);
  const stopLoss = Math.max(0, Number(body?.stopLoss) || 0);
  const strategyName = String(body?.strategyName || '사용자 매매법').replace(/\s+/g, ' ').trim().slice(0, 60);
  const boughtAt = String(body?.boughtAt || now.slice(0, 10)).slice(0, 20);
  const memo = String(body?.memo || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return { id, code, symbol, name, market, exchange, avgPrice, quantity, targetPrice, stopLoss, strategyName, boughtAt, memo, updatedAt: now };
}

async function handleGetPortfolio(env) {
  if (!hasKv(env)) {
    return jsonResponse({ ok: true, hasLearningKv: false, persisted: false, holdings: [] });
  }
  const list = await kvGetJson(env.LEARNING_KV, 'portfolio_holdings', []);
  return jsonResponse({
    ok: true,
    hasLearningKv: true,
    persisted: true,
    holdings: Array.isArray(list) ? list : [],
  });
}

async function handleSavePortfolio(request, env) {
  let body;
  try { body = await readJsonLimited(request, 65536); } catch (e) { return jsonResponse({ error: 'invalid_json', message: '요청 본문이 올바르지 않습니다.' }, e.status || 400); }
  const item = sanitizeHoldingItem(body);
  if (!item.code && !item.name) {
    return jsonResponse({ error: 'missing_stock', message: '종목명 또는 코드를 입력해 주세요.' }, 400);
  }
  if (!hasKv(env)) {
    return jsonResponse({ ok: true, hasLearningKv: false, persisted: false, holding: item });
  }
  // [v22.3] KV 비원자성 방어 — DO 락(가능 시) + strict read + 쓰기 직전 revision 재검증.
  const guarded = await withStateMutation(env, 'portfolio_holdings', [], async ({ value: prev, exists }) => {
    if (exists && !Array.isArray(prev)) {
      return { write: false, status: 503, body: { error: 'portfolio_corrupt', message: '보유 종목 데이터 형식이 올바르지 않아 저장을 중단했습니다(기존 데이터 보존).' } };
    }
    const list = Array.isArray(prev) ? prev.filter((x) => x && x.id !== item.id) : [];
    list.unshift(item);
    const trimmed = list.slice(0, MAX_PORTFOLIO_HOLDINGS);
    return { write: true, value: trimmed, count: trimmed.length };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ error: 'portfolio_conflict', message: guarded.message || '보유 종목을 다른 요청이 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.' }, 409);
    }
    return jsonResponse({ error: 'portfolio_store_failed', message: '보유 종목을 저장하지 못했습니다.' }, 503);
  }
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status || 503);
  return jsonResponse({ ok: true, hasLearningKv: true, persisted: true, holding: item, count: guarded.count, guard: guarded.guard });
}

async function handleDeletePortfolio(holdingId, env) {
  const cleanId = String(holdingId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!cleanId) return jsonResponse({ error: 'missing_id' }, 400);
  if (!hasKv(env)) return jsonResponse({ ok: true, persisted: false });
  const guarded = await withStateMutation(env, 'portfolio_holdings', [], async ({ value: prev, exists }) => {
    if (exists && !Array.isArray(prev)) {
      return { write: false, status: 503, body: { error: 'portfolio_corrupt', message: '보유 종목 데이터 형식이 올바르지 않아 삭제를 중단했습니다(기존 데이터 보존).' } };
    }
    const next = Array.isArray(prev) ? prev.filter((x) => x && x.id !== cleanId) : [];
    return { write: true, value: next, count: next.length };
  });
  if (guarded.error) {
    if (guarded.error === 'state_conflict' || guarded.error === 'state_busy' || guarded.error === 'state_lock_lost') {
      return jsonResponse({ error: 'portfolio_conflict', message: guarded.message || '보유 종목을 다른 요청이 먼저 수정했습니다. 새로고침 후 다시 시도해 주세요.' }, 409);
    }
    return jsonResponse({ error: 'portfolio_store_failed', message: '보유 종목 삭제를 저장하지 못했습니다.' }, 503);
  }
  if (guarded.write !== true) return jsonResponse(guarded.body, guarded.status || 503);
  return jsonResponse({ ok: true, persisted: true, count: guarded.count, guard: guarded.guard });
}

async function handleUpgradeStrategy(request, env) {
  let body;
  try { body = await readJsonLimited(request, 120000); } catch (e) { return jsonResponse({ error: 'invalid_json' }, e.status || 400); }

  const marketOverview = body?.marketOverview || {};
  const reviews = Array.isArray(body?.reviews) ? body.reviews.slice(0, 15) : [];
  const macroSel = body?.macroSelection || null;

  if (!reviews.length) {
    return jsonResponse({ error: 'no_reviews', message: '업그레이드할 보유 종목 리뷰 데이터가 없습니다.' }, 400);
  }

  // 기본 퀀트 폴백 브리핑
  const fallbackBriefing = [
    `[장마감 시황 요약] ${marketOverview.marketMood || '중립 장세'}`,
    macroSel ? `[미국 이벤트 시나리오] ${macroSel.event?.label || ''} — ${macroSel.outcome?.label || ''}` : '',
    ...reviews.map((rv) => `• ${rv.name}(${rv.code}): 수익률 ${rv.pnlPct >= 0 ? '+' : ''}${rv.pnlPct}% · ${rv.upgradedPlan?.nextAction || '추세 관찰'} (업그레이드 손절 ${rv.upgradedPlan?.stopLoss}, 목표 ${rv.upgradedPlan?.target1})`),
  ].filter(Boolean).join('\n');

  const apiKey = env?.GEMINI_API_KEY;
  if (!apiKey) {
    return jsonResponse({ ok: true, engine: 'quant-fallback', aiBriefing: fallbackBriefing });
  }

  const compactData = {
    marketMood: marketOverview.marketMood,
    indices: (marketOverview.indices || []).map((x) => `${x.name}: ${x.value}${x.unit} (${x.changePct >= 0 ? '+' : ''}${x.changePct}%)`),
    macroScenario: macroSel ? `${macroSel.event?.label} / ${macroSel.outcome?.label}` : '미선택',
    holdings: reviews.map((rv) => ({
      name: rv.name,
      code: rv.code,
      strategyName: rv.strategyName,
      avgPrice: rv.avgPrice,
      currentPrice: rv.currentPrice,
      pnlPct: rv.pnlPct,
      regime: rv.regime,
      rsi: rv.indicators?.rsi,
      adx: rv.indicators?.adx,
      macd: rv.indicators?.macd,
      supply: rv.supplyDemand?.verdict || rv.indicators?.obvTrend,
      macroImpact: rv.macroAnalysis ? `${rv.macroAnalysis.impactLevel} (${rv.macroAnalysis.expectedDirection})` : '미적용',
      quantAction: rv.upgradedPlan?.nextAction,
      upgradedStop: rv.upgradedPlan?.stopLoss,
      upgradedTarget1: rv.upgradedPlan?.target1,
    })),
  };

  const prompt = [
    '당신은 대한민국 최고 수준의 퀀트·리스크 매니저입니다.',
    '아래 정규장 마감 시황, 보유 종목별 수급·기술적 지표·수익률, 미국 금융 이벤트 시나리오를 종합하여 **다음 거래일 실전 업그레이드 매매전략 리포트**를 한국어로 간결하고 명확하게 작성하세요.',
    '구성 (반드시 이 4단락으로 작성, 마크다운 기호 최소화하고 읽기 쉽게):',
    '1. 글로벌·국내 장마감 시황 핵심 진단 (2~3문장)',
    '2. 보유 종목별 업그레이드 실행 전략 (종목마다 핵심 액션·분할익절/트레일링 스탑·손절 기준을 구체적 숫자와 함께 2~3줄씩)',
    '3. 미국 금융 이벤트 & 수급 리스크 대응 체크리스트 (3가지)',
    '4. 다음 거래일 최우선 행동 지침 (1~2문장)',
    '',
    '데이터(JSON):',
    JSON.stringify(compactData),
  ].join('\n');

  try {
    const res = await fetchGeminiSafe(env, PRIMARY_MODEL, {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.35, maxOutputTokens: 1600 },
    }, 15000);
    if (res.ok) {
      const json = JSON.parse(res.text);
      const text = json?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim();
      if (text && text.length > 40) {
        return jsonResponse({ ok: true, engine: PRIMARY_MODEL, aiBriefing: text });
      }
    }
  } catch {
    // 안전 폴백
  }

  return jsonResponse({ ok: true, engine: 'quant-fallback', aiBriefing: fallbackBriefing });
}


// ==========================================
// [v22.5] 매매법 메이커 v1 — 0토큰 결정론 토너먼트 + 자가 성장 스킬 + 선택 Arena 모드
//  · POST /api/maker/generate      { prompt, market?, toggles?, mode?: 'fast'|'arena', recordSkill?, arenaModel? }
//  · GET  /api/maker/skill-state
//  · POST /api/maker/feedback      { action: 'save'|'reject', candidateId?, patterns?, ... }
//  · 학습 원장은 LEARNING_KV 의 maker_skill_state_v1 키만 사용한다(saved_strategies 무손상).
// ==========================================
const MAKER_MAX_PROMPT_CHARS = 300;

function normalizeMakerToggles(input) {
  const t = input && typeof input === 'object' ? input : {};
  return { regimeSwitch: t.regimeSwitch === true, atrStop: t.atrStop === true, volumeFilter: t.volumeFilter === true };
}

async function loadMakerSkillState(env) {
  if (!hasKv(env)) return { state: createDefaultSkillState(), ok: true, hasKv: false, source: 'default' };
  const res = await kvGetJsonStrict(env.LEARNING_KV, MAKER_SKILL_KV_KEY, null);
  if (!res.ok) return { state: createDefaultSkillState(), ok: false, error: 'skill_state_read_failed', hasKv: true, source: 'default' };
  if (res.value === null || res.value === undefined) return { state: createDefaultSkillState(), ok: true, hasKv: true, source: 'default' };
  return { state: normalizeSkillState(res.value), ok: true, hasKv: true, source: 'kv' };
}

async function handleMakerGenerate(request, env) {
  let body;
  try { body = await readJsonLimited(request, 16384); } catch (e) {
    return jsonResponse({ ok: false, error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: e.message === 'payload_too_large' ? '요청 본문이 너무 큽니다(최대 16KB).' : '요청 본문이 JSON이 아닙니다.' }, e.status || 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ ok: false, error: 'invalid_json', message: '요청 본문이 JSON 객체가 아닙니다.' }, 400);
  }
  const prompt = String(body.prompt ?? body.text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAKER_MAX_PROMPT_CHARS);
  if (!prompt) {
    return jsonResponse({ ok: false, error: 'missing_prompt', message: '만들 매매법을 한 줄로 입력해 주세요(예: RSI 매매법 만들어줘).' }, 400);
  }
  const toggles = normalizeMakerToggles(body.toggles || body);
  const marketRaw = String(body.market || '').toUpperCase();
  const market = (marketRaw === 'KR' || marketRaw === 'US') ? marketRaw : undefined;
  const requestedMode = String(body.mode || body.engine || 'fast').toLowerCase() === 'arena' ? 'arena' : 'fast';
  const recordSkill = body.recordSkill !== false;

  const loaded = await loadMakerSkillState(env);
  const skillState = loaded.state;
  let result = runMakerPipeline(prompt, { market, toggles, mode: 'fast' }, skillState);

  const arenaInfo = {
    requested: requestedMode === 'arena',
    attempted: false,
    used: false,
    model: null,
    candidateCount: 0,
    costUsd: null,
    fallbackReason: null,
    billingStatus: requestedMode === 'arena' ? 'not_called' : null,
    rejected: [],
  };

  if (requestedMode === 'arena') {
    if (!hasArenaKey(env)) {
      arenaInfo.fallbackReason = 'missing_arena_key';
      arenaInfo.billingStatus = 'not_called';
    } else {
      const model = sanitizeArenaModel(body.arenaModel || env.MAKER_ARENA_MODEL || MAKER_ARENA_DEFAULT_MODEL);
      arenaInfo.model = model;
      arenaInfo.attempted = true;
      const arenaBody = buildMakerArenaPrompt(result.intent, skillState, result.candidates);
      try {
        const res = await fetchArenaSafe(env, model, arenaBody, 15000);
        if (!res.ok) {
          arenaInfo.status = res.status;
          const isTimeout = res.status === 504 || /timeout|abort/i.test(String(res.text || ''));
          arenaInfo.fallbackReason = res.status === 402 ? 'arena_credits_exhausted' : (isTimeout ? 'arena_timeout' : `arena_http_${res.status}`);
          arenaInfo.billingStatus = res.status === 402 ? 'not_charged_402' : 'unknown';
        } else {
          // 1) 과금 메타데이터를 후보 본문 처리보다 먼저 독립적으로 검증·기록한다.
          let envelope = null;
          try { envelope = JSON.parse(res.text); } catch { envelope = null; }
          const rawCost = envelope && envelope.arena && typeof envelope.arena.costUsd === 'number' && Number.isFinite(envelope.arena.costUsd) && envelope.arena.costUsd >= 0
            ? envelope.arena.costUsd : null;
          arenaInfo.costUsd = rawCost;
          arenaInfo.billingStatus = rawCost === null ? 'unknown' : (rawCost > 0 ? 'charged' : 'reported_zero_cost');

          // 2) Gemini 형식 envelope(content.parts)와 직접 후보 JSON 을 구조적으로 구분한다.
          const envCands = envelope && Array.isArray(envelope.candidates) ? envelope.candidates : null;
          const parts = envCands && envCands[0] && envCands[0].content && Array.isArray(envCands[0].content.parts) ? envCands[0].content.parts : null;
          const isEnvelope = Boolean(parts);
          const payload = isEnvelope
            ? parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\n')
            : (envelope !== null ? envelope : res.text);

          const parsedArena = parseMakerArenaResponse(payload, result.intent);
          arenaInfo.rejected = Array.isArray(parsedArena.rejected) ? parsedArena.rejected : [];
          if (!parsedArena.candidates.length) {
            arenaInfo.fallbackReason = arenaInfo.rejected.some((r) => r && r.index >= 0) ? 'arena_invalid_schema' : 'arena_invalid_json';
          } else {
            result = runMakerPipeline(prompt, {
              market,
              toggles,
              arenaCandidates: parsedArena.candidates,
              arenaMeta: { requested: true, used: true, model, candidateCount: parsedArena.candidates.length },
            }, skillState);
            arenaInfo.used = true;
            arenaInfo.candidateCount = parsedArena.candidates.length;
          }
        }
      } catch (e) {
        // 이미 확인된 과금 정보(billingStatus)는 후속 예외로 덮어쓰지 않는다.
        arenaInfo.fallbackReason = (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) ? 'arena_timeout' : 'arena_request_failed';
        if (arenaInfo.billingStatus === 'not_called' || arenaInfo.billingStatus === null) arenaInfo.billingStatus = 'unknown';
      }
    }
    if (!arenaInfo.used && !result.pipelineSteps.some((s) => s && s.id === 'arena')) {
      result = {
        ...result,
        pipelineSteps: result.pipelineSteps.concat([{
          id: 'arena', label: 'Arena 상위모델 정밀 설계',
          detail: `미사용 · 폴백: ${arenaInfo.fallbackReason || 'fallback'}`, skipped: true,
        }]),
      };
    }
  }

  // ── 자가 성장 스킬 이벤트 반영(생성 + 검증) — 가중치 상승은 [저장] 피드백에서만 일어난다.
  const nowIso = new Date().toISOString();
  const rawOpId = body.operationId ?? body.requestId ?? null;
  const opId = rawOpId !== null && /^[A-Za-z0-9_-]{1,48}$/.test(String(rawOpId)) ? String(rawOpId) : null;
  const exposedPatterns = Array.from(new Set(result.candidates.flatMap((c) => (Array.isArray(c.patterns) ? c.patterns : []))));
  const applyEvolution = (current) => {
    let s = evolveSkillState(current, { type: 'generate', patterns: exposedPatterns, family: result.intent.family, eventId: opId ? `${opId}:generate` : null, now: nowIso });
    s = evolveSkillState(s, {
      type: 'validate', patterns: Array.isArray(result.winner.patterns) ? result.winner.patterns : [],
      score: result.winner.evaluation ? result.winner.evaluation.score : null,
      passed: true, candidateKind: result.winner.kind, family: result.intent.family,
      eventId: opId ? `${opId}:validate` : null, now: nowIso,
    });
    return s;
  };
  let nextState = skillState;
  let beforeState = skillState;
  let skillStatePersisted = false;
  let skillPersistError = null;
  if (recordSkill) {
    if (loaded.hasKv && loaded.ok) {
      const guarded = await withStateMutation(env, MAKER_SKILL_KV_KEY, () => createDefaultSkillState(), ({ value }) => {
        const current = normalizeSkillState(value);
        const next = applyEvolution(current);
        return { write: true, value: next, next, before: current };
      });
      if (!guarded.error && guarded.next) {
        nextState = guarded.next;
        beforeState = guarded.before || skillState;
        skillStatePersisted = true;
      } else {
        nextState = applyEvolution(skillState);
        skillPersistError = guarded.error || 'skill_state_write_failed';
      }
    } else {
      nextState = applyEvolution(skillState);
      if (loaded.hasKv && !loaded.ok) skillPersistError = loaded.error || 'skill_state_read_failed';
    }
  }
  const skillSummary = summarizeSkillState(nextState);
  skillSummary.levelUp = nextState.level > beforeState.level;

  return jsonResponse({
    ok: true,
    requestedMode,
    executedMode: arenaInfo.used ? 'arena' : 'fast',
    mode: arenaInfo.used ? 'arena' : 'fast',
    intent: result.intent,
    candidates: result.candidates,
    winner: result.winner,
    baseline: result.baseline,
    comparison: result.comparison,
    explanation: result.explanation,
    closeTie: result.closeTie,
    tieBreakNote: result.tieBreakNote,
    pipelineSteps: result.pipelineSteps,
    arena: arenaInfo,
    arenaUsed: arenaInfo.used,
    arenaFallbackReason: arenaInfo.fallbackReason,
    skillState: skillSummary,
    skillStatePersisted,
    skillPersistError,
    hasLearningKv: hasKv(env),
    validationStatus: result.validationStatus,
    honest: result.honest,
    generatedAt: nowIso,
  });
}

async function handleMakerSkillState(env) {
  const loaded = await loadMakerSkillState(env);
  if (!loaded.ok) {
    return jsonResponse({ ok: false, error: 'skill_state_read_failed', message: '자가 성장 스킬 상태를 읽지 못했습니다. 잠시 후 다시 시도해 주세요.' }, 503);
  }
  const summary = summarizeSkillState(loaded.state);
  return jsonResponse({
    ok: true,
    hasLearningKv: loaded.hasKv,
    persisted: loaded.hasKv,
    source: loaded.source,
    ...summary,
  });
}

async function handleMakerFeedback(request, env) {
  let body;
  try { body = await readJsonLimited(request, 16384); } catch (e) {
    return jsonResponse({ ok: false, error: e.message === 'payload_too_large' ? 'payload_too_large' : 'invalid_json', message: '요청 본문이 올바르지 않습니다.' }, e.status || 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ ok: false, error: 'invalid_json', message: '요청 본문이 JSON 객체가 아닙니다.' }, 400);
  }
  const rawAction = String(body.action ?? body.feedback ?? body.type ?? '').trim().toLowerCase();
  let action = null;
  if (['save', 'adopt', 'approve', '저장', '보관', '등록'].includes(rawAction)) action = 'save';
  else if (['reject', 'delete', 'remove', '기각', '삭제'].includes(rawAction)) action = 'reject';
  else if (['block', '차단'].includes(rawAction)) action = 'block';
  else if (['unblock', '차단해제'].includes(rawAction)) action = 'unblock';
  if (!action) {
    return jsonResponse({ ok: false, error: 'invalid_action', message: 'action 은 save(저장) 또는 reject(기각) 여야 합니다.' }, 400);
  }
  const srcPatterns = Array.isArray(body.patterns)
    ? body.patterns
    : (body.candidate && Array.isArray(body.candidate.patterns) ? body.candidate.patterns : []);
  const patterns = [];
  for (const p of srcPatterns.slice(0, 8)) {
    const key = String(p == null ? '' : p).trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    if (key && !patterns.includes(key)) patterns.push(key);
  }
  const candidateId = body.candidateId ? String(body.candidateId).slice(0, 48) : null;
  if (!patterns.length && !candidateId) {
    return jsonResponse({ ok: false, error: 'missing_candidate', message: '피드백할 후보(candidateId 또는 patterns)가 필요합니다.' }, 400);
  }
  let eventId = null;
  if (body.eventId !== undefined && body.eventId !== null && body.eventId !== '') {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(body.eventId))) {
      return jsonResponse({ ok: false, error: 'invalid_event_id', message: 'eventId 는 영문·숫자·밑줄(_)·하이픈(-) 1~64자만 허용합니다.' }, 400);
    }
    eventId = String(body.eventId);
  }
  const event = {
    type: action, patterns, candidateId,
    candidateKind: body.candidateKind ? String(body.candidateKind).slice(0, 30) : null,
    family: body.family ? String(body.family).slice(0, 30) : null,
    score: body.score, eventId, now: new Date().toISOString(),
  };

  const loaded = await loadMakerSkillState(env);
  if (loaded.hasKv && !loaded.ok) {
    return jsonResponse({ ok: false, error: 'skill_state_read_failed', message: '자가 성장 스킬 상태를 읽지 못해 피드백을 반영할 수 없습니다(기존 데이터 보존).' }, 503);
  }
  let beforeState = loaded.state;
  let nextState = loaded.state;
  let persisted = false;
  let persistError = null;
  let duplicated = false;
  if (loaded.hasKv) {
    const guarded = await withStateMutation(env, MAKER_SKILL_KV_KEY, () => createDefaultSkillState(), ({ value }) => {
      const cur = normalizeSkillState(value);
      const next = evolveSkillState(cur, event);
      const changed = JSON.stringify(cur) !== JSON.stringify(next);
      return { write: changed, value: next, next, before: cur, changed };
    });
    if (guarded.error) {
      persistError = guarded.error;
      nextState = evolveSkillState(loaded.state, event);
    } else {
      nextState = guarded.next || guarded.value || loaded.state;
      beforeState = guarded.before || loaded.state;
      persisted = guarded.write === true;
      duplicated = guarded.changed === false;
    }
  } else {
    nextState = evolveSkillState(loaded.state, event);
  }

  const summary = summarizeSkillState(nextState);
  summary.levelUp = nextState.level > beforeState.level;
  return jsonResponse({
    ok: true,
    action,
    candidateId,
    appliedPatterns: patterns,
    weightDeltas: diffSkillWeights(beforeState, nextState, patterns),
    skillState: summary,
    duplicated: Boolean(duplicated),
    persisted,
    skillStatePersisted: persisted,
    persistError,
    hasLearningKv: loaded.hasKv,
    libraryUntouched: true,
    note: '학습 원장(maker_skill_state_v1)만 갱신했습니다 — 기존 매매법 보관함(saved_strategies)은 건드리지 않습니다.',
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/' || url.pathname === '') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      return jsonResponse({
        service: 'yt-strategy-extractor',
        version: VERSION,
        status: 'ok',
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        hasArenaKey: hasArenaKey(env),
        hasYoutubeApiKey: Boolean(env.YOUTUBE_API_KEY),
        hasLearningKv: hasKv(env),
        model: PRIMARY_MODEL,
        fallbackModels: MODELS.slice(1),
        endpoints: [
          'GET /', 'POST /api/extract-strategy', 'POST /api/extract-strategy-arena', 'POST /api/extract-video-metadata', 'POST /api/feedback', 'GET /api/learning-stats',
          'GET /api/strategies', 'POST /api/strategies', 'POST /api/strategies/preflight', 'DELETE /api/strategies/:id', 'POST /api/strategies/duplicates/preview', 'POST /api/strategies/merge',
          'POST /api/maker/generate', 'GET /api/maker/skill-state', 'POST /api/maker/feedback',
          'GET /api/portfolio', 'POST /api/portfolio', 'DELETE /api/portfolio/:id',
          'POST /api/upgrade-strategy',
          'GET /api/auth/status', 'POST /api/auth/setup', 'POST /api/auth/login', 'POST /api/auth/disable',
          'GET /api/alerts/config', 'POST /api/alerts/config', 'POST /api/alerts/test', 'POST /api/alerts/run-now',
          'GET /api/hf/config', 'POST /api/hf/config', 'POST /api/hf/sentiment', 'POST /api/hf/forecast',
          'POST /api/system/deep-audit',
          'GET /api/trade/status', 'POST /api/trade/kill-switch', 'POST /api/trade/mode', 'POST /api/trade/mode',
          'GET /api/paper-trade', 'POST /api/paper-trade/config', 'POST /api/paper-trade/buy', 'POST /api/paper-trade/evaluate', 'DELETE /api/paper-trade/:id',
          'GET /api/auto-trade/balance', 'GET /api/auto-trade/positions', 'POST /api/auto-trade/positions', 'GET /api/auto-trade/history', 'POST /api/auto-trade/sell', 'GET /api/auto-trade/rules', 'POST /api/auto-trade/rules', 'PATCH /api/auto-trade/rules/:id', 'DELETE /api/auto-trade/rules/:id', 'POST /api/auto-trade/execute',
          'GET /api/paper-candle/status', 'POST /api/paper-candle/tick',
          'GET /api/evolution', 'POST /api/evolution/promote', 'POST /api/evolution/rollback', 'POST /api/evolution/self-test',
        ],
      });
    }

    // ── v14.0 개인 PIN 잠금 & panva/jose JWT 보안 인증 라우트 ──
    if (url.pathname === '/api/auth/status') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleAuthStatus(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/auth/setup') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleAuthSetup(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/auth/login') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleAuthLogin(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/auth/disable') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleAuthDisable(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    // ── 보호 API 전역 JWT 인증 가드 (보안 잠금 활성 시 미인증 접근 401 차단) ──
    const isProtectedRoute =
      url.pathname.startsWith('/api/portfolio') ||
      url.pathname.startsWith('/api/paper-trade') ||
      url.pathname.startsWith('/api/auto-trade') ||
      url.pathname === '/api/trade/kill-switch' ||
      url.pathname === '/api/trade/mode' ||
      // [v22.15] 페이퍼 캔들 상태(읽기) — 틱(POST)은 핸들러 내부에서 PIN JWT 또는 내부 크론 토큰을 자체 검증한다.
      (url.pathname.startsWith('/api/paper-candle') && url.pathname !== '/api/paper-candle/tick') ||
      url.pathname.startsWith('/api/alerts') ||
      (url.pathname === '/api/hf/config' && method !== 'GET') ||
      (url.pathname.startsWith('/api/strategies') && method !== 'GET') ||
      // [v22.1] 학습·진화 상태를 바꾸는 쓰기 경로도 보호한다(활성 프롬프트·학습 데이터 오염 방지).
      (url.pathname.startsWith('/api/evolution') && method !== 'GET') ||
      (url.pathname.startsWith('/api/maker') && method !== 'GET') ||
      (url.pathname === '/api/feedback' && method !== 'GET') ||
      (url.pathname === '/api/upgrade-strategy' && method !== 'GET');
    if (isProtectedRoute) {
      const authDenied = await requireAuthIfEnabled(request, env, jsonResponse);
      if (authDenied) return authDenied;
    }

    // ── v19.0 Zod 기반 10대 전 계층 심층 자가진단 라우트 ──
    if (url.pathname === '/api/system/deep-audit') {
      if (method !== 'POST' && method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleSystemDeepAudit(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    // ── v18.0 허깅페이스(Hugging Face) 금융 AI 라우트 ──
    if (url.pathname === '/api/hf/config') {
      try {
        if (method === 'GET') return await handleGetHfConfig(env, jsonResponse);
        if (method === 'POST') return await handleSaveHfConfig(request, env, jsonResponse);
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/hf/sentiment') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleHfSentiment(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/hf/forecast') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleHfForecast(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    // ── v15.0 장중 5분 Cron 자동감시 & 텔레그램 실시간 알림 라우트 ──
    if (url.pathname === '/api/alerts/config') {
      try {
        if (method === 'GET') return await handleGetAlertsConfig(env, jsonResponse);
        if (method === 'POST') return await handleSaveAlertsConfig(request, env, jsonResponse);
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/alerts/test') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleTestAlert(env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/alerts/run-now') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleRunMonitorNow(env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    // ── A·B·C 통합 매매 실행 & 6중 안전 킬스위치 라우트 ──
    if (url.pathname === '/api/trade/status') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        const denied = await requireAuthIfEnabled(request, env, jsonResponse);
        return await handleTradeStatus(env, jsonResponse, !denied);
      } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/trade/kill-switch') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleKillSwitch(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/trade/mode') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleToggleKisMode(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/trade/daytrading-screen') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleScreenDayTradingCandidates(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/trade/zero-overnight') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleZeroOvernightExecution(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/paper-trade') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleGetPaperAccount(env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/paper-trade/config') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleResetPaperAccount(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/paper-trade/buy') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePaperBuy(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/paper-trade/evaluate') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePaperEvaluate(env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname.startsWith('/api/paper-trade/')) {
      if (method !== 'DELETE') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        const pid = url.pathname.slice('/api/paper-trade/'.length);
        return await handlePaperClosePosition(pid, env, jsonResponse);
      } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/auto-trade/balance') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleKisBalance(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    // [v22.14] 보유종목(KIS inquire-balance output1) 읽기 전용 조회 — 손절/익절/장마감 기준 점검
    if (url.pathname === '/api/auto-trade/positions') {
      if (method !== 'GET' && method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleKisPositions(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    // [v22.17] 📜 체결·손익 내역 — KIS 국내주식 주문체결조회(읽기 전용 GET, PIN 필수) + 감사 로그 폴백
    if (url.pathname === '/api/auto-trade/history') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleKisOrderHistory(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    // [v22.14] 국내주식 KIS 매도 주문 (실전 TTTC0801U / 모의 VTTC0801U, dryRun 지원)
    if (url.pathname === '/api/auto-trade/sell') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleKisSellOrder(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/auto-trade/rules') {
      try {
        if (method === 'GET') return await handleGetAutoTradeRules(request, env, jsonResponse);
        if (method === 'POST') return await handleSaveAutoTradeRule(request, env, jsonResponse);
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname.startsWith('/api/auto-trade/rules/')) {
      try {
        const rid = url.pathname.slice('/api/auto-trade/rules/'.length);
        if (method === 'PATCH') return await handleToggleAutoTradeRule(rid, request, env, jsonResponse);
        if (method === 'DELETE') return await handleDeleteAutoTradeRule(rid, request, env, jsonResponse);
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/auto-trade/execute') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleExecuteAutoTrade(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    // ── v22.15 페이퍼 캔들 엔진(가상 원장 전용 · 실주문 0%) ──
    if (url.pathname === '/api/paper-candle/status') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePaperCandleStatus(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/paper-candle/tick') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePaperCandleTick(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    if (url.pathname === '/api/portfolio') {
      try {
        if (method === 'GET') return await handleGetPortfolio(env);
        if (method === 'POST') return await handleSavePortfolio(request, env);
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname.startsWith('/api/portfolio/')) {
      if (method !== 'DELETE') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        const hid = url.pathname.slice('/api/portfolio/'.length);
        return await handleDeletePortfolio(hid, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/upgrade-strategy') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleUpgradeStrategy(request, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/extract-strategy') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleExtract(request, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    // Arena API(api.arena.ai) 테스트 전용 경로 — 기본 Gemini 경로(/api/extract-strategy)는 그대로 유지
    if (url.pathname === '/api/extract-strategy-arena') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleExtract(request, env, 'arena');
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/extract-video-metadata') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleVideoMetadata(request, env); }
      catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    if (url.pathname === '/api/feedback') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleFeedback(request, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/learning-stats') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        return await handleLearningStats(env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/strategies') {
      try {
        if (method === 'GET') return await handleGetStrategies(request, env);
        if (method === 'POST') return await handleSaveStrategy(request, env);
        return jsonResponse({ error: 'method_not_allowed' }, 405);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/strategies/preflight') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePreflightStrategy(request, env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    if (url.pathname === '/api/strategies/duplicates/preview') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePreviewDuplicates(request, env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    if (url.pathname === '/api/strategies/merge') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleMergeStrategiesPreview(request, env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    if (url.pathname.startsWith('/api/strategies/')) {
      if (method !== 'DELETE') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try {
        const sid = url.pathname.slice('/api/strategies/'.length);
        return await handleDeleteStrategy(sid, env);
      } catch (e) {
        return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500);
      }
    }

    if (url.pathname === '/api/fvg-report/latest') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleGetFvgReportLatest(env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/fvg-report/by-date') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleGetFvgReportByDate(url.searchParams.get('date'), env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/fvg-report/run') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleRunFvgReportNow(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/fvg-report/config') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleSaveFvgReportConfig(request, env, jsonResponse); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    // ── v22.5 매매법 메이커 (0토큰 결정론 + 자가 성장 스킬 + 선택 Arena 모드) ──
    if (url.pathname === '/api/maker/generate') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleMakerGenerate(request, env); } catch (e) { return jsonResponse({ ok: false, error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/maker/skill-state') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleMakerSkillState(env); } catch (e) { return jsonResponse({ ok: false, error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/maker/feedback') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleMakerFeedback(request, env); } catch (e) { return jsonResponse({ ok: false, error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    if (url.pathname === '/api/evolution') {
      if (method !== 'GET') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleGetEvolution(env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/evolution/promote') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handlePromoteEvolution(request, env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/evolution/rollback') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleRollbackEvolution(request, env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }
    if (url.pathname === '/api/evolution/self-test') {
      if (method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405);
      try { return await handleSelfTestEvolution(env); } catch (e) { return jsonResponse({ error: 'internal_error', message: String(e?.message || e).slice(0, 300) }, 500); }
    }

    return jsonResponse({ error: 'not_found' }, 404);
  },

  /** Cloudflare Workers Cron 진입점: 1분 페이퍼 캔들 틱 + 5분 감시 + 매일 16:00 KST FVG 리포트 + 선택 06:30 KST 미국장 리포트 */
  async scheduled(event, env, ctx) {
    const cronExpr = String(event?.cron || '');
    // [v22.20] 페이퍼 캔들 Arena 장후 1회 배치(15:40 KST) — 제안 전용(실주문·자동반영 0 · paper_candle:arena:* KV 격리)
    if (cronExpr === '40 6 * * 1-5') {
      ctx.waitUntil(runPaperCandleArenaDaily(env, { trigger: 'cron' }).catch(() => {}));
      return;
    }
    // [v22.16] 페이퍼 캔들 1분 틱 — 가상 원장 전용(runPaperCandleTick 은 실주문 경로 0줄 · paper_candle:* KV 격리)
    if (cronExpr === '*/1 0-6 * * 1-5') {
      ctx.waitUntil(runPaperCandleTick(env, { trigger: 'cron' }).catch(() => {}));
      return;
    }
    if (cronExpr === '0 7 * * 1-5') {
      ctx.waitUntil(generateAndStoreFvgDailyReport(env, { trigger: 'cron_16kst', market: 'ALL' }).catch(() => {}));
      return;
    }
    if (cronExpr === '30 21 * * 0-4') {
      ctx.waitUntil(generateAndStoreFvgDailyReport(env, { trigger: 'cron_0630kst', market: 'US' }).catch(() => {}));
      return;
    }
    ctx.waitUntil(runScheduledMonitor(env, { force: false }).catch(() => {}));
  },
};
