# 유튜브 매매법 주식 종목 스캐너 (PWA 앱)

GitHub Pages에 올리기만 하면 **PC·모바일 홈 화면에 설치해 쓰는 v7.3 PWA 앱**입니다.

## 포함된 기능
- **100% 캔들 차트(v7.3)**: 양봉 붉은색(`#ef4444`) / 음봉 푸른색(`#2563eb`), 종가만 오는 응답도 자동 OHLC 정규화
- **유튜브 + PDF·이미지·문서 통합 분석 UI** (Word/Excel/PowerPoint, 한글, Markdown, CSV, TXT 등) 및 **자체 성장형 품질 리포트** (v6)
- **40종목 스캔** (코스피 16 · 코스닥 16 · 미국 8) + 상세 전략 PDF/HTML 리포트 저장
- **매매법 보관함**: 서버 동기화 + 불러오기 시 **사용설명법 메모 자동 채움** + 저장 전 중복·유사 매매법 확인 + 초기 시드 백업(`data/strategies-seed-35.json`, 35건)
- **최신 Worker 소스 포함**: `workers/yt-strategy-extractor` (v7.1 `inlineData` 수정본), `workers/toss-strategy-scanner` (v7)

## 매매법 추출 운영 지침
- 여러 유튜브 URL은 줄바꿈·쉼표·공백으로 입력하며, 중복 영상은 한 번만 처리합니다. 각 영상은 별도 매매법으로 추출되고 실패한 영상이 있어도 나머지는 계속 처리합니다.
- 여러 메모는 제목·번호·줄바꿈으로 구분합니다. 영상 URL을 우선하고, 제목·고유 키워드가 명확할 때만 매칭하며 불명확한 메모는 직접 지정할 수 있습니다. 메모가 없는 영상은 영상만으로 분석합니다.
- 결과마다 원본 제목·URL과 반영된 메모를 확인할 수 있습니다. 상세 운영 규칙과 검증 항목은 [운영 지침](OPERATING_GUIDELINES.md)을 참고하세요.
- STEP 1에서 PDF·이미지와 함께 Word(`.docx`/`.doc`), Excel(`.xlsx`/`.xls`), PowerPoint(`.pptx`/`.ppt`), 한글(`.hwp`/`.hwpx`), OpenDocument, Markdown(`.md`), CSV(`.csv`/`.cvs`), TSV, TXT, RTF, JSON/XML/HTML을 첨부할 수 있습니다. 파일은 최대 10개, 파일당 10MB이며 문서 텍스트는 파일당 16,000자까지 분석합니다. 구형 Office 파일은 텍스트를 읽을 수 없는 경우 PDF/TXT로 저장해 주세요.

## 3단계 배포 & 앱 설치
1. **GitHub 저장소 업로드**: 새 저장소(예: `yt-strategy-scanner`)를 만들고 이 폴더의 모든 파일을 `main` 브랜치에 push / 업로드합니다.
2. **Pages 켜기**: GitHub 저장소 **Settings → Pages → Source**에서 **GitHub Actions**를 선택하면 자동 배포(`.github/workflows/deploy-pages.yml`)가 실행됩니다.
3. **휴대폰·PC 앱 설치**: 배포된 주소(`https://<아이디>.github.io/<저장소명>/`)를 Chrome/Safari로 열고 **“홈 화면에 추가”** 또는 **“앱 설치”**를 누릅니다.

> **배포 규칙(필수)**: **앱 셸(`index.html`·`js/`)을 변경하면 같은 PR에서 `sw.js`의 `CACHE_NAME`을 반드시 범프**하라(`yt-strategy-scanner-v22.N` → `v22.N+1`). 홈 화면 PWA는 서비스 워커 캐시를 쓰기 때문에 범프하지 않으면 수정분이 며칠간 반영되지 않는다. `tests/pwa-cache-hf-guard.test.mjs`(CI `npm test --prefix workers/yt-strategy-extractor` 에 포함)와 PR 체크리스트(`.github/pull_request_template.md`)가 이 규칙을 검사한다.

## (선택) Arena API 테스트 경로
- 기본 매매법 분석은 기존대로 `POST /api/extract-strategy`(Gemini) 를 씁니다. 기본 경로는 바뀌지 않습니다.
- `ARENA_API_KEY` Secret 을 등록하면 테스트 전용 `POST /api/extract-strategy-arena` 가 열립니다. Arena API(OpenAI 호환 `https://api.arena.ai/v1/chat/completions`)를 같은 프롬프트·같은 JSON 스키마로 호출해 결과를 비교할 수 있습니다.
- 모델은 `ARENA_MODEL` Secret/변수로 지정합니다(미지정 시 `arena-auto`). 예: `gemini-3.8-flash`, `claude-haiku-5-5`.
- Arena API 는 선불 크레딧제입니다. 크레딧이 없으면 402 를 돌려주며 이 경로는 `arena_credits_exhausted` 로 응답합니다(자동 충전·과금 없음).

