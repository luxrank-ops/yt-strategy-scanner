# ==========================================================================
# app.py — Hugging Face ZeroGPU & CPU basic 100% 공식 호환 Chronos-Bolt 서버
# - ZeroGPU 필수 규칙 준수: @spaces.GPU 데코레이터 + 플랫폼 내장 torch/gradio 사용
# - 우리 앱 호출 엔드포인트: POST /predict (P10 / P50 / P90 JSON 반환)
# ==========================================================================

import os
from typing import List, Optional
import torch
import gradio as gr
import uvicorn
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from chronos import BaseChronosPipeline

# ZeroGPU 공식 spaces 모듈 로드 (CPU basic 환경에서는 자동 폴백)
try:
    import spaces
except ImportError:
    class _SpacesShim:
        @staticmethod
        def GPU(fn=None, **_kwargs):
            return fn if fn is not None else (lambda f: f)
    spaces = _SpacesShim()

MODEL_ID = os.getenv("CHRONOS_MODEL_ID", "amazon/chronos-bolt-tiny")
REQUIRED_API_KEY = os.getenv("SPACE_API_KEY", "").strip()

_pipeline = None


def get_pipeline() -> BaseChronosPipeline:
    """amazon/chronos-bolt-tiny 모델을 메모리에 1회 로드하고 재사용합니다."""
    global _pipeline
    if _pipeline is None:
        _pipeline = BaseChronosPipeline.from_pretrained(
            MODEL_ID,
            device_map="cpu",
            torch_dtype=torch.float32,
        )
    return _pipeline


def run_chronos_quantiles(values: List[float], prediction_length: int = 10):
    """과거 종가 리스트에서 향후 N거래일 P10(보수)·P50(중앙)·P90(낙관) 확률 밴드를 계산합니다."""
    clean_values = [float(v) for v in values if isinstance(v, (int, float)) and v > 0]
    if len(clean_values) < 10:
        raise ValueError("최소 10개 이상의 유효한 종가 데이터가 필요합니다.")

    pipe = get_pipeline()
    context_tensor = torch.tensor(clean_values, dtype=torch.float32)
    quantiles, _median = pipe.predict_quantiles(
        context=context_tensor,
        prediction_length=prediction_length,
        quantile_levels=[0.1, 0.5, 0.9],
    )
    q_low = [round(float(x), 4) for x in quantiles[0, :, 0].tolist()]
    q_med = [round(float(x), 4) for x in quantiles[0, :, 1].tolist()]
    q_high = [round(float(x), 4) for x in quantiles[0, :, 2].tolist()]
    return q_low, q_med, q_high


# ── 1. FastAPI 서버 (우리 앱의 POST /predict 호출 전담) ──
app = FastAPI(title="YT Scanner Chronos-Bolt API", version="2.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)


class ForecastRequest(BaseModel):
    context: List[float] = Field(..., min_length=10, max_length=512)
    prediction_length: int = Field(default=10, ge=1, le=30)


@app.get("/health")
def health_check():
    return {
        "ok": True,
        "service": "yt-scanner-chronos-zerogpu-api",
        "model": MODEL_ID,
        "loaded": _pipeline is not None,
        "endpoint": "POST /predict",
    }


@app.post("/predict")
def predict_stock_band(
    req: ForecastRequest,
    authorization: Optional[str] = Header(default=None),
):
    if REQUIRED_API_KEY:
        token = ""
        if authorization and authorization.lower().startswith("bearer "):
            token = authorization[7:].strip()
        if token != REQUIRED_API_KEY:
            raise HTTPException(status_code=401, detail="유효한 인증 토큰이 필요합니다.")

    try:
        q_low, q_med, q_high = run_chronos_quantiles(req.context, req.prediction_length)
        return {
            "ok": True,
            "model": MODEL_ID,
            "prediction_length": req.prediction_length,
            "p10": q_low,
            "p50": q_med,
            "p90": q_high,
        }
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Chronos 추론 오류: {str(e)[:180]}")


# ── 2. Gradio UI (ZeroGPU @spaces.GPU 훅 충족 + 브라우저 테스트 화면) ──
@spaces.GPU(duration=30)
def gradio_test_fn(prices_csv: str, horizon: int):
    try:
        nums = [float(x.strip()) for x in str(prices_csv).replace("\n", ",").split(",") if x.strip()]
        p10, p50, p90 = run_chronos_quantiles(nums, int(horizon))
        return {
            "model": MODEL_ID,
            "p10_보수하단": p10,
            "p50_중앙예상": p50,
            "p90_낙관상단": p90,
        }
    except Exception as e:
        return {"error": str(e)}


with gr.Blocks(title="YT Scanner Chronos-Bolt API") as demo:
    gr.Markdown(
        """
        # 📈 YT Scanner — Amazon Chronos-Bolt 시계열 예측 서버
        **유튜브 매매법 주식 종목 스캐너** 전용 `amazon/chronos-bolt-tiny` 서버가 정상 실행 중입니다!
        - 앱 연동 주소: **`https://hakdory75-yt-scanner-chronos.hf.space/predict`**
        """
    )
    with gr.Row():
        inp_prices = gr.Textbox(
            label="테스트 종가 목록 (쉼표 구분, 10개 이상)",
            value="55000,55400,55900,55200,56100,56800,57200,56900,57500,58100,58400,58000",
        )
        inp_days = gr.Slider(minimum=5, maximum=15, step=1, value=10, label="예측 거래일")
    btn_test = gr.Button("🔮 Chronos 10일 확률 밴드 테스트", variant="primary")
    out_json = gr.JSON(label="예측 결과 (P10 / P50 / P90)")
    btn_test.click(fn=gradio_test_fn, inputs=[inp_prices, inp_days], outputs=out_json)

# Gradio 화면을 FastAPI 루트("/")에 마운트해 UI와 /predict API를 동시 제공
app = gr.mount_gradio_app(app, demo, path="/")

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=7860)
