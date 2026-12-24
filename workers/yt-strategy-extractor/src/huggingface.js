// ==========================================================================
// src/huggingface.js — 허깅페이스(Hugging Face) 금융 AI 3대장 엔진 (v18.0)
// 1순위: snunlp/KR-FinBert-SC (국내) & ProsusAI/finbert (미국) 뉴스 호재/악재 감성 필터
// 2순위: amazon/chronos 호환 + 500회 부트스트랩 향후 10거래일 확률 주가 밴드 (P10/P50/P90)
// 3순위: openai/whisper-large-v3-turbo (HF Router v1) + Gemini 2.5 오디오 자동 폴백
// 보안 : HF_TOKEN은 AES-GCM-256 암호화 저장 또는 Cloudflare Secret 사용 (원문 노출 금지)
// ==========================================================================

import Decimal from 'decimal.js';
import pRetry from 'p-retry';
import { encryptSensitive, decryptSensitive } from './security.js';

const HF_CONFIG_KEY = 'hf_config_v1';
const HF_ROUTER_BASE = 'https://router.huggingface.co';
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  'Accept': 'application/json,application/xml,text/xml,text/plain,*/*',
};

// 한국어 금융 전문 호재/악재 사전 (HF_TOKEN 미등록 또는 콜드 스타트 시 0.1초 무중단 폴백)
const KR_POS_WORDS = [
  '상승', '급등', '신고가', '호실적', '어닝서프라이즈', '흑자전환', '수주', '계약 체결', '목표가 상향',
  '매수 의견', '성장', '호조', '돌파', '강세', '최대 실적', '자사주 소각', '배당 확대', '외국인 순매수',
  '기관 매수', '승인', '허가', '인수', '협약', '독점', '확대', '개선', '반등', '기대감', '수혜', '랠리',
];
const KR_NEG_WORDS = [
  '하락', '급락', '신저가', '어닝쇼크', '적자전환', '적자 확대', '유상증자', '감자', '목표가 하향',
  '매도 의견', '부진', '약세', '우려', '악재', '소송', '횡령', '배임', '거래정지', '상장폐지',
  '리콜', '관세', '제재', '하회', '축소', '지연', '취소', '파업', '손실', '경고', '압수수색', '조사',
];
const EN_POS_WORDS = [
  'surge', 'rally', 'beat', 'beats', 'record', 'upgrade', 'upgraded', 'buyback', 'growth', 'strong',
  'bullish', 'breakout', 'outperform', 'deal', 'contract', 'approval', 'partnership', 'soar', 'gain', 'profit', 'raises guidance',
];
const EN_NEG_WORDS = [
  'plunge', 'drop', 'miss', 'misses', 'downgrade', 'downgraded', 'loss', 'lawsuit', 'probe', 'investigation',
  'recall', 'tariff', 'ban', 'warning', 'bearish', 'slump', 'cut', 'cuts guidance', 'layoff', 'dilution', 'weak', 'fall',
];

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

async function resolveHfConfig(env) {
  if (env?.HF_TOKEN && String(env.HF_TOKEN).trim().length >= 8) {
    return {
      configured: true,
      source: 'env_secret',
      token: String(env.HF_TOKEN).trim(),
      chronosEndpoint: String(env.HF_CHRONOS_URL || '').trim(),
    };
  }
  const stored = await kvGet(env, HF_CONFIG_KEY, null);
  if (!stored || !stored.encToken) {
    return { configured: false, source: 'fallback', token: '', chronosEndpoint: '' };
  }
  const token = (await decryptSensitive(env, stored.encToken)).trim();
  return {
    configured: Boolean(token),
    source: token ? 'kv_encrypted' : 'fallback',
    token,
    chronosEndpoint: String(stored.chronosEndpoint || '').trim(),
  };
}

/** GET /api/hf/config */
export async function handleGetHfConfig(env, jsonResponse) {
  const cfg = await resolveHfConfig(env);
  const masked = cfg.token ? `${cfg.token.slice(0, 5)}****${cfg.token.slice(-4)}` : '';
  return jsonResponse({
    ok: true,
    configured: cfg.configured,
    source: cfg.source,
    maskedToken: masked,
    hasChronosEndpoint: Boolean(cfg.chronosEndpoint),
    models: {
      sentimentKr: 'snunlp/KR-FinBert-SC',
      sentimentUs: 'ProsusAI/finbert',
      forecast: 'amazon/chronos + 500-path Bootstrap Fan',
      transcribe: 'openai/whisper-large-v3-turbo',
    },
  });
}

