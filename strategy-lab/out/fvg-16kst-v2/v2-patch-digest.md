# FVG v2 구현 패치 다이제스트 (2026-12-28, 브랜치 feat/fvg-16kst-report-v2-2026-12-28)

## 변경 파일
- `workers/toss-strategy-scanner/src/fvg-winrate.js` (신규): 비용 수학(`computePlanCostMath` KR 0.41/US 0.23 → 5% 위험폭 BE 44.2%/42.7%, rrAfterCost 1.26/1.34), `wilsonBoundsPct`(wilson-interval@6.0.1), `binomialTailPValue`(simple-statistics binomialDistribution, 경험BE 기준 참고용), `computeWinRateStats`(sampleSize=완결만, winRatePct, avgWin/Loss, payoffRatio, expectancyPct/expectancyR, profitFactor, breakEvenWinRatePct(이론)+empiricalBreakEvenWinRatePct(경험), winRateEdgePct, empiricalEdgePct, wilsonLower/UpperPct, confidenceFlag/Note, badge, rankScore(N≥10만)), `rankFvgItems`(N≥10 그룹 우선), `pickVerifiedCandidates`.
- `workers/toss-strategy-scanner/src/fvg-smc.js`: `dropUnclosedDailyBars`(KR 15:40 KST·US 16:10 ET 부분봉 제거, OHLC 불량/중복 제거), `isBarStale`, `computeSmcIndicators`에 ADX(14)/+DI/−DI·EMA20/50 추가, `evaluateFvgCandidateAt`/`evaluateFvgSetupAt`(prefix-causal, gap≥0.2·snr≥1.4·(sweep||mss)·c3.close>MA60[i]·RSI[i]≤70), `replayFvgSetup`(PENDING→FILLED→PARTIAL→CLOSED; TTL 7·무효화 PENDING 전용; fill=min(open,mid); 갭으로 시가≤stop이어도 낙관적 즉시청산 없이 당일 종가 손절 규칙 단일 적용; 체결일 종가손절; 체결일 TP 미판정; 0.9R 50%→본절; 2.0R; 22봉 시간청산; R=계획 위험폭(entryMid−stop) 기준; 비용 시장별 차감), `measureHistoricalFvgSetups`(i=62..n-2, 완결만 trades, open/unfilled/expired 별도 counts, 비중복), `buildCounterpoint`(표본→국면→괴리/손절폭/악재→체크리스트 미달), `buildInvalidationText`, `buildRegimeContext`/`summarizeStockForRegime`(스캔 유니버스 MA60/MA20 브레드스·ADX 중앙·ATR% 중앙·EMA 추세), `analyzeSingleStockFvgSmc`(최신 활성 우선·최신 종료 후보 1개만, 체결 이력 재생, qualityTier A/B/C/관찰(구 S+ 제거), score 100 정규화, setupId/schemaVersion, plan 비용 필드, winRateStats 부착), `scanFvgSmcUniverse`(range 5y, 확정봉만, regime·dataIntegrity·excludedCount, summary verified/lowSample/noEdge/sampleNone), `simulateFvgModeOnPack` pro_v3가 replayFvgSetup 공유·시장별 비용, 비교백테스트 5y.
- `workers/toss-strategy-scanner/index.js`: `parseRangeDays('5y')=1900`, `UNIVERSE` export(드라이런용).
- `workers/toss-strategy-scanner/package.json`: `wilson-interval ^6.0.1` 추가(wilson-interval@6.0.1 MIT 0deps 6.6KB).
- `workers/yt-strategy-extractor/src/fvg-report-format.js` (신규): `classifyReportChanges`(NEW_REACH/MAINTAINED/INVALIDATED/EXPIRED/STOPPED/TP2_DONE/FILLED_OPEN/UNFILLED_SKIP/UPDATED + unobserved 분리), `buildConclusion`, `formatFvgTelegramReport`(결론→국면→데이터→핵심Top(통계적 우위 활성만, 0이면 관망 문구+구조 참고)→실측 승률형 상위 후보(검증 후보만, 0이면 "오늘 기준 충족 종목 없음 — 소표본/기댓값 미달로 관망 권장")→대기/무효화/미관측→면책, ≤3800자, 외부문자열 제어문자·꺾쇠 제거, 구 v21 스키마 안전 렌더).
- `workers/yt-strategy-extractor/src/fvg-report-cron.js`: v2 report 조립(conclusion/regime/dataIntegrity/signalChanges/previousDateKey/schemaVersion), 전일 KV 비교, 뉴스 실패='뉴스 미확인', Gemini 브리핑은 검증된 수치 요약만(폴백 문구 '5년 완결 셋업'), 텔레그램 formatter 사용.
- `js/fvg-smc-ui.js` + `index.html` + `sw.js`: 결론 박스 `#fvgConclusionBox`, 국면 박스 `#fvgRegimeBox`, 컨트롤 `#fvgSortSelect`(composite/winrate/expectancy/rr)+`#fvgFilterSample`(N≥10)+`#fvgFilterPositive`(기댓값>0), 카드 실측 승률 블록(배지·XX%(W/N)·기댓값·PF·분기선 대비·Wilson 하한·이론/경험 BE·confidenceNote), 비용 후 R:R·손익분기·ATR 거리·왕복비용 그리드, 무효화·반론, '5분봉 데이'→'일봉'·'승률 68% Pro' 제거, 하위호환(통계 없는 구 리포트), 전부 textContent(XSS 안전), 기본 필터 OFF(알림 강조 호환), SW 캐시 v22.7.
- `tests/fvg-report-v2.test.mjs` (18 tests), `tests/fvg-report-ui.spec.mjs` (Playwright 390px), `tests/engine-guard.test.mjs`의 TTL 테스트 1건을 새 상태머신 의미(FILLED_OPEN, 이미 체결된 셋업은 신규 추천 제외)로 갱신.
- `docs/fvg-oss-skills.md`, `strategy-lab/scripts/fvg-dryrun.mjs`, `strategy-lab/src/fvg-report-arena.mjs`, `strategy-lab/out/fvg-16kst-v2/*`.

