---
title: YT Scanner Chronos API
emoji: 📈
colorFrom: indigo
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

# 📈 YT Scanner — Amazon Chronos-Bolt 무료 시계열 예측 서버

**유튜브 매매법 주식 종목 스캐너**의 2순위 기능(**향후 10거래일 AI 시계열 확률 주가 밴드**)에 아마존의 최신 딥러닝 모델 **`amazon/chronos-bolt-tiny`**를 무료로 연결하기 위한 Hugging Face Space 패키지입니다.

## 🚀 2분 만에 무료 서버 띄우는 방법

1. **Hugging Face Space 생성**:
   - https://huggingface.co/new-space 접속
   - **Space name**: `yt-scanner-chronos` (원하는 영문 이름)
   - **Select the Space SDK**: **`Docker`** → **`Blank`** 선택
   - **Space hardware**: **`CPU basic · 2 vCPU · 16 GB · FREE`** (완전 무료)
   - **Visibility**: `Public` (또는 `Private` — Private으로 만들면 본인의 `HF_TOKEN`으로만 접근 가능하여 가장 안전합니다!)
   - **[Create Space]** 클릭

2. **파일 4개 업로드**:
   - 생성된 Space 상단 **`Files` → `Add file` → `Upload files`** 클릭
   - 이 폴더(`hf-chronos-space/`) 안에 있는 4개 파일을 그대로 드래그해서 올린 뒤 **`Commit changes to main`** 클릭:
     - `Dockerfile`
     - `requirements.txt`
     - `app.py`
     - `README.md`

3. **앱에 엔드포인트 주소 붙여넣기**:
   - 2~3분 뒤 Space 상단 상태가 **`Running`**(초록색)으로 바뀌면 완성!
   - 내 Space의 실제 Direct URL(`https://내아이디-yt-scanner-chronos.hf.space`) 뒤에 **`/predict`**만 붙여서 복사하세요.
     - 예시: `https://luxrank-yt-scanner-chronos.hf.space/predict`
   - 앱 상단 **`[✨ HF AI]`** 버튼 클릭 → **커스텀 Chronos Space 엔드포인트** 칸에 붙여넣고 **[💾 토큰 암호화 저장 & 활성화]** 클릭!
   - 이제 **01 임의 종목 정밀진단**을 실행하면 엔진 표시가 **`Hugging Face · amazon/chronos Live Endpoint`**로 자동 전환됩니다!