/** POST /api/hf/config — HF_TOKEN AES-GCM 암호화 저장 */
export async function handleSaveHfConfig(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const token = String(body?.hfToken || '').trim();
  const chronosEndpoint = String(body?.chronosEndpoint || '').trim().slice(0, 300);

  if (token && !token.startsWith('hf_')) {
    return jsonResponse({ error: 'invalid_token', message: 'Hugging Face 토큰은 보통 "hf_"로 시작합니다. 올바른 Access Token을 입력해 주세요.' }, 400);
  }
  if (chronosEndpoint && !/^https:\/\/[a-z0-9.-]+/i.test(chronosEndpoint)) {
    return jsonResponse({ error: 'invalid_endpoint', message: 'Chronos 엔드포인트는 https:// 주소만 허용됩니다.' }, 400);
  }

  const prev = await kvGet(env, HF_CONFIG_KEY, {});
  const next = {
    encToken: token ? await encryptSensitive(env, token) : (prev.encToken || ''),
    chronosEndpoint: chronosEndpoint || prev.chronosEndpoint || '',
    updatedAt: new Date().toISOString(),
  };
  if (!next.encToken) {
    return jsonResponse({ error: 'missing_token', message: 'Hugging Face Access Token(hf_...)을 입력해 주세요.' }, 400);
  }
  await kvPut(env, HF_CONFIG_KEY, next);
  return jsonResponse({
    ok: true,
    configured: true,
    message: '🤗 Hugging Face Access Token을 AES-GCM-256으로 암호화하여 안전하게 저장했습니다!',
  });
}

