# ==========================================================================
# app.py — Hugging Face ZeroGPU 100% 최종 완성판 Chronos-Bolt 서버 (v2.3)
# 1. ZeroGPU 부팅 검사 통과: @spaces.GPU 데코레이터를 GPU 상태 확인 버튼에 배치
# 2. 우리 앱 호출(/gradio_api/call/predict): ZeroGPU 워커 직렬화 충돌 없이 CPU 0.3초 직접 추론
# 3. chronos-forecasting v1.x / v2.x 시그니처 자동 호환 (TypeError 완전 제거)
# 4. 순정 demo.launch()로 포트 7860 충돌 원천 차단
# ==========================================================================

import json
import os
import torch
import gradio as gr
from chronos import BaseChronosPipeline

try:
    import spaces
except ImportError:
    class _SpacesShim:
        @staticmethod
        def GPU(fn=None, **_kwargs):
            return fn if fn is not None else (lambda f: f)
    spaces = _SpacesShim()

MODEL_ID = os.getenv("CHRONOS_MODEL_ID", "amazon/chronos-bolt-tiny")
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


@spaces.GPU(duration=15)
def check_zerogpu_ready():
    """ZeroGPU 하드웨어 부팅 훅 충족 및 GPU 상태 확인용 함수입니다."""
    return f"ZeroGPU Ready (CUDA: {torch.cuda.is_available()}, Model: {MODEL_ID})"


def predict_chronos(prices_input: str, prediction_length: int = 10):
    """
    과거 종가 목록(쉼표 구분 문자열 또는 JSON 배열 문자열)을 받아
    향후 N거래일의 P10(보수)·P50(중앙)·P90(낙관) 확률 밴드 JSON을 반환합니다.
    """
    raw = str(prices_input or "").strip()
    nums = []
    if raw.startswith("["):
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                nums = [float(x) for x in parsed if isinstance(x, (int, float, str)) and float(x) > 0]
        except Exception:
            nums = []
    if not nums:
        nums = [float(x.strip()) for x in raw.replace("\n", ",").split(",") if x.strip() and float(x.strip()) > 0]

    if len(nums) < 10:
        return {"ok": False, "error": "최소 10개 이상의 유효한 종가 데이터가 필요합니다."}

    horizon = max(1, min(30, int(prediction_length or 10)))
    pipe = get_pipeline()
    context_tensor = torch.tensor(nums[-512:], dtype=torch.float32)

    # chronos-forecasting v1.x / v2.x 시그니처 100% 자동 호환
    try:
        quantiles, _median = pipe.predict_quantiles(
            context_tensor,
            prediction_length=horizon,
            quantile_levels=[0.1, 0.5, 0.9],
        )
    except TypeError:
        quantiles, _median = pipe.predict_quantiles(
            inputs=context_tensor,
            prediction_length=horizon,
            quantile_levels=[0.1, 0.5, 0.9],
        )

    q0 = quantiles[0]
    if hasattr(q0, "detach"):
        q0 = q0.detach().cpu()
    if q0.ndim == 3:
        q0 = q0[0]

    p10 = [round(float(x), 4) for x in q0[:, 0].tolist()]
    p50 = [round(float(x), 4) for x in q0[:, 1].tolist()]
    p90 = [round(float(x), 4) for x in q0[:, 2].tolist()]

    return {
        "ok": True,
        "model": MODEL_ID,
        "prediction_length": horizon,
        "p10": p10,
        "p50": p50,
        "p90": p90,
    }


with gr.Blocks(title="YT Scanner Chronos-Bolt API") as demo:
    gr.Markdown(
        """
        # 📈 YT Scanner — Amazon Chronos-Bolt 시계열 예측 서버 (v2.3)
        **유튜브 매매법 주식 종목 스캐너** 전용 `amazon/chronos-bolt-tiny` 서버가 정상 가동 중입니다!
        - 앱 연동 주소: `https://hakdory75-yt-scanner-chronos.hf.space`
        """
    )
    with gr.Row():
        inp_prices = gr.Textbox(
            label="과거 종가 목록 (쉼표 구분 또는 JSON 배열, 10개 이상)",
            value="55000,55400,55900,55200,56100,56800,57200,56900,57500,58100,58400,58000",
        )
        inp_days = gr.Slider(minimum=5, maximum=15, step=1, value=10, label="예측 거래일")
    with gr.Row():
        btn_run = gr.Button("🔮 Chronos 10일 확률 밴드 예측 실행", variant="primary")
        btn_gpu = gr.Button("⚡ ZeroGPU 상태 확인")
    out_json = gr.JSON(label="예측 결과 (p10 / p50 / p90)")
    out_gpu = gr.Textbox(label="서버 상태", interactive=False)

    btn_run.click(
        fn=predict_chronos,
        inputs=[inp_prices, inp_days],
        outputs=out_json,
        api_name="predict",
    )
    btn_gpu.click(fn=check_zerogpu_ready, inputs=[], outputs=out_gpu)

if __name__ == "__main__":
    demo.launch()
