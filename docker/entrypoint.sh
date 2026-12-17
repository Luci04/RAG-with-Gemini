#!/bin/sh
set -eu

echo "Waiting for Qdrant at ${QDRANT_URL}..."
i=0
while [ "$i" -lt 60 ]; do
  if python -c "import os, urllib.request; urllib.request.urlopen(os.environ['QDRANT_URL'].rstrip('/') + '/healthz', timeout=2)" >/dev/null 2>&1; then
    break
  fi
  i=$((i + 1))
  sleep 2
done
if [ "$i" -eq 60 ]; then
  echo "Qdrant did not become ready" >&2
  exit 1
fi

echo "Waiting for Valkey at ${REDIS_HOST}:${REDIS_PORT}..."
python - <<'PY'
import os, socket, time
host = os.environ.get("REDIS_HOST", "valkey")
port = int(os.environ.get("REDIS_PORT", "6379"))
for _ in range(60):
    try:
        with socket.create_connection((host, port), 2):
            break
    except OSError:
        time.sleep(2)
else:
    raise SystemExit(f"{host}:{port} did not become ready")
PY

mkdir -p /app/server/uploads/pdf /app/server/uploads/images

pids=""
shutdown() {
  for pid in $pids; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap shutdown INT TERM

echo "Starting reranker on :8001"
cd /app/bge-reranker
python -m uvicorn app:app --host 0.0.0.0 --port 8001 &
pids="$pids $!"

echo "Starting worker"
cd /app/server
node worker.js &
pids="$pids $!"

echo "Starting API on :8000"
node index.js &
pids="$pids $!"

echo "Starting web app on :3000"
cd /app/client
node node_modules/next/dist/bin/next start --hostname 0.0.0.0 --port 3000 &
pids="$pids $!"

echo "Reranker is downloading the model. Search works after http://127.0.0.1:8001/health responds."
reranker_ready=0
ticks=0
while true; do
  for pid in $pids; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "Process $pid exited" >&2
      shutdown
      exit 1
    fi
  done
  if [ "$reranker_ready" -eq 0 ]; then
    if python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8001/health', timeout=2)" >/dev/null 2>&1; then
      echo "Reranker is ready at http://127.0.0.1:8001/health"
      reranker_ready=1
    elif [ $((ticks % 15)) -eq 0 ]; then
      echo "Still downloading the reranker model..."
    fi
  fi
  ticks=$((ticks + 1))
  sleep 2
done