// ==========================================================================
// 1순위: 실시간 금융 뉴스 수집 + KR-FinBert-SC / ProsusAI/finbert 감성 필터
// ==========================================================================
function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchStockNewsHeadlines(name, code, market) {
  const isKr = market !== 'US';
  const items = [];
  const cleanCode = String(code || '').replace(/\.(KS|KQ)$/i, '').trim();

  // 1) 국내 종목: 네이버 증권 공식 JSON 뉴스 API (Cloudflare Workers에서 100% 안정)
  if (isKr && /^\d{6}$/.test(cleanCode)) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(`https://m.stock.naver.com/api/news/stock/${cleanCode}?pageSize=10&page=1`, {
        headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'], Accept: 'application/json' },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const groups = Array.isArray(data) ? data : [];
        for (const g of groups) {
          const list = Array.isArray(g?.items) ? g.items : (g?.title ? [g] : []);
          for (const it of list) {
            const title = decodeXmlEntities(it?.title || it?.tit || '');
            if (title && title.length >= 6) {
              const oid = it?.officeId || '';
              const aid = it?.articleId || '';
              const link = oid && aid ? `https://n.news.naver.com/mnews/article/${oid}/${aid}` : (it?.link || '');
              items.push({ title: title.slice(0, 140), link, pubDate: String(it?.datetime || '') });
            }
            if (items.length >= 10) break;
          }
          if (items.length >= 10) break;
        }
      }
    } catch {}
  }

  // 2) 미국 종목(또는 국내 폴백): Yahoo Finance 공식 뉴스 검색 JSON API
  if (items.length < 3) {
    try {
      const yq = isKr ? (cleanCode ? `${cleanCode}.KS` : (name || code)) : (code || name);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(
        `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(yq)}&quotesCount=0&newsCount=10`,
        { headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'], Accept: 'application/json' }, signal: ctrl.signal }
      );
      clearTimeout(timer);
      if (res.ok) {
        const d = await res.json();
        const news = Array.isArray(d?.news) ? d.news : [];
        for (const n of news) {
          const title = decodeXmlEntities(n?.title || '');
          if (title && title.length >= 6) {
            items.push({
              title: title.slice(0, 140),
              link: String(n?.link || ''),
              pubDate: n?.providerPublishTime ? new Date(n.providerPublishTime * 1000).toISOString() : '',
            });
          }
          if (items.length >= 10) break;
        }
      }
    } catch {}
  }

  // 3) 3차 폴백: Google News RSS
  if (items.length === 0) {
    const q = isKr ? `${name || code} 주식` : `${code || name} stock`;
    const rssUrl = isKr
      ? `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`
      : `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5500);
      const res = await fetch(rssUrl, { headers: BROWSER_HEADERS, signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const xml = await res.text();
        const re = /<item>([\s\S]*?)<\/item>/gi;
        let m;
        while ((m = re.exec(xml)) !== null && items.length < 10) {
          const block = m[1];
          const titleM = block.match(/<title>([\s\S]*?)<\/title>/i);
          const linkM = block.match(/<link>([\s\S]*?)<\/link>/i);
          const dateM = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
          const title = decodeXmlEntities(titleM ? titleM[1] : '');
          if (title && title.length >= 6) {
            items.push({ title: title.slice(0, 140), link: decodeXmlEntities(linkM ? linkM[1] : ''), pubDate: decodeXmlEntities(dateM ? dateM[1] : '') });
          }
        }
      }
    } catch {}
  }

  return items.slice(0, 10);
}

function lexiconScoreHeadline(title, market) {
  const text = String(title || '').toLowerCase();
  const posList = market === 'US' ? EN_POS_WORDS : KR_POS_WORDS;
  const negList = market === 'US' ? EN_NEG_WORDS : KR_NEG_WORDS;
  let posHits = 0;
  let negHits = 0;
  for (const w of posList) if (text.includes(w.toLowerCase())) posHits++;
  for (const w of negList) if (text.includes(w.toLowerCase())) negHits++;

  if (posHits > negHits) {
    const conf = Math.min(0.92, 0.58 + (posHits - negHits) * 0.14);
    return { label: 'positive', score: Math.round(conf * 100), confidence: Number(conf.toFixed(2)) };
  }
  if (negHits > posHits) {
    const conf = Math.min(0.92, 0.58 + (negHits - posHits) * 0.14);
    return { label: 'negative', score: -Math.round(conf * 100), confidence: Number(conf.toFixed(2)) };
  }
  return { label: 'neutral', score: 0, confidence: 0.55 };
}

function normalizeHfLabel(rawLabel) {
  const s = String(rawLabel || '').toLowerCase();
  if (s.includes('pos') || s === 'label_2') return 'positive';
  if (s.includes('neg') || s === 'label_0') return 'negative';
  return 'neutral';
}

async function runHfFinbertBatch(headlines, market, token) {
  const model = market === 'US' ? 'ProsusAI/finbert' : 'snunlp/KR-FinBert-SC';
  const url = `${HF_ROUTER_BASE}/hf-inference/models/${model}`;
  const texts = headlines.map((h) => h.title);
  let lastErr = '';

  // 1차 시도: 공식 HF Inference Router (FinBERT 전용, 최신 규격: options 필드 제거 + x-wait-for-model 헤더)
  try {
    const data = await pRetry(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 9000);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'x-wait-for-model': 'true',
          },
          body: JSON.stringify({ inputs: texts }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          const errTxt = (await res.text().catch(() => '')).slice(0, 120);
          throw new Error(`HTTP ${res.status} ${errTxt}`);
        }
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    }, { retries: 1, minTimeout: 400 });

    if (Array.isArray(data) && data.length === texts.length) {
      return {
        model,
        scored: data.map((row) => {
          const candidates = Array.isArray(row) ? row : [row];
          let pos = 0, neg = 0, neu = 0;
          candidates.forEach((c) => {
            const lbl = normalizeHfLabel(c?.label);
            const sc = Number(c?.score) || 0;
            if (lbl === 'positive') pos += sc;
            else if (lbl === 'negative') neg += sc;
            else neu += sc;
          });
          const topLabel = pos >= neg && pos >= neu ? 'positive' : (neg >= pos && neg >= neu ? 'negative' : 'neutral');
          const net = Math.round((pos - neg) * 100);
          return {
            label: topLabel,
            score: net,
            confidence: Number(Math.max(pos, neg, neu).toFixed(2)),
          };
        }),
      };
    }
    lastErr = 'unexpected_finbert_shape';
  } catch (e) {
    lastErr = String(e?.message || e).slice(0, 140);
  }

  // 2차 시도: HF Router v1 공식 OpenAI 호환 Chat API (KR-FinBert 미지원 시 HF 오픈소스 LLM 금융 감성 판별)
  const chatModel = 'Qwen/Qwen2.5-7B-Instruct';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 11000);
    const numbered = texts.map((t, i) => `${i + 1}. ${t}`).join('\n');
    const res = await fetch(`${HF_ROUTER_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: chatModel,
        temperature: 0,
        max_tokens: 450,
        messages: [
          {
            role: 'system',
            content: 'You are a strict financial sentiment classifier. Return ONLY a JSON array of objects [{"label":"positive"|"neutral"|"negative","score":integer from -100 to 100}] matching the exact count and order of headlines. No markdown.',
          },
          { role: 'user', content: numbered },
        ],
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const et = (await res.text().catch(() => '')).slice(0, 120);
      throw new Error(`HF Chat HTTP ${res.status} ${et}`);
    }
    const cd = await res.json();
    const rawContent = String(cd?.choices?.[0]?.message?.content || '').trim();
    const m = rawContent.match(/\[[\s\S]*\]/);
    if (m) {
      const arr = JSON.parse(m[0]);
      if (Array.isArray(arr) && arr.length === texts.length) {
        return {
          model: `${chatModel} (HF Router Finance)`,
          scored: arr.map((it) => {
            const lbl = normalizeHfLabel(it?.label);
            const sc = Math.max(-100, Math.min(100, Math.round(Number(it?.score) || (lbl === 'positive' ? 60 : lbl === 'negative' ? -60 : 0))));
            return { label: lbl, score: sc, confidence: Number((Math.min(0.95, 0.55 + Math.abs(sc) / 250)).toFixed(2)) };
          }),
        };
      }
    }
    throw new Error('hf_chat_parse_failed');
  } catch (e2) {
    throw new Error(`FinBERT(${lastErr}) / HF-Chat(${String(e2?.message || e2).slice(0, 100)})`);
  }
}

