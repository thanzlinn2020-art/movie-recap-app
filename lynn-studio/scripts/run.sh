#!/bin/sh
cd "$(dirname "$0")/.." || exit 1
[ -d .venv ] || python3 -m venv .venv
.venv/bin/pip install -q -r backend/requirements.txt
exec .venv/bin/uvicorn app.main:app --app-dir backend --host 0.0.0.0 --port 8000
