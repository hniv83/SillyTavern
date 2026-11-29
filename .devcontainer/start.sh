#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
umask 077

port=${SILLYTAVERN_PORT:-8000}
hosts='[]'
if [[ "${CODESPACES:-}" == true ]]; then
    : "${CODESPACE_NAME:?Missing Codespaces name}"
    : "${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:?Missing Codespaces forwarding domain}"
    hosts=$(node -p 'JSON.stringify([process.argv[1]])' "${CODESPACE_NAME}-${port}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}")
fi

export SILLYTAVERN_HOSTWHITELIST_ENABLED=true
export SILLYTAVERN_HOSTWHITELIST_HOSTS="$hosts"
export SILLYTAVERN_WHITELIST='["127.0.0.1","::1"]'
export SILLYTAVERN_ENABLEFORWARDEDWHITELIST=false
export SILLYTAVERN_WHITELISTDOCKERHOSTS=false
export SILLYTAVERN_ALLOWKEYSEXPOSURE=false
export SILLYTAVERN_LOGGING_MINLOGLEVEL=1
export SILLYTAVERN_PRIVATEADDRESSWHITELIST_ENABLED=true
export SILLYTAVERN_DEFAULTUILANGUAGE=ar-sa

exec node server.js --port "$port" --listen=false --enableIPv4=true --enableIPv6=false \
    --whitelist=true --disableCsrf=false --corsProxy=false --browserLaunchEnabled=false