## (선택) Cloudflare Worker v7.1 재배포
PDF·문서 단독 분석과 멀티모달 분석까지 완전히 켜려면 아래 명령으로 Worker를 재배포하세요(키는 `wrangler secret put`으로만 등록):
```bash
cd workers/yt-strategy-extractor
npx wrangler deploy
```

## (v22.4) 매매법 등록 입구 게이트 (자동 업그레이드·중복/죽은신호 알림·삭제)
새 매매법이 보관함에 **등록(저장)되기 전**에 0토큰 결정론 게이트를 거칩니다. 공용 모듈은 `workers/yt-strategy-extractor/src/intake-gate.js`입니다.

- **`POST /api/strategies/preflight`** (읽기 전용 · KV 쓰기 0건): 저장 전 점검.
  - 요청: `{ strategy, name?, category?, memo?, video?, id?, analysis_status? }` (또는 `{ candidate: {...} }`, 또는 전략 객체 자체)
  - 응답: `{ ok, dryRun, kvWrites: 0, recommendedAction, blocked, reason, duplicates, issues, remainingIssues, upgradeSuggestion: { before, after, repairs, rounds, grade, validationStatus, costValidation }, qualityReport, grade, score, validationStatus, costValidation, strategy }`
  - `recommendedAction`: `REGISTER` | `REPAIR_AND_REGISTER` | `WARN_DUPLICATE` | `WARN_DEAD_SIGNAL`
  - 감지 항목: 같은 영상 URL/videoId · 파라미터 지문(지표·손절·익절·밴드) 동일 · 같은 제목/coreLogic · 규칙 유사(strategy-guard 재사용) / `RSI_BAND_IMPOSSIBLE`, `COLLAPSED_LOWER_BOUND`, `EMPTY_RULE`, `EXPLICIT_NO_STOP_CONFLICT`, `TARGET_EQ_STOP`, `STOP_LOSS_EQ_1` 등
  - 자동 복원 루프(최대 3라운드): 기반 파라미터 → 1차 손익비(≥1.7R) → 최종 익절(≥1차×1.8). 원본은 `qualityReport.originalParams`에 보존
  - 비용 반영 정적 검증: KR 왕복 **0.41%**, US 왕복 **0.23%**(수수료 0.015%/측 + 거래세 0.18%(KR 매도) + 슬리피지 0.10%/측). 실측 시세가 없으므로 승률은 만들지 않고 `validationStatus: STATIC_VALID_NEEDS_OOS | STATIC_REPAIRED_NEEDS_OOS | BLOCKED_UNREPAIRABLE`로 정직하게 표기
  - 등급: `A/B/C/QUARANTINE`
- **`POST /api/strategies`** (기본 ON): 게이트 실행 후 중복 또는 복원 불가 죽은 신호이면 저장을 보류하고 **`409 { error: 'intake_blocked', reason, duplicates, issues, upgradeSuggestion, qualityReport }`** 반환.
  - `forceRegister: true` → 경고 확인 후 강제 등록(`intakeGate.forced: true` 기록)
  - `skipIntakeGate: true` → 기존 클라이언트 호환 우회(메타 없음)
  - `applyUpgrade: false` → 복원 제안은 보고서에만 남기고 원본 파라미터로 저장
  - 통과 시 저장 항목에 `qualityReport`·`intakeGate` 메타(원본 파라미터 보존)가 첨부됩니다.
- **`DELETE /api/strategies/:id`**: 게이트의 `[기존 중복 건 삭제]`가 재사용. 응답은 `{ ok, deleted, removed, id, count, categories, persisted }`로 정규화.
- **UI**: 저장/등록 클릭(및 분석 후 자동 등록) 시 먼저 `preflight`를 호출하고, 중복·죽은 신호가 감지되면 커스텀 모달(`#intakeGateBackdrop`, `confirm()/prompt()` 미사용)에 중복 목록·죽은 신호 원인(1줄씩)·`before → after` 복원 제안을 보여주고 `[자동 복원 후 재검증·등록]` / `[이 전략 삭제/취소]` / `[기존 중복 건 삭제]` / `[그래도 등록(강제)]` 버튼을 제공합니다. 목록 카드에는 `검증 완료` / `규칙 복원됨` / `OOS 검증 필요` 배지가 표시됩니다.
- **테스트**: `tests/intake-gate.test.mjs`(단위·API 30개), `tests/strategy-intake-gate-ui.spec.mjs`(Playwright 390px 4개). 실행: `npm test --prefix workers/yt-strategy-extractor` · `node --test tests/strategy-intake-gate-ui.spec.mjs`