## 실데이터 dry-run (2026-12-28 15:46 KST, 로컬 worker + 인메모리 KV, LIVE KV·텔레그램·Gemini 무변경)
- scanned 48/48 · 부분봉 제외 0 · KR 마지막 확정봉 2026-12-28(1,088봉) · US 2026-12-24(1,255봉) · 국면 '혼조 · 고변동성'(MA60 위 41.7%·ADX 중앙 18.1·ATR 5.46%)
- 결론: 검증 후보 1 · 소표본 참고 0 · 활성/관찰 24 · 무효화·만료 0 · 신규 도달 5
- 검증 후보 1위: 한화에어로스페이스(012450) 실측 84.2%(16/19) · 기댓값 +6.06% · PF 5.46 · Wilson 하한 62.4% > 실측 BE 56.1% · 이론 BE 42.5% · 종합 88.4점 · 50% 지정가 716,000원 / 손절 644,000원 / 비용 후 R:R 1.35
- 고승률이지만 우위 없음 처리 예: 현대차 83.3%(10/12) Wilson 55.2 < 실측 BE 61.3, 삼성바이오로직스 78.6%(11/14) Wilson 52.4 < 61.6 — 소표본 승률 함정 차단.
- 텔레그램: 1,800자 내외, 결론·국면·데이터·Top(한화에어로스피이스 1종)·실측 승률형 상위 후보 1종·대기 16(유지7)·무효화 0·미관측 10(무효화 아님)·면책 출력 확인.

## 테스트
- `node --test tests/fvg-report-v2.test.mjs`: 18/18 PASS
- `node --test tests/engine-guard.test.mjs`: 29/29 PASS
- extractor `npm test` (13 files): 245/245 PASS
- Playwright 390px `tests/fvg-report-ui.spec.mjs`: 1/1 PASS (정렬·필터·배지·알림 이동 강조·XSS·콘솔/페이지 에러 0, 스크린샷 5장)
- Playwright 390px `tests/alert-item-nav.spec.mjs` (PR #20 기존): 2/2 PASS (구 v21 FVG 스키마 하위호환 포함)
- `wrangler deploy --dry-run`: scanner 679.05 KiB(gzip 131.69 KiB), extractor 1,520.99 KiB(gzip 300.02 KiB) — 빌드 성공.

## 최종 레드팀 검증(3라운드) 반영
- Opus 5.6 verdict: **ok** (blocking 0, 경고만). Astra verdict: needs_fix — blocking 2건 지적 → 반영.
  1) 갭 체결 0R−비용 즉시청산 낙관 가정 제거 → 시가≤stop이어도 당일 종가 기준 손절로 보수 처리(단위 테스트 갱신).
  2) 종가 손절 체결 가정 명시: winRateStats.executionAssumption·method·UI 문구에 "신호봉 종가 확정→다음 봉 50% 지정가, 종가 손절=당일 종가 청산(종가 주문) 가정, TP1 봉은 다음 봉부터 본절 적용".
- 경고 반영: PF·기댓값(순% 기준)·경험 BE(R 기준) 단위 표기, confidenceNote에 48종목 다중비교 미보정·OOS 미검증 병기, TIME_EXIT 변화 분류 단위 테스트 추가.
- 최종 dry-run 재실행: 한화에어로스페이스 84.2%(16/19)·기댓값 +6.06%·PF 5.46·Wilson 62.4%>경험BE 56.1% 검증 후보 1종목 유지 (AAPL 58.8→64.7% 11/17).
- Arena 비용: run 7 calls 합계 **$0.6759** / 상한 $2.00 (claude-opus-5-6 ×3 + gpt-6.3-astra ×4).
