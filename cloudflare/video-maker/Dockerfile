FROM python:3.11-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/opt/model-cache \
    BANGLA_TTS_MODEL=EMTIAZZ/bangladeshi-bangla-tts-chatterbox-888k \
    NODE_OPTIONS=--max-old-space-size=8192

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg poppler-utils chromium ca-certificates curl xz-utils git build-essential \
    libsndfile1 libgl1 libglib2.0-0 libsm6 libxext6 libxrender1 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION=20.19.0
RUN arch="$(dpkg --print-architecture)" \
    && case "$arch" in amd64) node_arch=x64 ;; arm64) node_arch=arm64 ;; *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; esac \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
      | tar -xJ --strip-components=1 -C /usr/local

WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --upgrade pip \
      && pip install --index-url https://download.pytorch.org/whl/cpu \
      torch==2.6.0+cpu torchaudio==2.6.0 \
      && pip install -r /app/requirements.txt

COPY renderer/package.json renderer/package-lock.json /app/renderer/
RUN cd /app/renderer && npm ci --ignore-scripts --no-audit --no-fund
COPY renderer/ /app/renderer/
COPY server.py /app/server.py

RUN mkdir -p /app/jobs /opt/model-cache
EXPOSE 8080
CMD ["python", "/app/server.py"]
