// strategy-lab/src/build-intraday-report.mjs — 분봉 단타 실측 결과 → 한글 리포트(Markdown) 생성
// 입력: out/intraday-mtf-results.json, out/intraday-mtf-params.json, out/arena-intraday/*.json, ledger.jsonl
// 출력: out/intraday-mtf-report-2026-12-27.md
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const f = (x, d = 1) => (x === null || x === undefined || Number.isNaN(Number(x)) ? '—' : Number(x).toFixed(d));
const pct = (x, d = 1) => (x === null || x === undefined ? '—' : `${Number(x).toFixed(d)}%`);
const sign = (x, d = 3) => (x === null || x === undefined ? '—' : `${x > 0 ? '+' : ''}${Number(x).toFixed(d)}`);

async function readJson(p, fallback = null) { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fallback; } }

async function main() {
  const results = await readJson(path.join(ROOT, 'out', 'intraday-mtf-results.json'));
  const paramsDoc = await readJson(path.join(ROOT, 'out', 'intraday-mtf-params.json'));
  const design = await readJson(path.join(ROOT, 'out', 'arena-intraday', 'design.json'));
  const designR1 = await readJson(path.join(ROOT, 'out', 'arena-intraday', 'design-r1-truncated.json'));
  const audit1 = await readJson(path.join(ROOT, 'out', 'arena-intraday', 'audit-r1.json'));
  const verifyR2 = await readJson(path.join(ROOT, 'out', 'arena-intraday', 'verify-r2.json'));
  const verifyFinal = await readJson(path.join(ROOT, 'out', 'arena-intraday', 'verify.json'));
  const ledgerText = await readFile(path.join(ROOT, 'ledger.jsonl'), 'utf8').catch(() => '');
  const ledger = ledgerText.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const myLedger = ledger.filter((e) => e.run_id === 'intraday-mtf-2026-12-27');
  const myCost = myLedger.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0);
  const tests = results.tests;
  const byId = Object.fromEntries(tests.map((t) => [t.testId, t]));
  const allScope = tests.filter((t) => t.scope === 'ALL');
  const krScope = tests.filter((t) => t.scope === 'KR');
  const usScope = tests.filter((t) => t.scope === 'US');
  const primary = tests.filter((t) => !t.referenceOnly);
  const primaryPos = primary.filter((t) => t.oos.expectancyR >= 0);
  const L = [];
  const P = (s = '') => L.push(s);

  P('# ⚡ 5·15분봉 & 혼합(MTF) 단타 전략 설계·실측 보고서');
  P('');
  P(`- 작성: 2026-12-27 · runId \`intraday-mtf-2026-12-27\` · 브랜치 \`feat/intraday-mtf-scalping-2026-12-27\` · **Draft PR 전용**(main 머지·배포·실주문 0)`);
  P(`- 산출물: \`strategy-lab/out/intraday-mtf-report-2026-12-27.md\`(이 문서) · \`strategy-lab/out/intraday-mtf-results.json\` · \`strategy-lab/out/intraday-mtf-params.json\` · \`strategy-lab/out/arena-intraday/\``);
  P('- 투자 조언 아님. 승률·수익은 모두 실측 백테스트 값이며 미래 성과를 보장하지 않는다.');
  P('');

  // ---------- 0. 결론 ----------
  P('## 0. 한눈에 보는 결론');
  P('');
  P(`> **7종(5분봉 2 · 15분봉 2 · 혼합 MTF 3) × 3 시장범위(ALL/KR/US) = 21개 테스트 전부 \`QUARANTINE\` — ADOPT 0 · HOLD 0.**`);
  P('');
  P(`- **데이터**: Yahoo Finance 실측 — 16종목(KR 8 + US 8), 5분봉 **71,238봉**·15분봉 **23,770봉**(최근 60거래일, 2026-09-30~12-24), 1분봉 **46,551봉**(최근 8거래일, 12-15~12-24), 일봉 **8,884봉**(2년, 486거래일).`);
  P('- **3분봉은 Yahoo 무료 API 미지원**(실측 HTTP 400 `"Invalid input - interval=3m is not supported"`) → 브리프대로 **MTF-1은 15분봉 방향 + 5분봉 진입**으로 구현했다(3분봉 대체 아님).');
  P(`- **룩어헤드 0건 · 당일 외 보유 0건 · 최소 목표수익률(<1.2%) 위반 0건.** 신호는 i봉 종료 시점 정보만으로 판정하고 i+1봉 시가에 진입.`);
  P(`- **주요 18검정 중 OOS 기대R 양수는 1개**(S15-1:US ${sign(byId['S15-1:US'].oos.expectancyR, 3)}R, **7건뿐** → 표본 하드 게이트 미달)뿐이고 **17개는 음수**. 참고 전용 MTF-2:US(${sign(byId['MTF-2:US'].oos.expectancyR, 3)}R, 16건, OOS 3일)도 표본 미달·참고 전용.`);
  P(`- **비용 전(그로스) 기대값도 사실상 0**: S5-1:ALL ${sign(byId['S5-1:ALL'].diagnostics.oosGrossExpectancyPct, 3)}% · S5-2:ALL ${sign(byId['S5-2:ALL'].diagnostics.oosGrossExpectancyPct, 3)}% · MTF-1:ALL ${sign(byId['MTF-1:ALL'].diagnostics.oosGrossExpectancyPct, 3)}% → 왕복비용(KR 0.41%·US 0.23%)을 넘는 우위가 이 표본에서 관측되지 않았다.`);
  P(`- **"고승률" 아님**: 실측 OOS 승률은 25~44%(대표본 6개 ALL 기준 30~41%)인데 실현 손익분기 승률은 45~74%. 손익비(0.9% 손절 / 1.8% 목표 = 1:2)에서 무작위 걸음만으로도 기대 승률은 ≈33%다.`);
  P(`- **Arena 상위모델(Opus 5.6 + GPT 6.3)**: 설계·감사·검증 3단계 **12회 호출 · $${myCost.toFixed(4)}**(상한 $2.50의 ${(myCost / 2.5 * 100).toFixed(1)}%). 최종 Opus \`ok\`(격리 확정), GPT \`needs_fix\`(남은 2건은 데이터 제약상 한계로 명시: 시점별 유니버스·복수 국면 OOS) · GPT 권고 \`hold\`(전향 검증만).`);
  P('');

  // ---------- 1. 데이터·방법 ----------
  P('## 1. 데이터 & 검증 방법');
  P('');
  P('### 1-1. 수집 데이터 (Yahoo Finance chart API, 인증 불필요, 2026-12-27 수집)');
  P('');
  P('| 구분 | 기간(거래일) | 종목 | 봉 수 | 용도 |');
  P('|---|---|---|---|---|');
  const fs = results.data.fetchSummary || {};
  P(`| 5분봉 | 2026-09-30~12-24 (60) | 16 | ${fs['5m']?.bars?.toLocaleString?.() ?? fs['5m']?.bars} | S5-1·S5-2·MTF-1·MTF-2·MTF-3 신호/청산 |`);
  P(`| 15분봉 | 2026-09-30~12-24 (60) | 16 | ${fs['15m']?.bars?.toLocaleString?.() ?? fs['15m']?.bars} | S15-1·S15-2 신호/청산, MTF-1·MTF-2 방향 필터 |`);
  P(`| 1분봉 | 2026-12-15~12-24 (8) | 16 | ${fs['1m']?.bars?.toLocaleString?.() ?? fs['1m']?.bars} | MTF-2 손절/본절/트레일링 청산 전용(Yahoo 1분봉 8일 한도) |`);
  P(`| 일봉 | 2024-12-24~2026-12-24 (486) | 16 + 지수 2(^KS11·^GSPC) | ${fs['1d']?.bars?.toLocaleString?.() ?? fs['1d']?.bars} | MTF-3 상승 추세 필터(SMA50/200) |`);
  P('');
  P('**실제 수신 성공 종목(16/16, 실패 0)**');
  P('');
  P('| 시장 | 종목(코드) |');
  P('|---|---|');
  P('| KR (8) | ' + results.data.universe.filter((u) => u.market === 'KR').map((u) => `${u.name}(${u.symbol})`).join(' · ') + ' |');
  P('| US (8) | ' + results.data.universe.filter((u) => u.market === 'US').map((u) => `${u.name}(${u.symbol})`).join(' · ') + ' |');
  P('');
  P('- **장 시간 필터(현지 시간, DST 자동 반영)**: KR `09:00 ≤ 봉 시작 < 15:00 KST` — Yahoo KR 분봉은 15:00 KST까지만 제공(15:00~15:30 종가 동시호가는 미제공) → 강제 청산 기준은 14:55~15:00 봉 종가. US `09:30 ≤ 봉 시작 < 16:00 ET` 정규장(반일장 2일: 11-27·12-24 13:00 마감 → 그날 마지막 봉 종가에서 강제 청산).');
  P('- **KR 피드 결측(실측)**: 60일 중 4일(10-15·11-06·11-19·11-23)에서 일부 봉 누락(개장봉 없는 날은 ORB·스퀴즈 신호 제외, 종료 14:50인 날은 그 봉에서 강제 청산). 보유 중 결측은 `GAP_FORCED`(결측 후 첫 관측봉 시가와 직전 유효 손절가 중 **낮은 값**)로 보존. 진입 직전 결측(다음 봉 간격≠주기)은 진입 취소(21테스트 합산 116건).');
  P('');
  P('### 1-2. 체결·비용 수학 (전 테스트 동일)');
  P('');
  P('| 항목 | 규정 |');
  P('|---|---|');
  P('| 신호 시점 | i봉 **종가 확정** 시점까지의 지표만(EMA·BB·ATR·VWAP=당일 누적·avgVol20=직전 20봉·밴드폭 백분위=직전 120봉) |');
  P('| 체결 | **i+1봉 시가**(entryIdx = signalIdx+1 전 거래 검증, 위반 0). 보유 중 중복 진입 금지 |');
  P('| 같은 봉 손절·목표 동시 터치 | **손절 먼저**(보수적). 실측: 6개 비-1분봉 전략 2,229거래·797 손절 중 동시 터치 **0건** |');
  P('| 갭 | 시가가 손절/목표를 넘으면 시가 체결 |');
  P('| Zero-Overnight | 당일 마지막 봉 종가에서 무조건 청산(당일 외 보유 0건). 진입 금지: 장 시작 직후 첫 3봉(5m)/1봉(15m), 마감 전 6봉(5m)/2봉(15m) — **체결 예정봉 기준** |');
  P('| 최대 보유 | `maxHoldBars`봉 → **다음 봉 시가** 체결(같은 봉 종가 체결의 낙관 제거) |');
  P('| 부분익절 | `tp1Pct` 50% 익절 → 스톱을 **진입가+왕복비용**으로 이동(이긴 손실 방지), 이후 `trailPct`% 고점 대비 트레일(직전 봉까지의 고점 기준). 같은 봉 최종목표 동시 도달 시 `0.5×tp1 + 0.5×target` 수량 가중 |');
  P('| 비용(왕복) | **KR 0.41%** = 수수료 0.015%×2 + 거래세 0.18%(매도) + 슬리피지 0.10%×2 · **US 0.23%** = 수수료 0.015%×2 + 슬리피지 0.10%×2 |');
  P('| 비용 스트레스 | ① 슬리피지 2배(왕복 KR 0.61%·US 0.43%) 재실행 ② 총비용 2배(왕복 KR 0.82%·US 0.46%, 동일 거래경로 net−cost) 별도 |');
  P('| 최소 목표수익률 필터 | **`targetPct ≥ 1.2%`**(비용 전 목표 기준) 미달 신호는 진입 자체를 하지 않음(하드 게이트, 위반 0) |');
  P('| MTF 정렬 | 5m 봉 종료시각(ts+300)에 **이미 종료된 15m 봉**(ts15+900 ≤ ts5+300)만. 일봉 필터는 `date < 오늘`인 **직전 완성 일봉**만 |');
  P('');
  P('### 1-3. 검증 설계');
  P('');
  P('- **워크포워드(동일 조건)**: 거래일 앞 70% = IS(43일) / 뒤 30% = OOS(19일, 2026-11-30~12-24). **분할 경계는 ALL 합집합 달력으로 고정** → 7전략 전부 `ALL = KR + US`(거래수·총비용 차이 0.00%p, 대사 통과). MTF-2만 1분봉 캐시 구간(8일: IS 5 / OOS 3일). OOS는 3개 폴드(각 6~7일)로 나눠 폴드 일관성 측정.');
  P('- **몬테카를로 1,000회**: OOS 거래를 **진입일 클러스터** 단위로 복원추출 + 거래당 추가 슬리피지 U(0, 0.20%) → `MC p = P(기대≤0)`(연구소 기존 지표, 운빨 안전용).');
  P('- **다중검정 BH-FDR**: p값은 **귀무가설 중심화 클러스터 부트스트랩 p**(진입일 클러스터, 2,000회 — 표본평균을 뺀 잔차를 클러스터로 복원추출해 `P(잔차평균 ≥ 관측평균)`). 가족 = **사전 확정 18검정**(S5-1·S5-2·S15-1·S15-2·MTF-1·MTF-3 × ALL/KR/US). **MTF-2 3검정은 참고 전용으로 사전 제외**(`FDR_NOT_EVALUATED`) — 미검정과 기각 실패를 구분.');
  P('- **랜덤 진입 베이스라인**: 같은 종목·같은 날·같은 진입 허용 시간대·**같은 청산 규칙**으로 무작위 진입 200회 평균과 비교(신호의 조건부 우위만 측정, 시장 베타 제거).');
  P('- **강건성**: 당일 강제청산 체결가를 종가 → 마지막 봉 시가로 바꾼 **대체 체결 가정**(eodExitOpen) 재실행. 판정 불변 확인용.');
  P('');
  P('### 1-4. 게이트 기준 (하드 하나라도 → QUARANTINE, 하드 0·소프트 ≥1 → HOLD, 전부 통과 → ADOPT)');
  P('');
  P('| 구분 | 검사 | 기준 |');
  P('|---|---|---|');
  P('| 하드 | 룩어헤드 / 당일 외 보유 / 최소 목표 | 위반 0건 · `targetPct ≥ 1.2%` |');
  P('| 하드 | 표본 | OOS ≥ 8건 & 전체 ≥ 24건 **및** 승인 최소 표본 OOS ≥ 30건 & OOS 진입일 ≥ 10일 |');
  P('| 하드 | OOS 성과 | 기대R > 0 · PF ≥ 1.15(무손실 표본 PF 미정의=실패) |');
  P('| 하드 | 과최적화 열화 | IS→OOS 기대R 감소율 ≤ 90% (소프트 75%) |');
  P('| 하드 | 운빨 | 클러스터 MC p ≤ 0.20 (소프트 0.05) |');
  P('| 하드 | 수익 왜곡 | 최대 단일거래 이익기여 ≤ 40% |');
  P('| 하드 | 비용 스트레스 | 슬리피지 2배 OOS PF > 1 |');
  P('| 하드 | 폴드 일관성 | 양(+)폴드 ≥ 50% |');
  P('| 하드 | 다중검정 | BH-FDR q ≤ 0.05 (18검정 가족; 1차 감사 지적 반영으로 소프트→하드 상향) |');
  P('| 하드 | 참고 전용 | MTF-2(1분봉 8거래일)는 사전 제외 → REFERENCE_ONLY_SAMPLE |');
  P('');

  // ---------- 2. 7종 전략 ----------
  P('## 2. 7종 전략 정의 & 사전 고정 파라미터');
  P('');
  P('파라미터 출처: **Arena 설계 1차 호출(Opus 5.6 + GPT 6.3, OOS 미열람)** 제안의 합의값 — 같은 값이면 그 값, 다르면 중간값을 라운드 넘버로 반올림(`out/intraday-mtf-params.json`). 이후 OOS 결과를 보고 조정하지 않았다(재튜닝 금지).');
  P('');
  P('| ID | 이름 | 구성 | 규칙 요약 | 최종 파라미터(KR/US 공통) |');
  P('|---|---|---|---|---|');
  const pdef = Object.fromEntries(results.strategyDefs.map((s) => [s.id, s]));
  const paramLine = (id) => {
    const p = pdef[id].effectiveKR;
    const keys = {
      'S5-1': ['pullbackLookback', 'touchPct', 'volRatio', 'stopPct', 'targetPct', 'tp1Pct', 'trailPct', 'maxHoldBars', 'noEntryFirstBars', 'noEntryLastBars', 'aboveVwap'],
      'S5-2': ['breakoutLookback', 'retestTolPct', 'structureTolPct', 'volRatio', 'stopPct', 'targetPct', 'maxHoldBars', 'noEntryFirstBars', 'noEntryLastBars'],
      'S15-1': ['squeezePctile', 'boxBars', 'minBarInDay', 'morningEnd', 'volRatio', 'stopPct', 'targetPct', 'maxHoldBars', 'noEntryLastBars'],
      'S15-2': ['entryWindowBars', 'volRatio', 'stopMode', 'stopCapPct', 'minStopPct', 'requireVwapAbove', 'targetPct', 'maxHoldBars'],
      'MTF-1': ['pullbackLookback', 'touchPct', 'volRatio', 'requireVwap5', 'stopPct', 'targetPct', 'maxHoldBars', 'noEntryFirstBars', 'noEntryLastBars'],
      'MTF-2': ['pullbackLookback', 'touchPct', 'volRatio', 'requireVwap5', 'stopPct', 'tp1Pct', 'trailPct', 'targetPct', 'maxHoldBars'],
      'MTF-3': ['trendMode', 'minRet20Pct', 'minBarsIntoDay', 'volRatio', 'maxDayGainPct', 'requireVwapAbove', 'stopPct', 'targetPct', 'maxHoldBars'],
    }[id];
    return keys.map((k) => `${k}=${p[k]}`).join(', ');
  };
  for (const s of results.strategyDefs) {
    P(`| **${s.id}** | ${s.name} | ${s.timeframe}${s.htf ? '+15m' : ''}${s.exit1m ? '+1m 청산' : ''}${s.daily ? '+일봉' : ''} | ${s.desc.replace(/\|/g, '/')} | ${paramLine(s.id)} |`);
  }
  P('');
  P('**손익분기 승률(이론치, 고정 손절·목표·tp1 없음)** = `(stop + 왕복비용) / (target − 왕복비용 + stop + 왕복비용)`');
  P('- 5분·MTF(0.9% / 1.8%): **KR 48.5% · US 41.9%** · 15분(1.0% / 2.0%): **KR 47.0% · US 39.8%** · S15-2(OR 저점 캡 1.1% / 2.0%): KR ≈48.5% · US ≈41.2%');
  P('- 실현치(평균 순이익·순손실 기준)는 아래 표의 `BE`/`여유` 열 참조.');
  P('');

  // ---------- 3. Arena ----------
  P('## 3. Arena 상위모델 설계 · 레드팀 감사 (Opus 5.6 + GPT 6.3, 12회 · $' + myCost.toFixed(4) + ' / 상한 $2.50)');
  P('');
  P('| 단계 | 호출 | 모델 결과 | 비용 | 비고 |');
  P('|---|---|---|---|---|');
  const costOf = (tag) => myLedger.filter((e) => e.tag === tag).reduce((a, e) => a + e.cost_usd, 0);
  const ordered = myLedger.slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const sum = (arr) => arr.reduce((a, e) => a + (Number(e.cost_usd) || 0), 0).toFixed(4);
  const c = {
    designTrunc: sum(ordered.slice(0, 2)), designOk: sum(ordered.slice(2, 4)),
    auditTrunc: sum(ordered.slice(4, 6)), auditOk: sum(ordered.slice(6, 8)),
    verify1: sum(ordered.slice(8, 10)), verify2: sum(ordered.slice(10, 12)),
  };
  P(`| 1차 설계(잘림) | 2 | Opus 빈 응답(토큰 소진) · GPT JSON 잘림 → 폐기 | $${c.designTrunc} | 응답 잘림 대응: 출력 스키마 축소·토큰 상한 확대·부분 JSON 보수 함수 추가 |`);
  P(`| 1차 설계(재호출) | 2 | Opus \`needs_fix\`(지적 6) · GPT \`needs_fix\`(지적 6) → **파라미터 합의값 확정** | $${c.designOk} | 지적 반영: FDR 하드·OOS≥30건/≥10일·MTF-2 참고 전용·본절 스톱=진입가+비용·MTF-2 tp1 1.0/trail 0.5·S15-2 OR 저점 검증·랜덤 진입 베이스라인 요구 |`);
  P(`| 1차 감사(잘림) | 2 | Opus 빈 응답 · GPT 잘림 → 부분 내용 참고 후 재호출 | $${c.auditTrunc} | — |`);
  P(`| 1차 감사(재호출) | 2 | **Opus \`ok\`** · **GPT \`needs_fix\`**(blocking 5) | $${c.auditOk} | 반영: 귀무가설 중심화 p·FDR 가족 18 명시·ALL=KR+US 대사·총비용 2배 스트레스·결측 보존(GAP_FORCED)·TP1 수량가중·손익분기 승률 공개 |`);
  P(`| 2차 검증 | 2 | Opus \`ok\` · GPT \`needs_fix\`(GAP_FORCED 비보수·유니버스·OOS 일수) | $${c.verify1} | 반영: GAP_FORCED = min(첫 관측봉 시가, 직전 유효 손절가) 재실행, 문구 정정 |`);
  P(`| 최종 검증 | 2 | **Opus \`ok\`(\`apply\` = 격리 확정)** · **GPT \`needs_fix\`**(\`hold\`): 미해소 2건은 데이터 제약상 한계로 문서화 | $${c.verify2} | 시점별 유니버스 복원 불가(무료 Yahoo 분봉에 과거 거래대금·상폐 이력 없음) · OOS 19거래일 단일 국면 → 주장을 "이 표본에서 엣지 미확인"·채택 0으로 한정 |`);
  P('');
  P(`- **실사용 비용**: 이 작업 ${myLedger.length}회 **$${myCost.toFixed(4)}** (상한 $2.50의 ${(myCost / 2.5 * 100).toFixed(1)}%) — ledger.jsonl에 호출별 기록. ` + '`budgetScope=\'run\'`으로 이 작업 run_id 누적만 상한에 계산(기존 ledger 누적과 분리).');
  P(`- 모델별: Opus ${myLedger.filter((e) => e.requested_model === 'claude-opus-5-6').length}회 $${myLedger.filter((e) => e.requested_model === 'claude-opus-5-6').reduce((a, e) => a + e.cost_usd, 0).toFixed(4)} · GPT ${myLedger.filter((e) => e.requested_model === 'gpt-6.3-astra').length}회 $${myLedger.filter((e) => e.requested_model === 'gpt-6.3-astra').reduce((a, e) => a + e.cost_usd, 0).toFixed(4)}. 402(크레딧 소진)·상한 도달 없음.`);
  P(`- 원문·정규화 제안: \`out/arena-intraday/design.json\` · \`audit-r1.json\` · \`verify-r2.json\` · \`verify.json\` · \`fixes-r1.md\`.`);
  P('');

  // ---------- 4. 결과 ----------
  P('## 4. 실측 결과');
  P('');
  P('### 4-1. 전략별 판정표 — ALL(한국+미국 통합) · 워크포워드 앞 70% / 뒤 30%');
  P('');
  P('| 전략 | IS 거래 | IS 승률 | IS PF | IS 기대% | OOS 거래 | OOS 진입일 | OOS 승률 | OOS PF | OOS 기대% | OOS 기대R | OOS MDD | 스트레스 PF(슬립2× / 총비용2×) | MC p / pNull / FDR q | 양(+)폴드 | 실현 BE / 여유 | 판정 · 등급 · 점수 |');
  P('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const t of allScope) {
    const foldStr = `${t.wfSummary.positiveFolds}/${t.wfSummary.foldsWithTrades}`;
    P(`| **${t.strategyId}** | ${t.is.trades} | ${pct(t.is.winRatePct)} | ${f(t.is.profitFactor, 2)} | ${sign(t.is.expectancyPct, 3)} | ${t.oos.trades} | ${t.oosDistinctDays} | ${pct(t.oos.winRatePct)} | ${f(t.oos.profitFactor, 2)} | ${sign(t.oos.expectancyPct, 3)} | ${sign(t.oos.expectancyR, 3)} | ${pct(t.oos.mddPct, 2)} | ${f(t.stressOos.profitFactor, 2)} / ${f(t.stress2xOos.profitFactor, 2)} | ${f(t.mc.pValue, 3)} / ${f(t.pNullCluster.p, 4)} / ${t.referenceOnly ? '제외' : f(t.fdrQ, 3)} | ${foldStr} | ${f(t.breakevenWinRatePct, 1)}% / ${sign(t.winRateMarginPct, 1)}%p | **${t.gate.verdict}** · ${t.grade} · ${t.score}${t.referenceOnly ? ' (참고 전용)' : ''} |`);
  }
  P('');
  P('- OOS 기준일: 2026-11-30~12-24(19거래일). MTF-2는 1분봉 캐시 구간(12-22~12-24, OOS 3일).');
  P('- **차단 사유(ALL 기준)**');
  for (const t of allScope) {
    const bl = t.gate.blockers.map((b) => `${b.soft ? '소프트' : '하드'}:${b.code}`).join(' · ') || '없음';
    P(`  - ${t.strategyId}: ${bl}`);
  }
  P('');
  P('### 4-2. 단일(5·15분봉) vs 혼합(MTF) 정면 비교 — ALL 스코프, OOS 가중평균');
  P('');
  P('| 구분 | 전략 | OOS 거래 | 승률(가중) | 기대%(가중) | 기대R(가중) | 평균 PF | OOS 양(+) 전략 |');
  P('|---|---|---|---|---|---|---|---|');
  P(`| 단일 시간봉 | S5-1·S5-2·S15-1·S15-2 | ${results.kindCompare.single.oosTrades} | ${pct(results.kindCompare.single.weightedWinRatePct)} | ${sign(results.kindCompare.single.weightedExpectancyPct, 3)} | ${sign(results.kindCompare.single.weightedExpectancyR, 3)} | ${f(results.kindCompare.single.meanProfitFactor, 2)} | ${results.kindCompare.single.positiveOosCount}/${results.kindCompare.single.n} |`);
  P(`| 혼합 MTF | MTF-1·MTF-3 (MTF-2 참고 전용 제외) | ${results.kindCompare.mtf.oosTrades} | ${pct(results.kindCompare.mtf.weightedWinRatePct)} | ${sign(results.kindCompare.mtf.weightedExpectancyPct, 3)} | ${sign(results.kindCompare.mtf.weightedExpectancyR, 3)} | ${f(results.kindCompare.mtf.meanProfitFactor, 2)} | ${results.kindCompare.mtf.positiveOosCount}/${results.kindCompare.mtf.n} |`);
  P('');
  P('정면 비교 해석: 15분봉 방향 필터(MTF-1)는 같은 진입 규칙의 단일 5분 S5-1과 비교해 **승률 30.1% vs 30.8% · 기대R −0.375 vs −0.396**(OOS ALL) — 필터로 인해 거래가 줄고(193 vs 263) 승률·기대가 유의하게 개선되지 않았다. 일봉 추세 필터(MTF-3)는 표본이 8건뿐(진입일 6일)이라 판정 자체가 불가하다.');
  P('');
  P('### 4-3. 한국장 / 미국장 분리 성적표 (OOS)');
  P('');
  P('| 전략 | KR 거래 | KR 승률 | KR PF | KR 기대% | KR 기대R | US 거래 | US 승률 | US PF | US 기대% | US 기대R | 판정(KR / US) |');
  P('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const st of allScope) {
    const k = byId[`${st.strategyId}:KR`], u = byId[`${st.strategyId}:US`];
    P(`| ${st.strategyId} | ${k.oos.trades} | ${pct(k.oos.winRatePct)} | ${f(k.oos.profitFactor, 2)} | ${sign(k.oos.expectancyPct, 3)} | ${sign(k.oos.expectancyR, 3)} | ${u.oos.trades} | ${pct(u.oos.winRatePct)} | ${f(u.oos.profitFactor, 2)} | ${sign(u.oos.expectancyPct, 3)} | ${sign(u.oos.expectancyR, 3)} | ${k.gate.verdict} / ${u.gate.verdict} |`);
  }
  P('');
  P('- **KR이 미국보다 일관되게 더 나쁘다**: 비용(KR 0.41% vs US 0.23%)이 2배 가까이 크고, 비용 전 기대값도 KR이 대부분 음수(S5-1:KR −0.100%, MTF-1:KR −0.111%) vs US는 소폭 양수(S5-1:US +0.081%, MTF-1:US +0.122%)지만 US 왕복비용 0.23%를 넘지 못한다.');
  P('- OOS 양(+) 2건의 정체: **S15-1:US**(7건·진입일 4일, 승률 71.4%, PF 1.62 → 스트레스 PF 0.76·총비용2배 0.67, 표본 하드 차단) · **MTF-2:US**(16건·3일, 승률 43.8%, PF 1.85 → 스트레스 PF 0.44, 13건이 한 폴드에 몰림, 참고 전용). **채택 근거 아님.**');
  P('');
  P('### 4-4. MTF-2: 같은 진입 · 5분봉 청산 vs 1분봉 청산 (1분봉 겹침 8거래일: IS 5일 / OOS 3일)');
  P('');
  P('| 스코프 | 청산 | IS 거래 | IS 승률 | IS PF | IS 기대% | IS 기대R | OOS 거래 | OOS 승률 | OOS PF | OOS 기대% | OOS 기대R |');
  P('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const sc of ['ALL', 'KR', 'US']) {
    const c = results.mtf2ExitCompare[sc];
    P(`| ${sc} | 5분봉 청산 | ${c.exit5m.IS.trades} | ${pct(c.exit5m.IS.winRatePct)} | ${f(c.exit5m.IS.profitFactor, 2)} | ${sign(c.exit5m.IS.expectancyPct, 3)} | ${sign(c.exit5m.IS.expectancyR, 3)} | ${c.exit5m.OOS.trades} | ${pct(c.exit5m.OOS.winRatePct)} | ${f(c.exit5m.OOS.profitFactor, 2)} | ${sign(c.exit5m.OOS.expectancyPct, 3)} | ${sign(c.exit5m.OOS.expectancyR, 3)} |`);
    P(`| ${sc} | **1분봉 청산(MTF-2)** | ${c.exit1m.IS.trades} | ${pct(c.exit1m.IS.winRatePct)} | ${f(c.exit1m.IS.profitFactor, 2)} | ${sign(c.exit1m.IS.expectancyPct, 3)} | ${sign(c.exit1m.IS.expectancyR, 3)} | ${c.exit1m.OOS.trades} | ${pct(c.exit1m.OOS.winRatePct)} | ${f(c.exit1m.OOS.profitFactor, 2)} | ${sign(c.exit1m.OOS.expectancyPct, 3)} | ${sign(c.exit1m.OOS.expectancyR, 3)} |`);
  }
  P('');
  P('1분봉 청산은 같은 진입에 대해 OOS ALL 기대%를 −0.187% → −0.145%, US를 +0.023% → +0.078%로 소폭 개선했지만 표본 3일·16건이고 스트레스 PF 0.44다. **참고용으로만** 본다.');
  P('');
  P('### 4-5. 강건성 · 진단 지표 (OOS)');
  P('');
  P('| 전략(ALL) | 비용 전 기대% | 평균 비용% | 총비용 기여(총 변동성 대비) | 일평균 매매 | 랜덤 진입 대비 백분위 | 랜덤 평균 기대% | 강제청산 시가 대체 기대% | 결측 GAP_FORCED |');
  P('|---|---|---|---|---|---|---|---|---|');
  for (const t of allScope) {
    P(`| ${t.strategyId} | ${sign(t.diagnostics.oosGrossExpectancyPct, 3)} | ${f(t.diagnostics.avgCostPctOos, 3)} | ${pct(t.extras.oos.costShareOfGrossAbsPct)} | ${f(t.extras.oos.avgTradesPerDay, 2)} | ${f(t.randomBaseline.percentileOfStrategy, 1)}% | ${sign(t.randomBaseline.meanPct, 3)} | ${sign(t.robustness.eodExitOpenOos.expectancyPct, 3)} | ${t.tradeCounts.gapForcedAll} |`);
  }
  P('');
  P('- **랜덤 진입 대비 백분위가 대표본 전략 대부분 0~10%**: 신호 조건이 같은 시간대의 무작위 진입보다 **못했다**(예: S5-1:ALL 전략 −0.356% vs 랜덤 −0.140%). 돌파·눌림 진입이 이 구간에서 단기 역선택(추격 후 되돌림)이었다는 뜻으로, 랜덤 대비 열위는 증거가 확실하지만 그 자체를 역방향 전략 근거로 삼지 않는다(추가 검증 필요).');
  P('- **강제청산 체결가 대체 가정(종가→마지막 봉 시가)**: 결과가 개선되는 셀도 있어 "보수적"이라 부를 수 없는 대체 가정이며, 판정은 바뀌지 않는다.');
  P('- **결측**: 보유 중 결측 GAP_FORCED는 ALL 기준 6건(테스트별 KR·US 중복 합산 12건). 진입 직전 결측으로 후보 취소 116건(테스트 합산) — 실제 주문 시점에는 알 수 없는 정보이므로 이 취소는 데이터 가용성 제한으로 명시(가격을 조작해 고른 것은 아님).');
  P('- **ALL = KR + US 대사**: 7전략 전부 IS·OOS 거래수 일치, OOS 총비용 차이 0.00%p (`results.reconciliation`).');
  P('');

  // ---------- 5. 한계 ----------
  P('## 5. 표본 한계 — 솔직한 주의 (가짜 승률 금지)');
  P('');
  P('1. **기간**: 분봉 표본은 5m·15m **60거래일**(2026-09-30~12-24) 단일 국면이고, OOS는 **19거래일**뿐이다. 진입일 클러스터도 19개(MTF-2는 3개)에 불과하다. 거래 수 263건처럼 보여도 같은 날 동시 진입이 상관되어 독립 표본은 진입일 수준이다.');
  P('2. **1분봉 8거래일**: Yahoo 무료 API가 1분봉을 8일까지만 제공 → MTF-2는 IS 5일/OOS 3일로 70/30·3폴드 검증이 성립하지 않는다. 그래서 **참고 전용**으로 채택 판정·FDR 가족에서 사전 제외했다.');
  P('3. **선정·생존 편향**: 유니버스는 "현재" 거래대금 상위 16종목으로 고정했다(시점별 point-in-time 유니버스가 아님 — 무료 Yahoo 분봉으로 과거 거래대금·상폐·거래정지 이력 복원 불가). 편향은 통상 롱 전략 성과를 부풀리는 방향이므로, 음(−) 결론을 뒤집을 가능성은 낮지만 **양(+) 결과를 일반화할 수는 없다**.');
  P('4. **KR 분봉 범위**: Yahoo KR 분봉은 15:00 KST까지(종가 동시호가 15:00~15:30 미제공) → 강제 청산 15:00 봉 종가 기준이며 실제 15:30 종가와 다를 수 있다. KR 피드 결측 4일 포함.');
  P('5. **체결 가정**: 목표가에 고가가 닿으면 지정가 체결로 간주(대기열·부분 체결 무시 → 다소 낙관적). 슬리피지는 고정 0.10%/측. KR 거래세 0.18% 가정(2026년 세율이 0.20%로 인상되면 KR 왕복 0.43% → 모든 KR 수치가 더 나빠지는 방향).');
  P('6. **다중검정**: 18검정 가족(ALL·KR·US는 서로 겹치는 부분집합이라 독립이 아님)에 BH-FDR을 적용했고 전부 q=1(0개 통과). 파라미터는 모델 제안 합의값으로 사전 고정(탐색 격자 없음, 과최적화 위험 낮음).');
  P('7. **이 보고서의 주장 범위**: "이 60거래일 표본에서, 이 규칙·파라미터로, 비용 후 양(+) 기대를 확인하지 못했다"까지가 사실이다. 전략의 영구 기각이 아니다. OOS 19일을 보고 다시 튜닝하면 오염되므로 재튜닝하지 않는다.');
  P('');

  // ---------- 6. 진단 ----------
  P('## 6. 왜 엣지가 안 나왔나 (진단)');
  P('');
  P('- **비용 이전(그로스) 단계에서 이미 우위가 없다**: OOS 그로스 기대는 5분 계열 −0.007~−0.030%(사실상 0), 15분 계열 −0.19~−0.23%. 비용은 그 위에 0.23~0.41%p를 더 뺀다.');
  P('- **손익비 구조**: 손절 0.9% / 목표 1.8%(1:2)에서 무작위 걸음의 목표 선터치 확률 ≈ 33%이고 실측 OOS 승률 30~34%가 이와 같다. 즉 신호가 방향 정보를 거의 주지 못했다. KR 비용 0.41%는 목표 1.8%의 약 23%를 먹어 손익분기 승률을 48.5%로 올린다(실측 27~34%).');
  P('- **MTF 필터의 효과 없음**: 15분 방향(종가>VWAP15 & EMA9>EMA21)은 거래를 27%(263→193) 줄였지만 승률은 30.8%→30.1%로 변화 없음.');
  P('- **신호 빈도**: S15-1(오전 스퀴즈 돌파) IS 24건·OOS 17건, MTF-3(일봉 추세+당일 돌파) IS 44건·OOS 8건 → 표본 자체가 승인 기준(30건·10일)에 못 미친다.');
  P('- **비용 스트레스**: 슬리피지 2배에서 전 전략 PF 0.13~0.76, 총비용 2배에서 0.06~0.67 → 비용에 극히 취약.');
  P('');

  // ---------- 7. 페이퍼 트레이딩 ----------
  P('## 7. 페이퍼 트레이딩 다음 단계 (실전 채택 0 · 파라미터 동결)');
  P('');
  P('1. **동결**: 이번 7종 규칙·파라미터·게이트를 그대로 동결한다(이미 본 OOS 19일 재사용 금지). 파일: `out/intraday-mtf-params.json`.');
  P('2. **전향(forward) 스냅샷·페이퍼 원장**: 매 거래일 장 마감 후 각 전략의 신호를 기록하고, 다음 거래일 봉 시가 체결 + 동일 비용(수수료 0.015%/측+세금 0.18%+슬리피지 0.10%/측) 가정의 **가상 체결 원장**을 쌓는다(실주문 0). 유니버스·거래대금 순위도 매일 스냅샷으로 저장해 point-in-time 유니버스 문제를 다음 검증부터 제거.');
  P('3. **최소 축적 기간**: 신규 국면에서 OOS 진입일 ≥ 10일·거래 ≥ 30건(대표본 전략)을 확보 — 60일 분봉으로는 OOS 19일이 한계였으므로 전향 4~6주를 목표. 1분봉 전략(MTF-2)은 승인 대상에서 계속 제외.');
  P('4. **재검증 기준(동일 게이트)**: 신규 OOS에서 기대R>0, PF≥1.15, 클러스터 MC p≤0.05, BH-FDR q≤0.05(새 가족 m으로 재계산), 슬리피지 2배·총비용 2배 PF>1, 양(+)폴드 ≥50%, 랜덤 진입 대비 백분위 ≥95%. 모두 통과해야 HOLD→ADOPT 후보로 올린다.');
  P('5. **다음 가설(데이터 재사용 없이 새로)**: ① 승률 우선형(목표 1.2~1.3%, 손절 0.9% 이하 대신 1차 부분익절·비용 후 본절 스톱)으로 KR 비용 벽을 넘을 수 있는지 ② KR 거래세·슬리피지 민감도(왕복 0.43~0.61%에서도 성립하는지) ③ 유료 실시간 분봉/틱으로 진입 지연 제거 ④ 시점별 거래대금 유니버스.');
  P('6. **안전선**: 실주문 0 · main 머지 0 · 라이브 KV 쓰기 0 · Draft PR만.');
  P('');

  // ---------- 8. 재현 ----------
  P('## 8. 재현·산출물·테스트');
  P('');
  P('```bash');
  P('cd strategy-lab && npm install');
  P('node src/fetch-intraday.mjs --sleep 300                       # Yahoo 분봉·일봉 캐시(재수집, 네트워크)');
  P('node src/run-intraday-mtf.mjs --mc-runs 1000                   # 21 테스트 실측 → out/intraday-mtf-results.json');
  P('node src/build-intraday-report.mjs                            # 이 리포트 생성');
  P('ARENA_API_KEY=... node src/intraday-arena.mjs --mode design    # Arena 설계(호출 1회 분 · run 스코프 예산 $2.50)');
  P('ARENA_API_KEY=... node src/intraday-arena.mjs --mode audit --round 1');
  P('ARENA_API_KEY=... node src/intraday-arena.mjs --mode verify --fixes "$(cat out/arena-intraday/fixes-r1.md)"');
  P('npm test                                                       # 89 테스트: 87 pass · 0 fail · 2 skip(Python 브리지)');
  P('```');
  P('');
  P('| 파일 | 내용 |');
  P('|---|---|');
  P('| `src/fetch-intraday.mjs` | Yahoo 분봉(5m·15m 60d, 1m 8d)·일봉(2y) 수집, 현지시간 세션 필터, 16종목+지수 |');
  P('| `src/signals-intraday.mjs` | 지표 컨텍스트(EMA·BB·ATR·세션VWAP·avgVol20·밴드폭백분위), HTF 정렬, 일봉 필터, 신호 7종, 전략 정의·파라미터 |');
  P('| `src/backtest-intraday.mjs` | 청산 경로(손절→목표→TP1→트레일→최대보유→당일강제), 1분봉 청산, 70/30 분할·3폴드, 클러스터 MC·중심화 p·랜덤 베이스라인·게이트 |');
  P('| `src/run-intraday-mtf.mjs` | 21 테스트 오케스트레이터(BH-FDR 18검정, 등급, MTF-2 비교, 대사) |');
  P('| `src/intraday-arena.mjs` | Arena 설계·감사·검증 클라이언트(모델 2종, run 스코프 예산, 잘린 응답 보수) |');
  P('| `src/build-intraday-report.mjs` | 이 리포트 생성기 |');
  P('| `tests/intraday.test.mjs` | 18개 테스트(세션·정렬·룩어헤드 불변성·청산 순서·Zero-Overnight·최소목표·비용·분할·p값·게이트·Arena 예산) |');
  P('| `data/intraday/intraday-{5m,15m,1m,1d}.json` | 실측 캐시(재현용, 약 6.9MB) + `fetch-summary.json` |');
  P('| `out/intraday-mtf-results.json` | 21 테스트 전체 결과(지표·폴드·MC·FDR·게이트·샘플 거래·대사) |');
  P('| `out/intraday-mtf-params.json` | 사전 고정 파라미터 합의값 + 출처 |');
  P('| `out/arena-intraday/*.json` | Arena 원문 응답·정규화 제안·조치 내역 |');
  P('| `ledger.jsonl` | Arena 호출별 비용 원장(이 작업 12회 $' + myCost.toFixed(4) + ') |');
  P('');
  P('---');
  P('');
  P('> **정직한 한 줄 요약**: 7종 단타 매매법을 실측 분봉(60일)으로 검증한 결과, 비용 전에도, 비용 후에도 통계적으로 유의한 양(+) 엣지를 확인하지 못해 21개 테스트 전부 QUARANTINE(채택 0)이다. 이는 "가짜 고승률"을 만들지 않기 위한 정직한 판정이며, 다음 단계는 파라미터 동결 후 전향 페이퍼 트레이딩으로 새 국면 데이터를 축적하는 것이다.');

  const outPath = path.join(ROOT, 'out', 'intraday-mtf-report-2026-12-27.md');
  await writeFile(outPath, L.join('\n') + '\n');
  console.log(JSON.stringify({ outPath, lines: L.length, chars: L.join('\n').length }));
}

main().catch((e) => { console.error(e); process.exit(1); });
