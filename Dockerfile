FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv python3-pip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY bge-reranker/requirements.txt /app/bge-reranker/requirements.txt
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/cache/huggingface

# CPU torch first, so the unpinned torch line in requirements.txt is not replaced by the CUDA wheel.
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir torch --index-url https://download.pytorch.org/whl/cpu \
    && pip install --no-cache-dir -r /app/bge-reranker/requirements.txt

COPY bge-reranker/app.py /app/bge-reranker/app.py

COPY server/package.json server/package-lock.json /app/server/
RUN npm ci --omit=dev --legacy-peer-deps --prefix /app/server

COPY server /app/server

COPY client/package.json client/package-lock.json /app/client/
RUN npm ci --prefix /app/client

COPY client /app/client

# Public Next.js values are compiled into the browser bundle. Rebuild after changing them.
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_Y2xlcmsuZXhhbXBsZS5jb20k
ARG NEXT_PUBLIC_API_URL=http://localhost:8000
ARG CLERK_PUBLISHABLE_KEY=pk_test_Y2xlcmsuZXhhbXBsZS5jb20k
ARG CLERK_SECRET_KEY=sk_test_dockerbuildplaceholder
ARG CLIENT_ORIGIN=http://localhost:3000
ARG GOOGLE_API_KEY=
ARG MONGODB_URI=
ENV NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY \
    NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    CLERK_PUBLISHABLE_KEY=$CLERK_PUBLISHABLE_KEY \
    CLERK_SECRET_KEY=$CLERK_SECRET_KEY \
    CLIENT_ORIGIN=$CLIENT_ORIGIN \
    GOOGLE_API_KEY=$GOOGLE_API_KEY \
    MONGODB_URI=$MONGODB_URI \
    QDRANT_URL=http://qdrant:6333 \
    REDIS_HOST=valkey \
    REDIS_PORT=6379 \
    RERANK_URL=http://127.0.0.1:8001/rerank

RUN npm run build --prefix /app/client

COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 3000 8000 8001

ENTRYPOINT ["/entrypoint.sh"]
