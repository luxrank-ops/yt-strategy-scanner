# FVG 16:00 KST 리포트 v2 — GitHub OSS 스킬 조사·장착 기록 (2026-12-28)

16:00 KST FVG 3단계 시장 구조 리포트 + 종목별 실측 승률 선별(고승률 후보 찾기) 기능을 위해
GitHub에서 실제 저장소를 조사해 **실제 프로덕션 코드에 연결하고 테스트로 검증한** 오픈소스만 기록한다.
(무검증·미사용 의존성 없음. 모든 라이브러리는 Cloudflare Workers 번들 호환을 `wrangler deploy --dry-run`으로 확인.)

## 1. 실제로 장착한 OSS (Wired & Tested)

| # | 라이브러리 / 저장소 | 라이선스 | 버전·기준 커밋 | 크기 | 쓰임 (실제 코드) |
|---|---|---|---|---|---|
| 1 | **erikfox/wilson-interval** — https://github.com/erikfox/wilson-interval (npm `wilson-interval`) | **MIT** | npm **6.0.1** (저장소 push 2026-12-25, 활발) | unpacked 23.5KB · ESM `src/index.js` 6.6KB · **0 deps** | `workers/toss-strategy-scanner/src/fvg-winrate.js` — Wilson 95% 하한/상한(`wilsonBoundsPct`). 소표본 랭킹: 70%(14/20) 하한 48.1%가 100%(1/1) 하한 20.7%를 앞선다. `rankScore`·배지(`검증 후보`)의 Wilson 하한 > 실측 손익분기 조건에 사용 |
| 2 | **simple-statistics/simple-statistics** — https://github.com/simple-statistics/simple-statistics (3,535★, push 2026-12-23) | **ISC** | npm **8.0.1** (기존 의존성 — 새 의존성 추가 아님) | 기존 번들 포함 | `fvg-winrate.js` — `binomialDistribution()`으로 실측 손익분기 승률 대비 단측 exact 이항근사 p-value(`binomialTailPValue`). 다중비교 미보정·거래 독립 가정 한계를 문구로 명시하고 **참고용**으로만 표기(배지·랭킹 게이트에 미사용) |
| 3 | **bennycode/trading-signals** — https://github.com/bennycode/trading-signals (1,017★, push 2026-12-25) | **MIT** (npm package.json 기준) | npm **8.4.1** (기존 의존성) | 기존 번들 포함 | `fvg-smc.js` `computeSmcIndicators`에 `ADX(14)`(+DI/−DI)와 `EMA(20/50)` 추가 → 시장 국면(스캔 유니버스 브레드스·ADX 중앙값·EMA 추세)과 카드 반론(`ADX 24.5 · EMA 상승`)에 사용. 기존 ATR/RSI/SMA와 동일 단일 패스(causal) |
| 4 | **joshyattridge/smart-money-concepts** — https://github.com/joshyattridge/smart-money-concepts (2,380★) | **MIT** | 알려진 참조 구현(포팅 로직 유지, 직접 의존 아님) | — | `fvg-smc.js`의 기존 Sweep/MSS/Bullish FVG 구조 판정 (Python 패키지라 직접 의존 불가 → 로직 포팅 유지·v2에서 상태머신/무효화 규칙 보강) |

### 번들 호환 검증 (`wrangler deploy --dry-run`, 2026-12-28)
- `toss-strategy-scanner`: **Total Upload 679.05 KiB / gzip 131.69 KiB** (무료 플랜 3 MiB·유료 10 MiB 한도 대비 여유. wilson-interval 추가 후에도 0 의존성·6.6KB ESM).
- `yt-strategy-extractor`: **Total Upload 1,520.99 KiB / gzip 300.02 KiB** (신규 외부 의존성 없음, 로컬 포맷터 모듈만 추가).

## 2. 조사했지만 채택하지 않은 것 (Rejected / Deferred)

| 후보 | 라이선스·상태 | 판단 이유 |
|---|---|---|
| `msn0/wilson-score-interval` (32★, npm `wilson-score-interval@2.1.0`) | MIT · 저장소 push 2023-01 (정지) | 같은 기능이지만 2023년 이후 유지보수가 멈춤. 더 최근(2026-12-25)까지 유지되고 0 deps·TS 타입·연속성/유한모집단 보정을 제공하는 `erikfox/wilson-interval@6.0.1` 채택 |
| `quantstats` / `optuna` / `smart-money-concepts` PyPI | Python 전용 | Cloudflare Worker(JS) 런타임에서 직접 사용 불가. 전략 실험실(`strategy-lab`)에서만 사용하고 Worker 프로덕션에는 넣지 않음 (smart-money-concepts는 로직 포팅) |
| `@stdlib/stats-*` (Beta 분위수 등) | Apache-2.0 | 번들 크기·의존성 과다. Wilson·이항근사는 경량 라이브러리(위 2종)로 충분 |
| `technicalindicators` (npm) | MIT | Worker에 이미 `trading-signals`가 있고 무거움. strategy-lab 실험 전용 유지 |
| 별도 Kelly/npm 패키지, fractional Kelly 공식 | — | 2026-12-28 Arena 레드팀(Opus 5.6·GPT 6.3 Astra): N=10 수준 이항 Kelly는 가변 손익 분포에서 추정오차를 증폭 → v2에서는 **보류**. 대신 UI/문구에 "1회 리스크 자본의 1% 이내·소액 분할" 고정 위험 안내만 둠 |
| Wilson 하한 단독 랭킹 / 이항 p-value 게이트 | — | 레드팀 지적 반영: Wilson 하한은 보조 지표로 제한(실측 경험 손익분기 BE를 넘을 때만 `검증 후보`), p-value는 다중비교 미보정·거래 독립 가정의 **참고용**으로 표기. 랭킹은 기댓값·승률 우위·PF·표본을 결합한 `rankScore`(N<10은 null·우선 뒤로) 사용 |

## 3. 고승률 선별에 적용한 통계 원칙 (레드팀 게이트)
- **완결 거래만 N**: 진행 중(open)·미체결·무효화·만료는 N에서 제외하고 `counts`로 별도 공개.
- **소표본 함정 차단**: `N<10`은 `rankScore=null`, 모든 통계 정렬에서 N≥10 그룹 뒤에 배치. `1/1=100%`는 `소표본 참고`로만 표시하고 승률 % 대신 표본 부족 표기(N<3).
- **`검증 후보` 조건(모두 충족)**: N≥10 · 이론 손익분기 대비 우위(+%p) · 실측 경험 손익분기 대비 우위 · 비용 후 기댓값>0 · **Wilson 95% 하한 > 실측 경험 손익분기 승률**.
- **정직한 한계 문구**: 유니버스가 현재 주도주 고정(생존·선택편향), 5년 일봉 한정, N≥10은 최소 기준이며 통계적 유의성 보장 아님, 다중비교 미보정, 투자 권유 아님을 카드·텔레그램·JSON에 고정.
