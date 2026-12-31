# strategy-lab — 유튜브 매매법 정밀검증 · 승률 업그레이드 · 자가 진화 실험실

`luxrank-ops/yt-strategy-scanner`의 **독립 모듈**이다(기존 Worker의 `trade-engine.js`·`backtest.js`·`index.html` 등은 건드리지 않는다 — 진행 중인 안전장치 PR과 충돌 방지).
등록 매매법(라이브 보관함 스냅샷)을 정적으로 감사하고, 공개 일봉으로 In-Sample/Out-of-Sample 검증 + 몬테카를로 + 국면 스위치 + 등급제 + 페이퍼 트레이딩 루프를 돌려 **Draft PR용 리포트/원장**을 만든다.

- **안전선**: 실주문 0 · `main` 머지/배포 0 · KV 쓰기 0 · Draft PR 전용.
- **운영 규칙 정본**: [`RULES.md`](./RULES.md) · **장착 OSS**: [`OPEN_SOURCE.md`](./OPEN_SOURCE.md) · **고도화 5원칙·체크리스트(2026-12-31)**: [`../docs/td9-hardening-5-rules.md`](../docs/td9-hardening-5-rules.md)

## 1. 빠른 실행

```bash
cd strategy-lab
npm install                      # technicalindicators(MIT), simple-statistics(ISC)
pip install -r requirements.txt  # 선택: quantstats(Apache-2.0), optuna(MIT)

# 오프라인 전체 파이프라인(Arena 0원, 약 70~80초) — 120개 전략 전수
python3 evolve.py --mc-runs 1000 --quiet
#   또는: node src/evolve.mjs --mc-runs 1000 --quiet

# Arena 상위모델 진단 포함(예산 상한 기본 $5, ledger.jsonl 기록)
ARENA_API_KEY=... python3 evolve.py --mc-runs 1000 --arena --arena-budget 5

# 테스트(61개)
npm test
STRATEGY_LAB_PYTHON=.venv/bin/python npm test   # QuantStats/Optuna 브리지 테스트까지

# 시세·스냅샷 새로 받기(네트워크 사용)
node src/fetch-prices.mjs --range 3y
node src/snapshot.mjs             # 라이브 Worker GET /api/strategies → data/strategies-snapshot-YYYY-MM-DD.json
```

## 2. 파이프라인 (evolve)

```
스냅샷 로드 → 정적 감사 → [홀드아웃 70/30: 원본 → 규칙복원 → IS 탐색 업그레이드 → 국면 스위치]
            → 확장 워크포워드(IS 내부 3블록, 블록마다 재탐색) → 몬테카를로 1,000회
            → BH-FDR 다중검정 보정 · 중복 거래열 통합 → 레드팀 게이트(hard/soft) → 등급(A/B/C/격리)
            → 페이퍼 트레이딩 괴리 진단 → (선택) Arena 진단 → out/ 산출물
```

### 모듈 4종 (사용자 요청 아이디어 → 실제 모듈)
| # | 모듈 | 파일 | 하는 일 |
|---|---|---|---|
| ① | **시장 국면(Regime) 자동 스위치** | `src/regime.mjs` | 벤치마크(^KS11/^GSPC)를 BULL·SIDEWAYS·BEAR·HIGH_VOLATILITY로 분류, 시장 게이트(BULL 100%·SIDEWAYS 75%·BEAR/HV 0%) × 전략 적합성(train 거래로 판정) = 노출/현금 비중. `out/regime-policy.json` |
| ② | **워크포워드(70/30) + 몬테카를로 1,000회** | `src/walkforward.mjs`, `src/montecarlo.mjs` | 70/30 분할, IS 내부 확장 워크포워드 3블록, 부트스트랩 1,000회(랜덤 슬리피지 U(0,0.20%)·순서 셔플·시드 고정) → pValue = P(기대 ≤ 0) |
| ③ | **전략별 자동 등급제(A/B/C/격리)** | `src/grading.mjs`, `src/redteam.mjs` | 실측 승률·PF·기대R·OOS 안정성 점수(100) → 관찰 등급 A/B/C/격리 + 상태 ADOPT/HOLD/QUARANTINE, 상위 20% 노출 우선순위(ADOPT만 가중치), 연속 부진 격리 플래그. `out/grade-ledger.json` |
| ④ | **페이퍼 트레이딩 피드백 루프** | `src/paper-trading.mjs` | 가상 체결 원장 스키마(1.0.0)·시뮬레이터(슬리피지 지터·미체결)·월별 손익·백테스트 괴리(슬리피지·체결률·승률·기대) 진단 → 교정 제안. 실주문 없음. `out/paper-ledgers.sample.json` |

