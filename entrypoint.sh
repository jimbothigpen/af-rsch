#!/bin/sh
# Agent Fabric service entrypoint (af-core v0.4.6 code/template/entrypoint.sh).
#
# Hydrates every `*_FILE` secret into its plain env var (Docker/Swarm secrets
# are files), starts bundled SearXNG when present (Dockerfile.full), then
# hands off to the Next.js standalone server.
#
# POSIX sh only (no bashisms): indirection is done with `printenv`, and
# `<NAME>_FILE` takes precedence over an inline `<NAME>`.
set -eu

for file_var in $(env | awk -F= '/_FILE=/{print $1}'); do
  # Skip certificate/CA path variables: these are file paths read directly by
  # the server/Node, not secrets to hydrate into inline env vars.
  case "$file_var" in
    *_CA_FILE|SSL_CERT_FILE) continue ;;
  esac
  name="${file_var%_FILE}"
  path="$(printenv "$file_var")"
  if [ -z "$path" ]; then
    continue
  fi
  if [ ! -r "$path" ] || ! value="$(cat "$path" 2>/dev/null)"; then
    echo "entrypoint: secret file for $file_var is not readable" >&2
    exit 1
  fi
  # The file always wins over an inline value.
  cr="$(printf '\r')"
  lf='
'
  while :; do
    case "$value" in
      *"$cr") value="${value%"$cr"}" ;;
      *"$lf") value="${value%"$lf"}" ;;
      *) break ;;
    esac
  done
  export "$name=$value"
  unset "$file_var"
done

# SearXNG is only bundled in Dockerfile.full; the same entrypoint is used by
# the lean image (Dockerfile / Dockerfile.slim), where SearXNG is external.
SEARXNG_PYTHON=/usr/local/searxng/searx-pyenv/bin/python

if [ -x "$SEARXNG_PYTHON" ]; then
  echo "Starting SearXNG..."

  SEARXNG_SECRET=${SEARXNG_SECRET:-$($SEARXNG_PYTHON -c 'import secrets; print(secrets.token_hex(32))')}

  if [ "$(id -u)" -eq 0 ] && command -v sudo >/dev/null 2>&1; then
    sudo -H -u searxng env SEARXNG_SECRET="$SEARXNG_SECRET" bash -c \
      "cd /usr/local/searxng/searxng-src && \
       export SEARXNG_SETTINGS_PATH='/etc/searxng/settings.yml' && \
       export FLASK_APP=searx/webapp.py && \
       $SEARXNG_PYTHON -m flask run --host=0.0.0.0 --port=8080" &
  else
    env SEARXNG_SECRET="$SEARXNG_SECRET" bash -c \
      "cd /usr/local/searxng/searxng-src && \
       export SEARXNG_SETTINGS_PATH='/etc/searxng/settings.yml' && \
       export FLASK_APP=searx/webapp.py && \
       $SEARXNG_PYTHON -m flask run --host=0.0.0.0 --port=8080" &
  fi
  SEARXNG_PID=$!

  echo "Waiting for SearXNG to be ready..."
  sleep 5

  COUNTER=0
  MAX_TRIES=30
  until curl -s http://localhost:8080 > /dev/null 2>&1; do
    COUNTER=$((COUNTER + 1))
    if [ "$COUNTER" -ge "$MAX_TRIES" ]; then
      echo "Warning: SearXNG health check timeout, but continuing..."
      break
    fi
    sleep 1
  done

  if curl -s http://localhost:8080 > /dev/null 2>&1; then
    echo "SearXNG started successfully (PID: $SEARXNG_PID)"
  else
    echo "SearXNG may not be fully ready, but continuing (PID: $SEARXNG_PID)"
  fi
fi

# Locate the Next.js standalone server. Both single-package and workspace
# layouts are supported, and `NEXT_SERVER` overrides the search entirely.
if [ -n "${NEXT_SERVER:-}" ]; then
  server="$NEXT_SERVER"
elif [ -f /app/server.js ]; then
  server=/app/server.js
elif [ -f /app/template/server.js ]; then
  server=/app/template/server.js
elif [ -f server.js ]; then
  server=server.js
elif [ -f template/server.js ]; then
  server=template/server.js
elif [ -f "$(dirname "$0")/server.js" ]; then
  server="$(dirname "$0")/server.js"
else
  echo "entrypoint: no server.js found; set NEXT_SERVER to the standalone entrypoint" >&2
  exit 1
fi

exec node "$server"
