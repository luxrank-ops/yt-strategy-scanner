# strategy-lab 장착 오픈소스 목록 (2026-12-27)

실제 설치·실행으로 구동을 확인한 것만 "장착"으로 적는다. 후보였지만 채택하지 않은 것은 사유와 함께 아래 표에 남긴다.

## 1. 장착 (실구동 확인)

| 라이브러리 | 저장소 | 버전 | 라이선스 | 역할 | 구동 확인 |
|---|---|---|---|---|---|
| **technicalindicators** | https://github.com/anandanand84/technicalindicators | 3.1.0 | MIT | 지표 시리즈(SMA5/20/50/60/200, EMA20, RSI14, ATR14, ADX14, MACD, BollingerBands) — `src/indicators.mjs` | `npm install` 후 61개 테스트·120개 전략 백테스트에서 실사용 |
| **simple-statistics** | https://github.com/simple-statistics/simple-statistics | 8.0.1 | ISC | 통계 유틸(분위수·표준편차 등 교차검증용) | `package.json` 의존성 설치 완료(백테스트 지표는 자체 구현 + 교차검증) |
| **QuantStats** | https://github.com/ranaroussi/quantstats | 0.0.86 | Apache-2.0 | Node 엔진의 자산곡선·거래 수익률을 다시 계산해 샤프·소르티노·MDD·PF·승률 교차검증 — `src/quantstats_bridge.py` | venv 설치 후 `tests/python-bridges.test.mjs` PASS(40거래 자산곡선 → nReturns 40, sharpe/sortino/maxDrawdown/profitFactor/winRate 산출) |
| **Optuna** | https://github.com/optuna/optuna | 5.1.0 | MIT | TPE 기반 심층 파라미터 탐색(선택 기능, IS 전용) — `src/optuna_search.py` + `src/optuna_eval.mjs` | venv 설치 후 `tests/python-bridges.test.mjs` PASS(픽스처에서 5 trials 실제 탐색) |

설치 명령:

```bash
cd strategy-lab
npm install                              # technicalindicators, simple-statistics
pip install -r requirements.txt           # quantstats, optuna (선택)
```

## 2. 검토 후 기각 (사유)

| 후보 | 저장소 | 라이선스 | 기각 사유 |
|---|---|---|---|
| backtesting.py | https://github.com/kernc/backtesting.py | **AGPL-3.0** | 카피레프트(AGPL) — 이 저장소(PWA·Worker 배포물)에 코드·파생물을 섞기 어려움. 또한 자체 룩어헤드 차단 규칙(신호 i → 체결 i+1 시가, 같은 봉 손절 우선)과 이중 엔진이 됨 |
| vectorbt | https://github.com/polakowo/vectorbt | Apache-2.0 + Commons Clause | Commons Clause로 "판매" 제한, numba/JIT 의존으로 CI·실행이 무거움(경량 원칙 위반) |
| pandas-ta | https://github.com/twopirllc/pandas-ta | MIT | numpy 2.x 호환 이슈로 설치가 불안정할 수 있고, 지표는 technicalindicators로 이미 충분(중복) |
| pyfolio / empyrical | https://github.com/quantopian/pyfolio | Apache-2.0 | 아카이브 상태·pandas 구버전 의존. QuantStats로 대체 |

## 3. 기존 저장소 의존성과의 관계
- 이 디렉터리는 **독립 모듈**이다. 기존 Worker(`workers/toss-strategy-scanner`, `workers/yt-strategy-extractor`)의 `backtest.js`·`trade-engine.js`·`strategy-guard.js` 등은 **수정하지 않는다**(진행 중인 안전장치 PR과 충돌 방지).
- 규칙·비용 가정은 기존 스캐너(`FEE_SLIPPAGE_PCT 0.25%`)보다 보수적으로 명시 분해했다(`src/config.mjs`).