그 밖에: `src/audit.mjs`(정적 감사 25규칙 레지스트리), `src/backtest.mjs`(룩어헤드 차단 일봉 엔진), `src/indicators.mjs`(technicalindicators), `src/upgrade.mjs`(규칙 복원 + IS 격자 탐색), `src/arena.mjs`(Arena 클라이언트 + 예산 원장), `src/quantstats_bridge.py`·`src/optuna_search.py`·`src/optuna_eval.mjs`(Python OSS 브리지), `src/fetch-prices.mjs`·`src/snapshot.mjs`(데이터 수집).

## 3. 산출물 (`out/`)
| 파일 | 내용 |
|---|---|
| `report.md` | 핵심 결론·정적 감사·Before/After 실측표(홀드아웃·워크포워드)·등급/게이트·국면·해석 주의 |
| `grade-ledger.json` | 120개 전략별 감사·전/후 지표·게이트 체크·등급·국면·페이퍼 진단 전체 원장 |
| `regime-policy.json` | ① 국면 스위치: 전략별 국면 적합성·현금 비중·OOS 영향 |
| `paper-ledgers.sample.json` | ④ 페이퍼 원장 예시(상위 전략 3개) |
| `run-meta.json` | runId·실행시간·기준 해시·Arena 비용 요약 |
| `arena-review-2026-12-27.md` | 이번 구축에서 진행한 Arena 1·2차 교차검증(발견→반영) 기록 |
| `ledger.jsonl` (상위 `strategy-lab/ledger.jsonl`) | Arena 호출별 비용·누적·예산 원장 |

## 4. 이번 실행(2026-12-27) 결과 요약
- 대상: 라이브 Worker 스냅샷 **120개**(`meta.hash c50a0a3172ee…`). 미니앱 화면 건수가 126으로 보인다면, 서버(120) + 기기 localStorage 전용 6건이 병합된 것(`reconcileCounts()` 참고).
- 정적 감사: 죽은 신호(RSI 밴드 불가) 75 · 기본값 붕괴 90 · 손절 1% 89 · 1차=손절 78 · maRule 기본값 강제 75 · 무손절 명시 모순 14 · 지표 대리 65 · 동적 청산 덮어쓰기 13.
- 게이트: **ADOPT 0 · HOLD 23 · 격리 97** (관찰 등급 A 8 / B 5 / C 10 / 격리 97). BH-FDR 통과 0/120.
- 국면 스위치: 홀드아웃 하락장(KOSPI −29%)에서 MDD 중앙값 −12.59% → −4.31%, 누적수익 중앙값 −7.13% → −2.67%.
- 상세: [`out/report.md`](./out/report.md).