## (v22.5) 🧪 매매법 메이커 v1 — 0토큰 결정론 토너먼트 + 자가 성장 스킬 + 선택 Arena 모드
한 줄 자연어 입력(예: `RSI 매매법 만들어줘`, `MACD 돌파`, `볼린저 역추세`, `모멘텀 추세`, `변동성 돌파`)으로 **구조가 다른 후보 5종**을 설계·검증하고 Before/After로 비교하는 엔진입니다. 핵심 모듈은 `workers/yt-strategy-extractor/src/strategy-maker.js`(엔진) · `src/maker-evolve.js`(자가 성장 스킬 원장)입니다.

- **정직성 원칙**: Worker 에 실측 시세가 없으므로 승률·수익률을 만들지 않으며 모든 결과를 `STATIC_VALID_NEEDS_OOS`(OOS 검증 필요)로 표기합니다. 손익분기 승률은 ① 전량 1차 청산 기준(참고) ② 분할익절(50% 1차·잔여 50%) 보수 `q=0` / 낙관 `q=1` 범위로 분리하고 점수에는 보수 기준만 씁니다. 비용은 KR 왕복 0.41% · US 왕복 0.23% 를 반영합니다.
- **후보 5종**: `baseline`(단순 원형·Before 기준) · `variant_trend`(SMA200/60일선 추세 필터) · `variant_reversion`(평균회귀 다중 조건) · `variant_atr`(ATR 동적 손절·트레일링 + 손익비 ≥1.7R) · `variant_regime`(하락장·고변동성 휴식 스위치 + 거래량 필터). 사용자 토글(`하락장 휴식`·`ATR 손절`·`거래량 필터`·`KR/US`)과 자가 성장 학습 가중치(±3점 상한)에 따라 승자가 실제로 바뀝니다(1·2위 3점 미만이면 ‘동급’ 표시).
- **안전 가드**: 1% 손절(`STOP_LOSS_EQ_1`)·목표=손절(`TARGET_EQ_STOP`)·RSI 불가 밴드(`RSI_BAND_IMPOSSIBLE/INVERTED`)와 하드 차단 패턴(`tight_stop_1pct`·`target_eq_stop`·`rsi_impossible`)은 점수 0·`QUARANTINE`·저장 불가. 선호 기각은 하드 차단이 아니라 감점이며 반복 기각(4회·저장 0) 시에만 학습 억제(soft mute)되고 저장하면 해제됩니다.
- **자가 성장 스킬(`maker_skill_state_v1` 키 전용 · `saved_strategies` 무손상)**
  - `generate`/`validate`(엔진 자동 선택)는 노출·xp만 기록하고 가중치를 올리지 않습니다(자기강화 편향 차단).
  - 사용자 `[보관함에 저장]` → weight +0.25·saves+1·xp+10 / `[기각]` → weight −0.2·rejects+1.
  - 저장 3회 이상·가중치 ≥0.45·저장 > 기각이면 템플릿 승격(`promotedTemplates`). xp 기준 `[0,30,80,160,280,450,700]` 으로 Lv 상승.
  - `eventId`/`operationId` 멱등으로 재전송 중복 반영을 막고, `withStateMutation`(DO 락 + 낙관적 CAS)으로 직렬화합니다.
- **API**
  - `POST /api/maker/generate` — 요청 `{ prompt, market?, toggles?: { regimeSwitch, atrStop, volumeFilter }, mode?: "fast" | "arena", recordSkill?: boolean, operationId?, arenaModel? }` → 응답 `{ ok, intent, candidates(점수순), winner, baseline, comparison, explanation, pipelineSteps, arena, arenaFallbackReason, skillState, honest }`
  - `GET /api/maker/skill-state` — `{ level, runs, promotedTemplates, blockedPatterns, topPatterns, ... }` (읽기 전용, KV 쓰기 없음)
  - `POST /api/maker/feedback` — `{ action: "save" | "reject", candidateId?, patterns?, eventId? }` → 스킬 원장만 갱신(`libraryUntouched: true`)