/** Gemini 2.5 Flash 금융 뉴스 정밀 감성 분석 (HF HTTP 402/지연 시 0원 고정밀 AI 폴백) */
async function runGeminiFinanceSentiment(headlines, market, env) {
  if (!env?.GEMINI_API_KEY) throw new Error('no_gemini_key');
  const numbered = headlines.map((h, i) => `${i + 1}. ${h.title}`).join('\n');
  const gUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(gUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: `당신은 기관 투자자 금융 뉴스 감성 분석 AI입니다. 아래 ${market === 'US' ? '미국' : '국내'} 주식 뉴스 헤드라인 ${headlines.length}개의 주가 영향(호재/중립/악재)을 정확히 판별해 JSON 배열만 출력하세요.\n형식: [{"label":"positive"|"neutral"|"negative","score":-100~100 정수}]\n설명이나 마크다운 없이 정확히 ${headlines.length}개 항목의 JSON 배열만 출력하세요.\n\n${numbered}`,
          }],
        }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const gd = await res.json();
    const raw = String(gd?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    const m = raw.match(/\[[\s\S]*\]/);
    if (!m) throw new Error('gemini_json_missing');
    const arr = JSON.parse(m[0]);
    if (!Array.isArray(arr) || arr.length !== headlines.length) throw new Error('gemini_count_mismatch');
    return arr.map((it) => {
      const lbl = normalizeHfLabel(it?.label);
      const sc = Math.max(-100, Math.min(100, Math.round(Number(it?.score) || (lbl === 'positive' ? 55 : lbl === 'negative' ? -55 : 0))));
      return { label: lbl, score: sc, confidence: Number(Math.min(0.96, 0.62 + Math.abs(sc) / 260).toFixed(2)) };
    });
  } finally {
    clearTimeout(timer);
  }
}

