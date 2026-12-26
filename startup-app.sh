#!/bin/bash
# Uppcoder custom startup hook: run the Express server from server/
set -e
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR/server"
export PORT="${APP_PORT:-8000}"
export NODE_ENV=production
export COOKIE_SECURE=1
npm ci --omit=dev
exec node server.js
