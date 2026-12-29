FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MONAL_FRONTEND_DIR=/app/frontend \
    MONAL_OLLAMA_URL=http://ollama:11434

# pandoc: Notes export to Word (.docx) and LaTeX.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 pandoc \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY pyproject.toml README.md ./
COPY src ./src
COPY frontend ./frontend

RUN pip install --no-cache-dir -e ".[web,math]"

WORKDIR /workspace

# Supplied by the publish workflow (the git ref the image was built from, e.g.
# v0.0.1). Declared here, after the pip install, so that bumping a version does
# not invalidate the cached dependency layers above it.
ARG APP_VERSION=dev
ENV MONAL_IMAGE_VERSION=$APP_VERSION

EXPOSE 8787

CMD ["monal", "serve", "--host", "0.0.0.0", "--port", "8787"]