/** POST /api/hf/sentiment */
export async function handleHfSentiment(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const name = String(body?.name || body?.query || '').trim().slice(0, 50);
  const code = String(body?.code || body?.symbol || '').trim().slice(0, 20);
  const market = String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  if (!name && !code) return jsonResponse({ error: 'missing_stock', message: '종목명 또는 코드가 필요합니다.' }, 400);

  const [headlines, hfCfg] = await Promise.all([
    fetchStockNewsHeadlines(name, code, market),
    resolveHfConfig(env),
  ]);

  if (!headlines.length) {
    return jsonResponse({
      ok: true,
      stock: { name: name || code, code, market },
      modelUsed: hfCfg.configured ? (market === 'US' ? 'ProsusAI/finbert' : 'snunlp/KR-FinBert-SC') : '금융 감성 사전 (뉴스 없음)',
      usedHuggingFace: false,
      overallScore: 0,
      verdict: '최근 관련 뉴스 부족 (중립)',
      isDangerAlert: false,
      counts: { positive: 0, neutral: 0, negative: 0 },
      articles: [],
    });
  }

  let scoredList = null;
  let modelUsed = market === 'US' ? 'Finance Lexicon Fallback (HF_TOKEN 미등록)' : '한국 금융 감성 사전 폴백 (HF_TOKEN 미등록)';
  let usedHuggingFace = false;
  let hfDebug = '';

  if (hfCfg.configured && hfCfg.token) {
    try {
      const hfRes = await runHfFinbertBatch(headlines, market, hfCfg.token);
      scoredList = hfRes.scored;
      modelUsed = `Hugging Face · ${hfRes.model}`;
      usedHuggingFace = true;
    } catch (e) {
      hfDebug = String(e?.message || e).slice(0, 160);
    }
  }

  // HF 미연동 또는 HTTP 402/지연 시 Gemini 2.5 Flash 금융 AI로 고정밀 자동 폴백!
  if (!scoredList && env?.GEMINI_API_KEY) {
    try {
      scoredList = await runGeminiFinanceSentiment(headlines, market, env);
      modelUsed = 'Gemini 2.5 Flash 금융 감성 AI (자동 고성능 폴백)';
    } catch {
      modelUsed = '금융 감성 사전 자동 폴백';
    }
  }

  if (!scoredList) {
    scoredList = headlines.map((h) => lexiconScoreHeadline(h.title, market));
  }

  let sum = 0;
  const counts = { positive: 0, neutral: 0, negative: 0 };
  const articles = headlines.map((h, idx) => {
    const s = scoredList[idx] || { label: 'neutral', score: 0, confidence: 0.5 };
    sum += s.score;
    counts[s.label] = (counts[s.label] || 0) + 1;
    return {
      title: h.title,
      link: h.link,
      pubDate: h.pubDate,
      label: s.label,
      labelKo: s.label === 'positive' ? '호재' : (s.label === 'negative' ? '악재' : '중립'),
      score: s.score,
      confidence: s.confidence,
    };
  });

  const overallScore = Math.max(-100, Math.min(100, Math.round(sum / articles.length)));
  let verdict = '중립 (특이 악재 없음)';
  if (overallScore >= 35) verdict = '강한 호재 우세 🟢';
  else if (overallScore >= 12) verdict = '긍정 뉴스 우위 🟢';
  else if (overallScore <= -35) verdict = '강한 악재 경고 🚨 (매수 주의)';
  else if (overallScore <= -12) verdict = '악재 뉴스 우위 ⚠️';

  return jsonResponse({
    ok: true,
    stock: { name: name || code, code, market },
    modelUsed,
    usedHuggingFace,
    hfDebug: hfDebug || undefined,
    overallScore,
    verdict,
    isDangerAlert: overallScore <= -30 || counts.negative >= 4,
    counts,
    articles,
  });
}