- **✨ Arena 모드(선택 버튼을 명시적으로 누를 때만 호출)**: `ARENA_API_KEY` 로 Arena 상위모델(기본 `claude-opus-5-6`, `MAKER_ARENA_MODEL`/`arenaModel` 로 설정)을 호출해 고급 가설 1~2종을 생성, 서버가 실행 필드에서 패턴을 재도출하고 안전 가드·비용 검증·토너먼트에 합류시킵니다. 모델 출력은 비신뢰로 취급해 타입·범위 위반은 클램프 없이 거부하고 `max_tokens 1500` 을 강제합니다. 키 없음/402/타임아웃/JSON·스키마 실패 시 **0원 fast 결과로 안전 폴백**하고 `arenaFallbackReason`·`billingStatus`(`not_called`·`not_charged_402`·`charged`·`reported_zero_cost`·`unknown`)를 정직하게 표시합니다.
- **UI**: `06 매매법 메이커` 탭(모바일 하단 탭 포함) — 한 줄 입력 + 예시 칩, 노코드 토글 칩, `[⚡ 0원 빠른 설계 (생성·검증)]` / `[✨ Arena 상위모델 정밀 설계]`, 4단계 진행바, Before/After 카드, 후보 5종 랭킹(`[📁 보관함에 저장]` → 기존 v22.4 `preflight` 입구 게이트 자동 연동 / `[🚫 기각(스킬 피드백)]`), 자가 성장 스킬 대시보드. `confirm()`/`prompt()` 미사용 · 외부 CDN/URL 없음(미니앱 빌드 호환).
- **테스트**: `tests/strategy-maker.test.mjs`(단위·API 47개), `tests/strategy-maker-ui.spec.mjs`(Playwright 390px 3개). 실행: `npm test --prefix workers/yt-strategy-extractor` · `node --test tests/strategy-maker-ui.spec.mjs`

## (v22.6) 알림 결과 항목 클릭 이동(대상 선택 바텀시트) + 보관함 서버 정본 동기화
- **알림 항목 이동**: 🔔 실시간 알림 모달의 이력 항목(✅/📝)을 누르면(또는 Enter/Space) **이동 대상 선택 바텀시트**(`#alertNavBackdrop`)가 열립니다. 알림 유형 배지·종목/제목과 함께 실제 앱에 있는 관련 목적지만 추천 배지와 함께 보여줍니다.
  - `ENTRY_SIGNAL`·C안 규칙: 🎯 C안 매수권·예약 규칙 보기(추천·매칭 규칙 강조) / 📈 종목 상세·차트 보기 / 📚 전략 보관함에서 찾기 / 💼 가상 포지션 현황
  - `FVG_16KST_REPORT`: 📊 FVG 3단계 리포트 보기(추천·최상위 종목 카드 강조) / 📈 종목 상세 보기 / 🔎 스캐너 결과 목록
  - `STOP_LOSS`·`TAKE_PROFIT`·`EXIT`·`POSITION`·`AUTO_TP`·`AUTO_SL`: 💼 가상 포지션·보유 현황(추천) / 📈 종목 상세·차트 보기 / 🎯 C안 매수권·예약 규칙 보기
  - `TEST`: 🔔 텔레그램 알림 설정 확인(추천·모달 유지 + 설정 강조·토큰 입력 포커스) / 💼 가상 포지션·감시 현황 / 🎯 C안 매수권·예약 규칙 보기
  - 기타·미인식 유형: 스캐너 결과 / 가상 포지션 / 텔레그램 알림 설정으로 안전 폴백(dead click 없음)
  - 닫기 버튼·배경 클릭·Escape 로 닫히며, 모든 알림 문자열은 `textContent`로만 렌더링해 XSS를 차단합니다. 거래 로직·PIN(428)·텔레그램 시크릿은 변경하지 않았습니다.
- **보관함 서버 정본화**: `syncLibraryFromServer()` 가 `GET /api/strategies` 성공 시 서버 목록을 단일 정본으로 삼아 로컬 `localStorage`(및 IndexedDB 백업)의 삭제된 유령 캐시를 제거하고, 아직 업로드가 끝나지 않은 로컬 생성분(`_localPending === true` / `syncStatus === 'pending'`)만 보존합니다. 업로드 성공 시 플래그를 해제하고, 네트워크 실패 시에는 기존 캐시 목록을 그대로 유지합니다.
- **테스트**: `tests/alert-item-nav.spec.mjs`(Playwright 390px 2개), `tests/library-sync-authoritative.spec.mjs`(Playwright 390px 2개). 실행: `node --test tests/alert-item-nav.spec.mjs tests/library-sync-authoritative.spec.mjs`

