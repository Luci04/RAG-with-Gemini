#!/bin/zsh
cd "$(dirname "$0")"
export DYLD_LIBRARY_PATH="/opt/homebrew/opt/expat/lib${DYLD_LIBRARY_PATH:+:$DYLD_LIBRARY_PATH}"
exec ./venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8001
