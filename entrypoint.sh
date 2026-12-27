#!/bin/sh
set -e

# *_FILE precedence helper: for every env var formatted as <NAME>_FILE, export
# <NAME> to that file's contents with trailing newlines stripped. When present,
# <NAME>_FILE takes precedence over a directly set <NAME> (matching getEnvOrFile
# in src/lib/config/env.ts). A file that cannot be read stops the start; the
# message names the variable only.
load_env_files() {
    for _name in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)_FILE=.*/\1/p'); do
        eval "_path=\$${_name}_FILE"
        [ -n "$_path" ] || continue
        # cat decides: it also fails on a directory, which passes [ -r ].
        if ! _value=$(cat "$_path" 2>/dev/null); then
            echo "entrypoint: secret file for ${_name}_FILE is not readable" >&2
            exit 1
        fi
        eval "export ${_name}=\"\$_value\""
    done
    unset _name _path _value
}
load_env_files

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

cd "$(dirname "$0")"
echo "Starting af-rsch..."

exec node server.js