## (v22.7) 📊 16:00 KST FVG 3단계 구조 리포트 v2 + 종목별 실측 승률 선별
- **데이터 무결성**: 스캔을 확정 5년 일봉(2,500봉 내외·KR Naver KRX / US Yahoo)으로 확장하고 장중 부분 봉을 차단합니다(`dropUnclosedDailyBars`: KR 15:40 KST·US 16:10 ET 이전 오늘 봉 제거, OHLC 불량·중복 제거, 65봉 미만 제외). 리포트에 `dataIntegrity`(마지막 확정 봉 날짜·봉 수·부분봉 제외·stale)를 저장합니다.
- **정직한 점수·비용**: S+/`승률 68% Pro` 과장 문구 제거 → 등급 **A/B/C/관찰** + 구조점수(100) + 왕복비용(KR 0.41%/US 0.23%) 후 R:R·이론 손익분기·실측 경험 손익분기·ATR 거리·무효화 조건·반론 1줄. 상태머신(PENDING→FILLED→PARTIAL→CLOSED)을 라이브·백테스트·실측 통계가 공유하며, 이미 체결·청산된 셋업(FILLED_OPEN/STOPPED/TP2_DONE/TIME_EXIT)은 신규 추천에서 제외합니다.
- **종목별 실측 FVG 승률**: 같은 3단계 FVG 규칙으로 5년 일봉의 **완결 거래만 N**으로 `sampleSize`·`winRatePct(W/N)`·`expectancyPct/expectancyR`·`profitFactor`·`breakEvenWinRatePct`·`empiricalBreakEvenWinRatePct`·`winRateEdgePct`·`wilsonLowerPct`(Wilson 95% 하한)·`confidenceFlag`·`badge`를 산출합니다.
  - 배지: **검증 후보**(N≥10 · 이론·경험 분기선 우위>0 · 기댓값>0 · Wilson 하한>경험 BE) / **소표본 참고**(1≤N<10 우위 양수) / **우위 없음** / **표본 없음**. N=1 100%가 상단에 오지 않도록 `rankScore`는 N≥10만 산출하고 모든 통계 정렬은 N≥10 그룹을 먼저 둡니다.
- **텔레그램 v2**: `결론 1줄 → 시장 국면(스캔 유니버스 브레드스·ADX·ATR) → 확정 일봉 데이터 → 핵심 Top(통계적 우위 활성만: 진입/손절/비용 후 R:R/손익분기/실측 승률/무효화/반론) → 🎯 실측 승률형 상위 후보(검증 후보만, 0개면 관망 권고 문구) → 대기/무효화/미관측 → 면책`. 전일 대비 신호 변화(신규 도달/유지/무효화/미관측)를 분리합니다.
- **앱 UI(390px)**: 결론·국면 배너, 정렬(`종합 점수(기댓값·승률)` / `실측 승률순(Wilson 하한)` / `기댓값·PF순` / `손익비(R:R)순`), 필터(`표본 N≥10만`, `기댓값(+)만` — 기본 OFF로 알림 이동 카드 강조와 호환). 구버전 리포트(통계 없음)는 안전하게 표시합니다.
- **OSS 장착·레드팀**: `wilson-interval@6.0.1`(MIT) + 기존 `simple-statistics`(ISC)·`trading-signals`(MIT) ADX/EMA → [`docs/fvg-oss-skills.md`](docs/fvg-oss-skills.md). Arena 상위모델(`claude-opus-5-6`·`gpt-6.3-astra`) 3라운드 감사·레드팀·검증 기록은 `strategy-lab/out/fvg-16kst-v2/`.
- **테스트**: `node --test tests/fvg-report-v2.test.mjs tests/engine-guard.test.mjs` (47), `workers/yt-strategy-extractor: npm test` (245), Playwright 390px `tests/fvg-report-ui.spec.mjs` (1) · `tests/alert-item-nav.spec.mjs` (2). 실데이터 dry-run: `node strategy-lab/scripts/fvg-dryrun.mjs`(LIVE KV·텔레그램·Gemini 무변경).

