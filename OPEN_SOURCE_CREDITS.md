# Open Source Credits & Performance Skills (v8.0)

`yt-strategy-scanner`는 GitHub에서 검증된 아래의 공식 오픈소스 라이브러리와 성능 패턴을 안전한 어댑터 + 오프라인 폴백 구조로 통합하고 있습니다.

## 1. Interactive Financial Candlestick Charts — `index.html`
- **Repository**: [tradingview/lightweight-charts](https://github.com/tradingview/lightweight-charts) (`v4.2.0`)
- **Role**: 60fps HTML5 Canvas 인터랙티브 캔들 차트(줌/드래그/크로스헤어) + 매수밴드·1차매도·손절·익절 가격선 오버레이.
- **Fallback**: 오프라인·인쇄(`@media print`)·단독 HTML 저장 시 내장 SVG 캔들 차트로 자동 전환.
- **License**: Apache-2.0

## 2. Fast Client-Side PDF Text Extraction — `index.html`
- **Repository**: [mozilla/pdf.js](https://github.com/mozilla/pdf.js) (`v3.11.174`)
- **Role**: 브라우저 내에서 PDF 텍스트를 즉시 추출하여 네트워크 전송량을 줄이고 AI 분석 속도를 3배 향상.
- **Fallback**: 텍스트가 없는 스캔 이미지 PDF는 자동으로 Cloudflare Worker v7.1 멀티모달 Base64 분석으로 전환.
- **License**: Apache-2.0

## 3. Fast Fuzzy Search — `index.html`
- **Repository**: [krisk/Fuse](https://github.com/krisk/Fuse) (`v7.0.0`)
- **Role**: 매매법 보관함(35~100건)의 제목·카테고리·메모·요약 본문을 오타 허용 초고속 퍼지 검색.
- **Fallback**: CDN 미로드 시 내장 부분일치 검색으로 자동 전환.
- **License**: Apache-2.0

## 4. PC/Mobile PWA Install, QR Share & Android APK — `index.html`, `android-twa/`
- **Repositories**: [davidshimjs/qrcodejs](https://github.com/davidshimjs/qrcodejs) (`v1.0.0`, MIT) · [GoogleChromeLabs/bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap) (Apache-2.0) · PWA 설치 UX 패턴 ([khmyznikov/pwa-install](https://github.com/khmyznikov/pwa-install), MIT 참고)
- **Role**: PC·안드로이드 원클릭 앱 설치(`beforeinstallprompt`), 아이폰 Safari 홈 화면 추가 안내, PC→폰 2초 연결용 QR코드 생성, GitHub Actions 기반 안드로이드 TWA `.apk` / `.aab` 자동 빌드.

## 5. Offline Acceleration & Async Storage — `sw.js`, `index.html`
- **Patterns**: [GoogleChrome/workbox](https://github.com/GoogleChrome/workbox) (MIT) `Stale-While-Revalidate` CDN 캐싱 + [jakearchibald/idb-keyval](https://github.com/jakearchibald/idb-keyval) 경량 IndexedDB 비동기 백업 패턴.

## 6. Macro Sensitivity, Portfolio Charts, Market Clock & PDF Export (v10.0)
- **Macro Correlation & Volatility**: [simple-statistics/simple-statistics](https://github.com/simple-statistics/simple-statistics) (`v8.0.1`, ISC) — 미 10년 국채금리·VIX·나스닥·환율 상관계수·Beta·충격폭 실측 (`workers/toss-strategy-scanner`)
- **Korean A4 PDF Generator**: [eKoopmans/html2pdf.js](https://github.com/eKoopmans/html2pdf.js) (MIT, `parallax/jsPDF` + `niklasvh/html2canvas` 내장) — 장마감 업그레이드 매매전략 한글 PDF 원클릭 다운로드 (`index.html`)
- **Interactive Analytics Charts**: [chartjs/Chart.js](https://github.com/chartjs/Chart.js) (MIT) — 거시 민감도 상관계수 차트 & 보유 포트폴리오 수익률 시각화 (`index.html`)
- **Lightweight Date/Market Clock**: [iamkun/dayjs](https://github.com/iamkun/dayjs) (MIT) — 한국/미국 정규장 마감 시각 및 리포트 날짜 포맷 (`index.html`)

## 11. 3-Layer Self-Healing & E2E Watchdog System (v19.0)
- **Runtime API Contract Schema Validation**: [colinhacks/zod](https://github.com/colinhacks/zod) (`v4`, MIT) — 10대 백엔드 전 계층(`KV · PIN 보안 · 환율 · 안전장치 · 5분 Cron · 스캐너 · 정밀진단 · 1년 백테스트 · 뉴스 AI · Chronos Live Space`) 런타임 계약 검증 (`workers/yt-strategy-extractor/src/deep-audit.js`)
- **Automated Desktop & Mobile E2E CI**: [microsoft/playwright](https://github.com/microsoft/playwright) (Apache-2.0) — 매 푸시 및 평일 개장 전 08:30 KST 자동 크롬(PC 1280px + 모바일 393px) 콘솔 에러·중복 ID·가로 오버플로우·모달 닫기 검증 (`.github/workflows/e2e-watchdog.yml`, `tests/e2e-audit.spec.mjs`)
- **Browser Self-Healing Runtime Watchdog**: 전역 JS/Promise 예외 포착 + 6대 DOM 무결성 진단 + 원클릭 캐시/SW 자가치유 (`js/self-healing-watchdog.js`)

## 10. Hugging Face Financial AI Suite (v18.0)
- **Korean & Global Financial Sentiment**: [snunlp/KR-FinBert-SC](https://huggingface.co/snunlp/KR-FinBert-SC) · [ProsusAI/finbert](https://huggingface.co/ProsusAI/finbert) (Hugging Face Inference Router + 금융 감성 사전 무중단 폴백)
- **Probabilistic Time-Series Forecast**: [amazon/chronos](https://huggingface.co/amazon) 호환 추론 + `MikeMcl/decimal.js` 500경로 부트스트랩 10일 확률 팬 차트 (`P10/P50/P90` 및 목표가·손절가 도달 확률)
- **Audio/Speech-to-Text Strategy Extraction**: [openai/whisper-large-v3-turbo](https://huggingface.co/openai/whisper-large-v3-turbo) (HF Router v1 Audio + Gemini 2.5 Flash 오디오 자동 폴백)

## 9. Security Auth, Cron Alerts & 1-Year Strategy Backtester (v14.0 ~ v17.0)
- **Web-Crypto JWT Authentication**: [panva/jose](https://github.com/panva/jose) (`v6.x`, MIT) — Cloudflare Workers 네이티브 HS256 JWT 발급·검증 + WebCrypto PBKDF2-SHA256(100,000회) PIN 해싱 & AES-GCM-256 텔레그램 토큰 암호화 (`workers/yt-strategy-extractor/src/security.js`)
- **Automated 5-Min Cron & Telegram Alerts**: Cloudflare Workers Cron Triggers (`*/5 * * * 1-5`) + `sindresorhus/p-retry` 재시도 Telegram Bot API 알림 (`workers/yt-strategy-extractor/src/alerts-cron.js`)
- **1-Year Historical Backtesting & Dynamic Universe**: `simple-statistics` + `MikeMcl/decimal.js` 기반 250거래일 실일봉 복리 수익률·MDD·Sharpe·Profit Factor 백테스터 + 거래대금 상위 동적 종목 풀 (`workers/toss-strategy-scanner/src/backtest.js`, `js/backtest-ui.js`)

## 8. Commercial-Grade Fintech UI & Design System (v12.0)
- **Korean & Financial Numeric Webfont**: [orioncactus/pretendard](https://github.com/orioncactus/pretendard) (`v1.3.9` Variable Dynamic Subset, OFL-1.1) — 국내 최상위 상용 금융 앱 표준 가변 폰트 및 `tabular-nums` 숫자 가독성 최적화 (`index.html`)
- **Vector Icon System**: [lucide-icons/lucide](https://github.com/lucide-icons/lucide) (`v1`, ISC) — 상단·하단 앱 네비게이션, 기능별 구분선, 테마 토글용 초선명 벡터 아이콘 (`index.html`)
- **Floating Toast Notifications**: [caroso1222/notyf](https://github.com/caroso1222/notyf) (`v3`, MIT) — 분석·저장·매수·킬스위치 완료/오류 시 상용 앱 스타일 플로팅 토스트 피드백 (`index.html`)

## 7. Backend Worker Open Source Integrations
- **Exact Financial Precision Math**: [MikeMcl/decimal.js](https://github.com/MikeMcl/decimal.js) (`v10.6.0`, MIT) — 시드·환율·분할 주수·손익 정밀 연산 (`workers/yt-strategy-extractor`)
- **Fault-Tolerant Retry Engine**: [sindresorhus/p-retry](https://github.com/sindresorhus/p-retry) (`v9.0.0`, MIT) — 환율·KIS 주문 API 일시 장애 지수 백오프 자동 복구 (`workers/yt-strategy-extractor`)
- **Advanced Technical Signals**: [bennycode/trading-signals](https://github.com/bennycode/trading-signals) (`v8.4.1`) — ADX(14), CCI(20), Stochastic(14,3) 정밀 기술적 지표 계산 (`workers/toss-strategy-scanner`)
- **Fast Indicators**: [ixjb94/indicators-js](https://github.com/ixjb94/indicators-js) (`v1.0.1`) — SMA/EMA/RSI/MACD/Bollinger/ATR (`workers/toss-strategy-scanner`)
- **YouTube Transcript**: [ericmmartin/youtube-transcript-plus](https://github.com/ericmmartin/youtube-transcript-plus) (`workers/yt-strategy-extractor`)
- **Toss Securities Open API**: [nbsp1221/tossinvest-openapi](https://github.com/nbsp1221/tossinvest-openapi) (`workers/toss-strategy-scanner`)