## 4-1. 진화 루프 (2026-12-27, Arena 상위모델 6루프)
```
node src/loop-arena.mjs --mode design --loop N --out out/candidates/loop_N.json --arena-budget 14.77   # Opus 5.6 + GPT 6.3 설계
node src/loop-eval.mjs   --loop N --candidates out/candidates/loop_N.json --prices data/prices/prices-5y-expanded.json --mc-runs 20000
node src/loop-arena.mjs --mode verify --loop N --candidates <ADOPT id들>                               # 최종 교차검증
node src/build-state.mjs --next-loop N+1                                                              # 다음 루프 상태 파일
node src/loop-report.mjs        # out/verified-strategies-bundle.json · out/evolution-loop-report-2026-12-27.md
node src/cleanup-manifest.mjs   # out/cleanup-manifest-2026-12-27.json (삭제는 하지 않음)
node src/grid-scan.mjs --scan-loop 4   # IS 내부 WF 전용 격자 탐색(홀드아웃 미계산)
node src/loop-scan.mjs --scan-loop 4   # IS 내부 WF 전용 무작위 변이 탐색
```
- 확장 데이터: `data/prices/prices-5y-expanded.json` (37종목: 한국 27·미국 10, 5년 일봉 + 벤치마크 ^KS11/^GSPC/^KQ11) — `node src/fetch-prices.mjs --range 5y --universe expanded --out data/prices/prices-5y-expanded.json`. 기존 11종목·3년 캐시(`prices-3y.json`, `out/baseline-2026-12-27/`)는 보존.
- 확장 시그널 DSL: `src/signals-v2.mjs` (TREND_PULLBACK · MACD_CROSS · BB_REVERSION · DONCHIAN_BREAKOUT · RSI_REVERSAL · SQUEEZE_BREAKOUT · MOMENTUM_52W · ENSEMBLE).
- 게이트 강화(v1.1): 홀드아웃 수익성 하드 게이트 · 클러스터 부트스트랩 MC(`entryMonth`) · 슬리피지 2배(+0.20%p) · BH-FDR 가족=모든 테스트(탐색 격자 포함) · 수익집중도 버그 수정.
- 결과: 6루프 정식 후보 87개 → **ADOPT 0 · HOLD 22 · QUARANTINE 65**, 최종 산출물 `out/verified-strategies-bundle.json`(전부 HOLD/BEST_CHECKPOINT, 실노출 0).

## 4-2. 정통 퀀트 원형 12개 (2026-12-27)
```
node src/canon-eval.mjs --mc-runs 1000                                  # 오프라인 실측(강화 게이트 v1.1 동일 조건)
ARENA_API_KEY="$ARENA_API_KEY" node src/canon-arena.mjs --mode round1   # 정의·프록시·엔진 감사 (Opus 5.6 + GPT 6.3)
ARENA_API_KEY="$ARENA_API_KEY" node src/canon-arena.mjs --mode round2   # 실측 결과 냉정 판정
```
- 정의: `candidates/quant-canon-12.json` — CQ01 GEM(Antonacci) · CQ02 Williams 변동성 돌파 · CQ03 Connors RSI-2 · CQ04 Turtle System 2 · CQ05 Faber 10개월 타이밍 · CQ06 TSMOM(Moskowitz et al. 2012) · CQ07 IBS(Pagonidis 2013) · CQ08 TTM Squeeze(Carter) · CQ09 Minervini 추세 템플릿+피벗 · CQ10 Connors Double-7s · CQ11 ADX 추세 눌림목(Raschke Holy Grail) · CQ12 국면 적응 앙상블(문헌 복합). 각각 저자·문헌·원 규칙·일봉 프록시 한계 명시.
- 신호 모듈: `src/signals-canon.mjs` (`CANON_*` 12종 — 기존 `signals-v2.mjs` 와 분리/호환, `backtest.mjs` 는 `CANON_*` 일 때 위임만). 정통 전용 시뮬레이터(장중 매수스톱·신호 청산 익일 시가·손절 우선·ATR/레인지 위험단위).
- 결과(2026-12-27): 12개 → **ADOPT 0 · HOLD 7 · 격리 5**, BH-FDR 가족 N=1,819(기존 1,807+신규 12). 실전 노출 가능 후보 없음 — 전부 관찰 전용(exposureWeight 0). Arena 1·2차 둘 다 `needs_fix`, 실사용 **$0.851415**(상한 $3.00). 리포트: `out/quant-canon-report-2026-12-27.md` · 결과: `out/quant-canon-results.json`.

## 5. 테스트
`npm test` → 82개 테스트(감사·지표·룩어헤드·체결·국면·워크포워드·몬테카를로·등급·레드팀·페이퍼·Arena 예산·E2E·QuantStats/Optuna 브리지·정통 원형 12개 11개). Python 브리지는 해당 패키지가 없으면 자동 skip.

