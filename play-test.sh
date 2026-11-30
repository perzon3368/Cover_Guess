#!/usr/bin/env sh
# Local test in your browser with real covers (no Discord needed).
cd "$(dirname "$0")"
export ALLOW_GUEST=true PORT=${PORT:-3001}
( sleep 2; (xdg-open "http://localhost:$PORT" || open "http://localhost:$PORT") >/dev/null 2>&1 ) &
node server/server.js