// ==========================================================================
// 2순위: 향후 10거래일 AI 시계열 확률 주가 밴드 (Chronos 호환 + 500회 부트스트랩)
// ==========================================================================
async function fetchCloseSeries1Y(symbol) {
  const res = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1d&includePrePost=false`,
    { headers: BROWSER_HEADERS }
  );
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const d = await res.json();
  const r0 = d?.chart?.result?.[0];
  const closes = (r0?.indicators?.quote?.[0]?.close || []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
  const price = Number(r0?.meta?.regularMarketPrice) || closes[closes.length - 1];
  return { closes, currentPrice: price };
}

function nextBusinessDays(count) {
  const out = [];
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  while (out.length < count) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) {
      out.push(d.toISOString().slice(5, 10));
    }
  }
  return out;
}

function percentileSorted(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.floor((sortedArr.length - 1) * p)));
  return sortedArr[idx];
}

/** POST /api/hf/forecast */
export async function handleHfForecast(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const rawSym = String(body?.symbol || body?.code || '').trim();
  const market = String(body?.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const horizon = Math.max(5, Math.min(15, Math.floor(Number(body?.horizon) || 10)));
  const targetPrice = Number(body?.targetPrice) || 0;
  const stopLoss = Number(body?.stopLoss) || 0;
  if (!rawSym) return jsonResponse({ error: 'missing_symbol', message: '종목 심볼이 필요합니다.' }, 400);

  const symbol = market === 'KR' && /^\d{6}$/.test(rawSym) ? `${rawSym}.KS` : rawSym;
  const [{ closes, currentPrice }, hfCfg] = await Promise.all([
    fetchCloseSeries1Y(symbol),
    resolveHfConfig(env),
  ]);
  if (closes.length < 30) {
    return jsonResponse({ error: 'insufficient_data', message: '시계열 예측에 필요한 과거 일봉 데이터가 부족합니다.' }, 400);
  }

  let engineUsed = 'Chronos-Compatible 500-Path Empirical Bootstrap (Decimal.js)';
  let customForecast = null;
  let chronosDebug = '';

  // 사용자가 커스텀 HF Chronos Space/Endpoint를 등록한 경우 우선 호출
  // 1) 순정 Gradio 5/6 Space (*.hf.space) 공식 /gradio_api/call/predict SSE 정밀 파싱
  // 2) 커스텀 FastAPI 엔드포인트 (/predict)도 함께 지원
  if (hfCfg.chronosEndpoint && hfCfg.token) {
    try {
      const ep = hfCfg.chronosEndpoint.replace(/\/+$/, '');
      const ctxSlice = closes.slice(-120);
      const isGradioSpace = /\.hf\.space(\/|$)/i.test(ep) || /\/gradio_api\//i.test(ep) || !ep.endsWith('/predict');

      if (isGradioSpace) {
        const base = ep.replace(/\/predict$/i, '').replace(/\/gradio_api\/call\/predict$/i, '');
        const callUrl = `${base}/gradio_api/call/predict`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 22000);
        try {
          const r1 = await fetch(callUrl, {
            method: 'POST',
            headers: { Authorization: `Bearer ${hfCfg.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: [JSON.stringify(ctxSlice), horizon] }),
            signal: ctrl.signal,
          });
          if (!r1.ok) {
            chronosDebug = `Gradio POST HTTP ${r1.status} ${(await r1.text().catch(() => '')).slice(0, 100)}`;
          } else {
            const j1 = await r1.json();
            const eventId = j1?.event_id;
            if (!eventId) {
              chronosDebug = 'missing_gradio_event_id';
            } else {
              const r2 = await fetch(`${callUrl}/${encodeURIComponent(eventId)}`, {
                headers: { Authorization: `Bearer ${hfCfg.token}`, Accept: 'text/event-stream,application/json,*/*' },
                signal: ctrl.signal,
              });
              if (!r2.ok) {
                chronosDebug = `Gradio GET HTTP ${r2.status}`;
              } else {
                const sseText = await r2.text();
                // Gradio 5/6 SSE 스트림의 모든 data: 라인을 역순 탐색해 p50 배열 포함 JSON 정밀 추출
                const dataLines = sseText.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('data:'));
                for (let idx = dataLines.length - 1; idx >= 0; idx--) {
                  const rawPayload = dataLines[idx].slice(5).trim();
                  if (!rawPayload || rawPayload === 'null') continue;
                  try {
                    const parsed = JSON.parse(rawPayload);
                    const outObj = Array.isArray(parsed) ? parsed[0] : parsed;
                    if (outObj && Array.isArray(outObj.p50) && outObj.p50.length === horizon) {
                      customForecast = outObj;
                      engineUsed = `Hugging Face · ${outObj.model || 'amazon/chronos-bolt-tiny'} Live Space`;
                      break;
                    }
                  } catch {}
                }
                if (!customForecast) {
                  chronosDebug = `Gradio SSE no p50 (${sseText.slice(0, 140).replace(/\s+/g, ' ')})`;
                }
              }
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } else {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 14000);
        try {
          const r = await fetch(ep, {
            method: 'POST',
            headers: { Authorization: `Bearer ${hfCfg.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ context: ctxSlice, prediction_length: horizon }),
            signal: ctrl.signal,
          });
          if (r.ok) {
            const cd = await r.json();
            if (Array.isArray(cd?.p50) && cd.p50.length === horizon) {
              customForecast = cd;
              engineUsed = 'Hugging Face · amazon/chronos Live Endpoint';
            } else {
              chronosDebug = 'custom_endpoint_missing_p50';
            }
          } else {
            chronosDebug = `Custom POST HTTP ${r.status}`;
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (e) {
      chronosDebug = String(e?.message || e).slice(0, 140);
    }
  }

  const dates = nextBusinessDays(horizon);
  const roundVal = (v) => (market === 'US' ? new Decimal(v).toDecimalPlaces(2).toNumber() : new Decimal(v).round().toNumber());

  // 일간 로그수익률 산출 (최근 60거래일 가중 + 전체 1년 변동성 혼합)
  const logRets = [];
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    if (Number.isFinite(r) && Math.abs(r) < 0.35) logRets.push(r);
  }
  const recentRets = logRets.slice(-60);
  const pool = recentRets.length >= 20 ? [...logRets, ...recentRets] : logRets;

  // 결정론적 시드 기반 500회 경로 시뮬레이션 (동일 시세에서 일관된 결과 제공)
  const PATHS = 500;
  let seed = Math.round(currentPrice * 100) + closes.length * 97;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const dayBuckets = Array.from({ length: horizon }, () => []);
  let hitTargetCount = 0;
  let hitStopCount = 0;

  for (let p = 0; p < PATHS; p++) {
    let price = currentPrice;
    let hitTp = false;
    let hitSl = false;
    for (let d = 0; d < horizon; d++) {
      const idx = Math.floor(nextRand() * pool.length);
      price = price * Math.exp(pool[idx]);
      dayBuckets[d].push(price);
      if (targetPrice > 0 && price >= targetPrice) hitTp = true;
      if (stopLoss > 0 && price <= stopLoss) hitSl = true;
    }
    if (hitTp) hitTargetCount++;
    if (hitSl) hitStopCount++;
  }

  const series = dates.map((dt, d) => {
    if (customForecast) {
      return {
        date: dt,
        p10: roundVal(customForecast.p10?.[d] ?? customForecast.p50[d] * 0.94),
        p50: roundVal(customForecast.p50[d]),
        p90: roundVal(customForecast.p90?.[d] ?? customForecast.p50[d] * 1.06),
      };
    }
    const sorted = dayBuckets[d].sort((a, b) => a - b);
    return {
      date: dt,
      p10: roundVal(percentileSorted(sorted, 0.10)),
      p50: roundVal(percentileSorted(sorted, 0.50)),
      p90: roundVal(percentileSorted(sorted, 0.90)),
    };
  });

  const last = series[series.length - 1];
  const pctDiff = (v) => Math.round(((v - currentPrice) / currentPrice) * 1000) / 10;

  return jsonResponse({
    ok: true,
    symbol,
    market,
    engineUsed,
    usedChronosLive: Boolean(customForecast),
    chronosDebug: chronosDebug || undefined,
    currentPrice: roundVal(currentPrice),
    horizonDays: horizon,
    summary: {
      p10End: last.p10,
      p10Pct: pctDiff(last.p10),
      p50End: last.p50,
      p50Pct: pctDiff(last.p50),
      p90End: last.p90,
      p90Pct: pctDiff(last.p90),
      targetReachProbPct: targetPrice > 0 ? Math.round((hitTargetCount / PATHS) * 100) : null,
      stopHitProbPct: stopLoss > 0 ? Math.round((hitStopCount / PATHS) * 100) : null,
    },
    series,
    disclaimer: '※ 시계열 확률 구간은 과거 1년 변동성 분포 기반 참고 범위이며 미래 주가를 보장하지 않습니다.',
  });
}

// ==========================================================================
// 3순위: 음성·오디오 매매법 자동 받아쓰기 (Whisper-large-v3-turbo + Gemini 폴백)
// ==========================================================================
function base64ToUint8(b64) {
  const clean = String(b64 || '').replace(/^data:[^;]+;base64,/, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** POST /api/hf/transcribe */
export async function handleHfTranscribe(request, env, jsonResponse) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'invalid_json' }, 400); }
  const audioBase64 = String(body?.audioBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  const mimeType = String(body?.mimeType || 'audio/mpeg').trim().toLowerCase();
  const fileName = String(body?.fileName || 'recording.mp3').replace(/[^a-zA-Z0-9._-가-힣]/g, '_').slice(0, 60);

  if (!audioBase64 || audioBase64.length < 100) {
    return jsonResponse({ error: 'missing_audio', message: '변환할 음성·오디오 파일 데이터가 없습니다.' }, 400);
  }
  if (audioBase64.length > 11 * 1024 * 1024) {
    return jsonResponse({ error: 'audio_too_large', message: '오디오 파일은 최대 8MB까지만 지원합니다.' }, 413);
  }

  const hfCfg = await resolveHfConfig(env);

  // 1) HF_TOKEN이 등록되어 있으면 Hugging Face Router v1 Whisper-large-v3-turbo 최우선 호출
  if (hfCfg.configured && hfCfg.token) {
    try {
      const bytes = base64ToUint8(audioBase64);
      const form = new FormData();
      form.append('model', 'openai/whisper-large-v3-turbo');
      form.append('language', 'ko');
      form.append('file', new Blob([bytes], { type: mimeType }), fileName);

      const hfRes = await pRetry(async () => {
        const res = await fetch(`${HF_ROUTER_BASE}/v1/audio/transcriptions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${hfCfg.token}` },
          body: form,
        });
        if (!res.ok) throw new Error(`HF Whisper HTTP ${res.status}`);
        return await res.json();
      }, { retries: 1, minTimeout: 500 });

      const text = String(hfRes?.text || '').trim();
      if (text.length >= 4) {
        return jsonResponse({
          ok: true,
          engineUsed: 'Hugging Face · openai/whisper-large-v3-turbo',
          usedHuggingFace: true,
          transcript: text.slice(0, 15000),
          message: '🎙️ Hugging Face Whisper-v3-turbo로 음성 받아쓰기를 완료했습니다!',
        });
      }
    } catch {
      // HF Whisper 일시 장애 시 Gemini 2.5 오디오 인식으로 자동 폴백
    }
  }

  // 2) HF_TOKEN 미등록 또는 지연 시 기존 Gemini 2.5 Flash 멀티모달 오디오 인식으로 무중단 폴백
  if (!env?.GEMINI_API_KEY) {
    return jsonResponse({
      error: 'no_asr_key',
      message: '음성 받아쓰기를 위해 상단 [🤗 HF AI]에서 무료 HF_TOKEN을 등록해 주세요.',
    }, 400);
  }

  try {
    const gUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const gRes = await fetch(gUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: '이 주식·매매법 관련 오디오 내용을 누락 없이 정확한 한국어 텍스트로 받아써 주세요. 숫자(이동평균선, RSI, 손절%, 익절%, 거래량 배수 등)를 특히 정확히 표기하세요. 인사말이나 설명 없이 받아쓴 본문만 출력하세요.' },
            { inline_data: { mime_type: mimeType, data: audioBase64 } },
          ],
        }],
      }),
    });
    const gd = await gRes.json();
    const text = String(gd?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '').trim();
    if (!gRes.ok || text.length < 4) {
      throw new Error(gd?.error?.message || `Gemini Audio HTTP ${gRes.status}`);
    }
    return jsonResponse({
      ok: true,
      engineUsed: 'Gemini 2.5 Flash Audio Fallback (HF_TOKEN 등록 시 Whisper-v3-turbo 자동 전환)',
      usedHuggingFace: false,
      transcript: text.slice(0, 15000),
      message: '🎙️ 오디오 음성 받아쓰기를 완료했습니다! 아래 [전략 분석하기]를 눌러 매매법을 추출해 보세요.',
    });
  } catch (e) {
    return jsonResponse({
      error: 'transcribe_failed',
      message: `음성 변환 실패: ${String(e?.message || e).slice(0, 160)}`,
    }, 502);
  }
}