## (v22.7) 📊 보유종목 ‘결과보기’ 버튼(반짝임) + 정밀 재분석 결과 모달
- **보유 카드 버튼**: 포트폴리오 보유종목 카드(`#pfHoldingsList .pf-item`)에 **`[🔍 정밀 재분석] [📊 결과보기] [삭제]`** 순서로 버튼을 배치합니다(390px에서 자연스럽게 줄바꿈, 가로 넘침 없음).
  - 결과 없음: `📊 결과보기`가 흐린 점선 상태(`aria-disabled`)로 표시되고, 탭하면 앱 안의 토스트로 `먼저 ‘정밀 재분석’을 실행해 주세요`를 안내합니다(dead click 없음).
  - `🔍 정밀 재분석` 실행 중: 해당 카드 버튼이 **`⏳ 분석 중…`**(disabled·스피너)로 바뀌어 중복 탭을 막고 진행 상황을 즉시 보여줍니다. 카드에서 실행할 때는 정밀진단 섹션으로 강제 자동 스크롤하지 않습니다.
  - 완료: 결과를 보유 ID 기준 `localStorage`(`yt_portfolio_reanalyze_results_v1`)에 `analyzedAt`·`isNew: true`와 함께 저장하고, **`✨ 결과보기` + `NEW` 배지**가 `@keyframes resultSparkle` 반짝임으로 빛납니다(`prefers-reduced-motion: reduce`에서는 애니메이션 정지).
  - API 실패: 성공으로 속이지 않고 오류 사유를 저장해 **`⚠️ 결과보기` + `오류` 배지**로 표시하며, 모달에서 사유와 `[🔄 다시 분석]`을 제공합니다.
- **결과보기 모달**(`#pfReBackdrop`, 바텀시트/모달): 종목명·코드·분석 시각(KST), 평단·수량·분석 시점 평가손익, 매칭된 최적 매매법(점수·등급·판정·매수밴드·1차 목표·최종 익절·손절·R:R·충족 조건·주의 리스크·전략 요약·2·3위 추천), 기술적 지표 요약(이동평균·RSI·MACD·ADX·볼린저·거래량·VWAP·지지/저항·ATR·수급·진단), 미국 금융 이벤트 민감도를 실제 저장 결과로 표시합니다. `[🔄 다시 분석]`, `[🎯 정밀진단 섹션으로 이동]`, `[닫기]` 버튼과 배경·Escape 닫기를 지원합니다.
- **NEW 해제**: 결과를 한 번 열람하면 `isNew: false`로 바꿔 반짝임을 멈추지만 버튼은 밝은 활성 상태로 유지되어 언제든 다시 열 수 있습니다(새로고침 후에도 저장 결과 유지).
- **빈 괄호 수정**: 티커·코드가 없는 보유종목 이름의 빈 괄호 `에이치브이엠 ()`를 숨깁니다.
- **안전성**: 모든 모달 문자열은 `textContent`/DOM API로만 렌더링(XSS 차단), `confirm()`/`prompt()` 미사용, 거래 로직·PIN·텔레그램 시크릿 무변경.
- **테스트**: `tests/portfolio-reanalyze-result.spec.mjs`(Playwright 390px 1개 — 빈 괄호 숨김·버튼 순서·빈 상태 토스트·⏳ 분석 중·NEW 반짝임·모달 내용·isNew 해제·재열람·새로고침 유지·오류/재시도·XSS 0·가로 넘침 0·콘솔/페이지 에러 0). 실행: `node --test tests/portfolio-reanalyze-result.spec.mjs`

## (v22.8) 📈 보관함 ‘종목이동’ 버튼(반짝임) + 추천 종목 섹션 점프
- **보관함 카드 버튼**: 저장된 매매법 카드(`#libList .lib-item`)에 **`[불러오기] [바로 스캔] [📈 종목이동] [삭제]`** 순서로 버튼을 배치합니다(390px 자연 줄바꿈, 가로 넘침 없음).
  - 스캔 전: `📈 종목이동`이 흐린 점선 상태(`aria-disabled`)로 표시되고, 탭하면 토스트 `먼저 ‘바로 스캔’을 실행해 주세요`를 안내합니다(dead click 없음).
  - `바로 스캔` 실행 중: 해당 카드 버튼이 **`⏳ 스캔 중…`**(disabled)로 바뀌고 보관함 상태 문구·토스트로 진행 상황을 알려줍니다. 종목이동 버튼도 실행 중에는 잠깁니다.
  - 완료: 전략 ID 기준 `localStorage`(`yt_lib_scan_results_v1`)에 `matchedCount`·`scannedAt`·`topTickers[]`·`isNew: true` 경량 메타를 저장하고, **`📈 종목이동` + `N종목` + `NEW` 배지**가 `@keyframes resultSparkle`·`resultShimmer` 반짝임으로 빛납니다(`prefers-reduced-motion: reduce` 정지). 전략 삭제 시 해당 기록도 정리합니다.
  - 0건: 반짝임 없이 차분한 앰버 **`0건`** 배지로 정직하게 표시합니다(과장 없음).
  - 스캔 실패: 성공으로 속이지 않고 오류 사유를 저장해 **`⚠️ 오류`** 배지로 표시하며, 탭하면 저장된 오류 사유를 토스트로 보여줍니다.
