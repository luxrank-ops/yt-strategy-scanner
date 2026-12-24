# ==========================================================================
# app.py — 유튜브 매매법 스캐너 전용 Amazon Chronos-Bolt 시계열 예측 API 서버
# 모델: amazon/chronos-bolt-tiny (CPU에서 0.3~1초 내외 초고속 확률 밴드 추론)
# 연동: Cloudflare Worker(yt-strategy-extractor)의 POST /api/hf/forecast와 100% 호환
# ==========================================================================

import os
from typing import List, Optional
import torch
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from chronos import BaseChronosPipeline

MODEL_ID = os.getenv("CHRONOS_MODEL_ID", "amazon/chronos-bolt-tiny")
# 선택 보안 키: Hugging Face Space Settings > Variables and Secrets에 SPACE_API_KEY 등록 시 활성화
REQUIRED_API_KEY = os.getenv("SPACE_API_KEY", "").strip()

app = FastAPI(
    title="YT Scanner Chronos-Bolt Forecast API",
    description="유튜브 매매법 주식 종목 스캐너용 향후 5~15거래일 확률 주가 밴드(P10/P50/P90) 예측 서버",
    version="1.0.0",
)

# 웹앱 및 Cloudflare Worker에서의 호출을 허용하는 CORS 설정
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)

# 서버 시작 시 모델을 1회만 메모리에 적재 (지연 로딩으로 콜드 스타트 안정화)
_pipeline = None


def get_pipeline() -> BaseChronosPipeline:
    """amazon/chronos-bolt-tiny 모델을 CPU 메모리에 1회 로드하고 재사용합니다."""
    global _pipeline
    if _pipeline is None:
        _pipeline = BaseChronosPipeline.from_pretrained(
            MODEL_ID,
            device_map="cpu",
            torch_dtype=torch.float32,
        )
    return _pipeline


class ForecastRequest(BaseModel):
    # 과거 일봉 종가 배열 (최소 10개 ~ 최대 512개)
    context: List[float] = Field(..., min_length=10, max_length=512)
    # 예측할 미래 거래일 수 (기본 10거래일, 최대 30일)
    prediction_length: int = Field(default=10, ge=1, le=30)


@app.on_event("startup")
def warm_up_model():
    """Space 컨테이너 부팅 시 모델을 미리 메모리에 올려 첫 요청 응답 속도를 높입니다."""
    try:
        get_pipeline()
    except Exception as e:
        print(f"[WARN] Startup warmup deferred: {e}")


@app.get("/")
def health_check():
    """브라우저에서 Space 주소를 열었을 때 정상 작동 여부를 확인하는 엔드포인트입니다."""
    return {
        "ok": True,
        "service": "yt-scanner-chronos-api",
        "model": MODEL_ID,
        "loaded": _pipeline is not None,
        "endpoint": "POST /predict",
        "note": "유튜브 매매법 스캐너 앱의 [✨ HF AI → 커스텀 Chronos Space 엔드포인트]에 이 주소 뒤에 /predict 를 붙여 입력해 주세요.",
    }


@app.post("/predict")
def predict_stock_band(
    req: ForecastRequest,
    authorization: Optional[str] = Header(default=None),
):
    """과거 종가 시계열을 받아 향후 N거래일의 P10(보수)·P50(중앙)·P90(낙관) 확률 밴드를 반환합니다."""
    # 선택 보안 검증: Space Secret에 SPACE_API_KEY가 설정된 경우 Bearer 토큰 확인
    if REQUIRED_API_KEY:
        token = ""
        if authorization and authorization.lower().startswith("bearer "):
            token = authorization[7:].strip()
        if token != REQUIRED_API_KEY:
            raise HTTPException(status_code=401, detail="유효한 인증 토큰이 필요합니다.")

    # 유효한 양수 종가만 정제
    clean_values = [float(v) for v in req.context if isinstance(v, (int, float)) and v > 0]
    if len(clean_values) < 10:
        raise HTTPException(status_code=400, detail="최소 10개 이상의 유효한 종가 데이터가 필요합니다.")

    try:
        pipe = get_pipeline()
        context_tensor = torch.tensor(clean_values, dtype=torch.float32)

        # 공식 Chronos-Bolt 확률 분위수 추론 (10% 하단, 50% 중앙, 90% 상단)
        quantiles, _median = pipe.predict_quantiles(
            context=context_tensor,
            prediction_length=req.prediction_length,
            quantile_levels=[0.1, 0.5, 0.9],
        )

        # 텐서 shape: [1, prediction_length, 3] → 파이썬 리스트 변환
        q_low = [round(float(x), 4) for x in quantiles[0, :, 0].tolist()]
        q_med = [round(float(x), 4) for x in quantiles[0, :, 1].tolist()]
        q_high = [round(float(x), 4) for x in quantiles[0, :, 2].tolist()]

        return {
            "ok": True,
            "model": MODEL_ID,
            "prediction_length": req.prediction_length,
            "p10": q_low,
            "p50": q_med,
            "p90": q_high,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Chronos 추론 오류: {str(e)[:180]}")
