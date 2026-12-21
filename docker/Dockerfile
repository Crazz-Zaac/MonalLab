FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MONAL_FRONTEND_DIR=/app/frontend \
    MONAL_OLLAMA_URL=http://ollama:11434

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml README.md ./
COPY src ./src
COPY frontend ./frontend

RUN pip install --no-cache-dir -e ".[web,math]"

WORKDIR /workspace

EXPOSE 8787

CMD ["monal", "serve", "--host", "0.0.0.0", "--port", "8787"]