- **종목이동 동작**: `isNew: false`로 바꿔 반짝임을 멈추고(이후에도 밝은 활성 상태 유지), 스캐너 탭으로 전환해 `#step3Card` 추천 종목 카드로 부드럽게 스크롤·펄스 링(`libScanPulse`) 강조 후 `‘매매법명’ 추천 N종목으로 이동했어요` 토스트를 보여줍니다. 이전 세션 저장 결과만 있고 메모리에 없는 경우에는 전략을 다시 불러와 새로 스캔한 뒤 같은 방식으로 이동합니다(빈/다른 전략 결과에 떨어지지 않음).
- **안전성**: 모든 문자열은 `textContent`/DOM API로만 렌더링(XSS 차단), `confirm()`/`prompt()` 미사용, 거래 로직·PIN·텔레그램 시크릿 무변경.
- **테스트**: `tests/library-scan-jump.spec.mjs`(Playwright 390px — 버튼 순서·빈 상태 토스트·⏳ 스캔 중·NEW 반짝임·isNew 해제·추천 종목 이동/강조·0건·오류·새로고침 후 재스캔 이동·삭제 시 기록 정리·가로 넘침 0·콘솔/페이지 에러 0). 실행: `node --test tests/library-scan-jump.spec.mjs`

## (v22.10) 🛡️ KIS 모의·실전 키 분리 + 실전 전환 안전가드 + 관찰 전용 매매법 주문 차단
- **자격증명 슬롯 분리**: 모의투자는 `KIS_PAPER_APP_KEY`·`KIS_PAPER_APP_SECRET`·`KIS_PAPER_ACCOUNT_NO`, 실전은 `KIS_LIVE_APP_KEY`·`KIS_LIVE_APP_SECRET`·`KIS_LIVE_ACCOUNT_NO` 를 사용합니다. 해당 모드의 전용 슬롯이 **아예 없을 때만** 레거시 `KIS_APP_KEY`·`KIS_APP_SECRET`·`KIS_ACCOUNT_NO` 로 폴백하며, 전용 슬롯이 일부만 설정(`incomplete`)돼 있으면 레거시로 폴백하지 않고 차단(fail-closed)합니다. 키·계좌 값은 응답·로그에 싣지 않습니다.
- **`GET /api/trade/status` 진단 필드**: `kis.hasPaperCredentials`·`kis.hasLiveCredentials`·`kis.credentialSource`(`dedicated_paper` | `dedicated_live` | `legacy_fallback` | `none`), 그리고 실전 전환 준비 요약 `liveReadyCheck`(`pinConfigured`·`hasLiveCredentials`·`killSwitchInactive`·`adoptStrategyAvailable`·`adoptStrategyCount`·`blockingReasons`·`ready`)를 비밀값 없이 반환합니다.
- **실전 전환 가드**: `POST /api/trade/mode` live 전환은 PIN(미설정 시 428 `pin_setup_required`)·`confirm: "LIVE_MODE_CONFIRMED"`·실전 자격증명을 모두 요구합니다. 모의 전용 키만 있는데 실전을 요청하면 409 `live_credentials_missing` 으로 거부하며 모드 오버라이드를 저장하지 않습니다. 실행 단계도 실전 자격증명이 없으면 409 `live_credentials_missing`(모의는 `paper_credentials_missing`)으로 차단합니다. 킬스위치(423)·`MAX_ORDER_KRW` 상한·DO 원자 락은 그대로 유지됩니다.
- **관찰 전용 매매법 차단**: `observationOnly`·`[HOLD·관찰]` 앞 배지·`status: HOLD`·`grade: QUARANTINE` 등으로 표시된 매매법은 `POST /api/auto-trade/execute` 와 `POST /api/auto-trade/rules` 에서 409 `observation_only_blocked` 로 하드 차단됩니다(보관함 열람은 그대로 허용, `executionPolicy`·`health.observationOnly` 로 표시). 보관함 조회 자체가 실패하면 매매법을 참조한 주문은 503 `strategy_policy_unavailable`(fail-closed).
- **중복 그룹 오탐 수정**: `traderKeyOf`·중복 묶음이 `[HOLD·관찰]` 앞 배지를 떼고 이름을 비교해 모든 관찰 전략이 `hold` 한 그룹으로 묶이던 문제를 고쳤습니다.
- **테스트**: `tests/kis-live-readiness.test.mjs`(29건) — 전용/레거시 라우팅·토큰 발급·전환 거부·liveReadyCheck·관찰 전용 차단·traderKeyOf 포함. `npm test --prefix workers/yt-strategy-extractor` 274건, 스캐너 29건.