## 6. 정기 실행
템플릿: [`github-actions/strategy-lab-evolve.yml`](./github-actions/strategy-lab-evolve.yml) — 주 1회(일요일 21:00 KST = 12:00 UTC) + 수동 dispatch.

> 이 브랜치를 만든 GitHub App 토큰에는 `workflows` 권한이 없어 `.github/workflows/`에 직접 추가할 수 없었다. 머지 후 누군가 `strategy-lab/github-actions/strategy-lab-evolve.yml`을 `.github/workflows/strategy-lab-evolve.yml`로 옮기는 커밋(또는 GitHub 웹 UI에서 파일 추가)을 한 번 하면 스케줄이 활성화된다. 워크플로가 요구하는 시크릿은 `ARENA_API_KEY`(없으면 오프라인 실행)뿐이다.
- 0토큰 프리체크: 스냅샷·시세·main SHA가 지난 실행과 같으면 evolve 생략.
- Arena 비용은 `arena_budget_usd`(기본 1.0, 최대 5.0)로 제한. 결과는 artifact 업로드 + 변경 시 **Draft PR**만 생성(자동 머지·배포 없음).
- **이 워크플로는 PR이 main에 머지된 뒤에야 스케줄이 활성화된다.** 머지 전에도 Actions 탭에서 수동 실행(workflow_dispatch) 가능.

## 7. 분봉 단타(5·15분봉 + MTF) 모듈 (2026-12-27)
Yahoo Finance 공개 분봉(5m·15m 60거래일, 1m 8거래일, 일봉 2년)으로 **단일 5분봉 2종·15분봉 2종·혼합(MTF) 3종** 단타 매매법을 실측 검증한다(실주문 0 · Draft PR 전용 · Arena 예산 상한 $2.50).

```bash
node src/fetch-intraday.mjs --sleep 300      # data/intraday/intraday-{5m,15m,1m,1d}.json (16종목: KR 8·US 8 + 지수 2)
node src/run-intraday-mtf.mjs --mc-runs 1000 # 21 테스트(7전략 × ALL/KR/US) → out/intraday-mtf-results.json
node src/build-intraday-report.mjs           # out/intraday-mtf-report-2026-12-27.md
```

- 전략: `S5-1` EMA 9/21 눌림+거래량 재점화 · `S5-2` VWAP 돌파 리테스트 · `S15-1` 오전 BB 스퀴즈/박스 돌파 · `S15-2` 장초반 ORB · `MTF-1` 15m 방향+5m 눌림 · `MTF-2` 15m+5m+**1m 청산**(참고 전용, 8거래일) · `MTF-3` 일봉 추세+5m 당일 돌파. (3분봉은 Yahoo 무료 API 미지원 → MTF-1은 15m+5m)
- 규약: 신호=i봉 종가 확정(과거만) → 체결=i+1봉 시가, 당일 마지막 봉 강제청산(Zero-Overnight), `targetPct ≥ 1.2%` 최소 목표 필터, 비용 KR 왕복 0.41%·US 0.23%(+슬리피지 2배·총비용 2배 스트레스), 70/30 워크포워드(ALL 합집합 달력 고정)·OOS 3폴드·진입일 클러스터 MC 1,000회·귀무가설 중심화 클러스터 p → BH-FDR 18검정·랜덤 진입 베이스라인.
- 파라미터: `out/intraday-mtf-params.json` (Arena 설계 1차 합의값 — OOS 미열람 상태에서 사전 고정).
- 결과(2026-12-27): 21/21 **QUARANTINE**(ADOPT 0·HOLD 0) — 비용 전후 모두 유의한 양(+) 엣지 미확인. 상세는 [`out/intraday-mtf-report-2026-12-27.md`](./out/intraday-mtf-report-2026-12-27.md).
- Arena: `src/intraday-arena.mjs` (`--mode design|audit|verify|budget`, `budgetScope='run'`, 이 작업 12회 $1.6751 / 상한 $2.50, ledger.jsonl 기록).
