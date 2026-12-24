# ==========================================================================
# Dockerfile — Hugging Face 무료 Space(CPU basic)용 Chronos-Bolt 서버
# - 공식 Python 3.11 슬림 이미지 기반
# - Hugging Face Spaces 필수 포트 7860 자동 개방
# - 비루트(non-root) user(1000)로 보안 강화
# ==========================================================================

FROM python:3.11-slim

# 보안: 일반 사용자(uid 1000) 생성 (Hugging Face Space 권장 보안 표준)
RUN useradd -m -u 1000 user
USER user
ENV HOME=/home/user \
    PATH=/home/user/.local/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/home/user/.cache/huggingface

WORKDIR $HOME/app

# 1. 의존성 먼저 설치 (빌드 캐시 최적화)
COPY --chown=user requirements.txt .
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt

# 2. 서버 코드 복사
COPY --chown=user app.py .

# 3. Hugging Face Space 기본 포트 7860으로 FastAPI 서버 실행
EXPOSE 7860
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "7860"]