## (v22.11) 🔘 KIS 모의·실전 토글 — 앱 내 확인 모달(미니앱 WebView `confirm` 차단 대응)
- 트레이딩 허브 C안의 `[🧪 모의투자 (Paper)]` / `[⚡ 실전투자 (Live)]` 토글에서 **실전투자 전환 확인을 `window.confirm` 대신 앱 내 모달**(`#kisModeConfirmBackdrop`)로 받습니다. 미니앱 WebView는 `confirm()` 이 항상 거부로 응답해 실전 전환이 불가능했고, 빌드 스크립트도 이를 차단 안내로 바꿔 두었습니다.
- **PIN 미잠금 상태에서 전환 시도**: 서버 `401 auth_required` 를 감지해 `🔒 먼저 PIN 잠금 해제가 필요합니다` 안내와 함께 PIN 잠금 해제 모달을 즉시 연결합니다.
- **전환 성공 시**: 토글 강조·모드 배지·상단 상태 문구를 갱신하고 `GET /api/auto-trade/balance` 로 새 모드 계좌의 잔고를 **즉시 재조회**합니다(`refreshKisBalance(true)`).
- 전환 요청은 기존 `Authorization: Bearer <JWT>`(보안 모듈의 fetch 인터셉터)를 그대로 사용하면 됩니다. 실주문 확인(`prompt`) 차단은 미니앱에서 그대로 유지됩니다.
- **테스트**: `tests/kis-mode-toggle.spec.mjs` (390px Playwright, 앱 내 모달·PIN 401 연결·잔고 즉시 갱신·모의 복귀).

## (v22.13) 🔄 홈 화면 PWA 캐시 범프 + HF 연동 상태 표시 수정
- **PWA 캐시 미갱신 수정**: `sw.js` `CACHE_NAME` 을 `yt-strategy-scanner-v22.11` → **`yt-strategy-scanner-v22.13`** 으로 범프. v22.12(PR #29)에서 `sw.js` 를 빠뜨려 홈 화면 PWA 가 v22.11 앱 셸 캐시를 계속 서빙하던 문제를 해결합니다(새 SW 활성화 시 구 캐시 전체 삭제).
- **`Hugging Face 연동 상태 확인 중…` 멈춤 수정** (`js/huggingface-ui.js`):
  - 모든 HF fetch(`/api/hf/config` GET·POST, `/api/hf/sentiment`, `/api/hf/forecast`)에 **8초 타임아웃**(`AbortController`) 적용 — 응답이 없어도 영원히 대기하지 않습니다.
  - `refreshHfConfig()` 의 빈 `.catch(function () {})` 제거: HTTP 비정상(`!r.ok`·`d.ok === false`) 또는 네트워크 실패·타임아웃 시 **`#hfConfigSummary` 에 실제 사유 문구**를 표시합니다(`⚠️ Hugging Face 연동 상태 확인 실패: …`).
  - 감성 분석·10일 확률 밴드 카드도 비정상 응답 시 `분석 중…` 에서 멈추지 않고 오류 사유를 표시합니다.
- **재발 방지 자동 검사**: `tests/pwa-cache-hf-guard.test.mjs` (정적 가드 5건 — ⓐ `CACHE_NAME` 형식, ⓑ `index.html`·`js/` 최신 버전 대비 `CACHE_NAME` 지연 금지, ⓒ `APP_SHELL` 모듈 누락 금지, ⓓ `refreshHfConfig()` 빈 catch 금지, ⓔ 파일 전체 빈 catch 금지) + PR 체크리스트(`.github/pull_request_template.md`). `workers/yt-strategy-extractor` 의 `npm test` 목록에 포함되어 push·일일 점검 CI(`e2e-watchdog`)에서도 실행된다.
- **테스트**: `node --test tests/pwa-cache-hf-guard.test.mjs`

## 시드 데이터 복원
앱 내 보관함의 **JSON 가져오기**에서 `data/strategies-seed-35.json`을 선택하면 사용설명법이 포함된 35개 매매법을 언제든 복원할 수 있습니다.
