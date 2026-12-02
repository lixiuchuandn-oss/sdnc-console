#!/usr/bin/env bash
# Stop stack; keep volumes by default.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
[[ "$(id -u)" -eq 0 ]] || { echo "run as root" >&2; exit 1; }
if docker compose version >/dev/null 2>&1; then
  C=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  C=(docker-compose)
else
  echo "compose missing" >&2; exit 1
fi
"${C[@]}" -f "$ROOT/compose/docker-compose.yml" --env-file "$ROOT/.env" down
echo "stopped (volumes retained)"
