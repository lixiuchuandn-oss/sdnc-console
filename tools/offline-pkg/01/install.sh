#!/usr/bin/env bash
# 01-sdnc-csmctl-mongo offline installer — NO network installs (no apt/curl/docker pull).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

STACK_ROOT="/opt/sdnc-stack"
COMPOSE_DIR="$STACK_ROOT/compose"
STACK_COMPOSE_FILE="$COMPOSE_DIR/docker-compose.yml"
STACK_ENV_FILE="$COMPOSE_DIR/.env"
UPDATER_INSTALL_DIR="/opt/sdnc-updater"
UPDATER_ENV_FILE="/etc/sdnc-updater/updater.env"
UPDATER_SOCK="/run/sdnc-updater/updater.sock"

log() { echo "[01-install] $*"; }
die() { echo "[01-install] ERROR: $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

detect_pkg_version() {
  if [[ -n "${PLATFORM_VERSION:-}" ]]; then
    printf '%s' "$PLATFORM_VERSION"
    return 0
  fi
  local mf="$ROOT/manifest.json"
  if [[ -f "$mf" ]]; then
    local ver=""
    if command -v python3 >/dev/null 2>&1; then
      ver="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8")).get("platformVersion", ""))' "$mf" 2>/dev/null || true)"
    fi
    if [[ -z "$ver" ]]; then
      ver="$(sed -n 's/.*"platformVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$mf" | head -n1 || true)"
    fi
    if [[ -n "$ver" ]]; then
      printf '%s' "$ver"
      return 0
    fi
  fi
  printf '%s' "1.1.0"
}

ensure_compose() {
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
    return 0
  fi
  local bin="$ROOT/host-prereq/bin/docker-compose-linux-x86_64"
  if [[ -x "$bin" ]]; then
    mkdir -p /usr/local/lib/docker/cli-plugins
    cp -f "$bin" /usr/local/lib/docker/cli-plugins/docker-compose
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  fi
  if docker compose version >/dev/null 2>&1; then
    COMPOSE=(docker compose)
    return 0
  fi
  if command -v docker-compose >/dev/null 2>&1; then
    COMPOSE=(docker-compose)
    return 0
  fi
  die "docker compose not available; place offline binary in host-prereq/bin/ (no online install)"
}

start_docker_daemon() {
  # Offline dpkg may leave a deny-all policy-rc.d; allow systemd starts for this install.
  if [[ -f /usr/sbin/policy-rc.d ]]; then
    log "temporarily allowing service starts (policy-rc.d present)"
    printf '#!/bin/sh\nexit 0\n' >/usr/sbin/policy-rc.d
    chmod +x /usr/sbin/policy-rc.d
  fi
  systemctl daemon-reload || true
  systemctl enable containerd.service docker.socket docker.service >/dev/null 2>&1 || true
  # Socket activation: start socket before dockerd, otherwise:
  # "failed to load listeners: no sockets found via socket activation"
  systemctl reset-failed docker.service docker.socket containerd.service >/dev/null 2>&1 || true
  systemctl start containerd.service || true
  systemctl start docker.socket || true
  systemctl start docker.service
}

ensure_docker() {
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    log "docker already available"
    return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    log "docker binary present; starting daemon"
    start_docker_daemon
    docker info >/dev/null 2>&1 && return 0
  fi
  local debdir="$ROOT/host-prereq/debs"
  if [[ -d "$debdir" ]] && compgen -G "$debdir/*.deb" >/dev/null; then
    log "installing docker from offline debs (local only, no apt network)"
    # Prefer exact companion libs first to avoid iptables/libip4tc2 version skew.
    dpkg -i "$debdir"/libip4tc2_*.deb "$debdir"/libip6tc2_*.deb "$debdir"/libxtables12_*.deb 2>/dev/null || true
    dpkg -i "$debdir"/iptables_*.deb 2>/dev/null || true
    dpkg -i "$debdir"/*.deb || dpkg -i "$debdir"/*.deb
    # Fix broken deps ONLY from already-downloaded local packages (never fetch).
    apt-get -y -f install --no-download || true
    start_docker_daemon
  else
    die "docker missing and host-prereq/debs empty; cannot install online"
  fi
  command -v docker >/dev/null 2>&1 || die "docker still missing after offline deb install"
  docker info >/dev/null 2>&1 || die "docker daemon not running"
}

load_images() {
  [[ -d "$ROOT/images" ]] || die "images/ missing"
  local f
  for f in "$ROOT"/images/*.tar; do
    [[ -f "$f" ]] || continue
    log "docker load -i $(basename "$f")"
    docker load -i "$f"
  done
  # Hard-require expected tags after load (offline package contract)
  docker image inspect mongo:4.4 >/dev/null 2>&1 || die "mongo:4.4 missing after docker load"
  docker image inspect "sdnc/csmctl:${PKG_VERSION}" >/dev/null 2>&1 || die "sdnc/csmctl:${PKG_VERSION} missing after docker load"
  docker image inspect "sdnc/console:${PKG_VERSION}" >/dev/null 2>&1 || die "sdnc/console:${PKG_VERSION} missing after docker load"
  log "image tags verified (platformVersion=${PKG_VERSION})"
}

generate_token() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets; print(secrets.token_hex(32))'
    return 0
  fi
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  echo
}

upsert_env_kv() {
  local file="$1"
  local key="$2"
  local val="$3"
  if grep -qE "^${key}=" "$file" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$file"
  else
    printf '%s=%s\n' "$key" "$val" >> "$file"
  fi
}

prepare_stack_layout() {
  mkdir -p \
    "$COMPOSE_DIR" \
    "$STACK_ROOT/hotfix/console" \
    "$STACK_ROOT/hotfix/csmctl" \
    "$STACK_ROOT/backups" \
    "$STACK_ROOT/updater-work" \
    /var/run/sdnc-updater \
    /run/sdnc-updater

  cp -f "$ROOT/compose/docker-compose.yml" "$STACK_COMPOSE_FILE"

  if [[ ! -f "$STACK_ENV_FILE" ]]; then
    if [[ -f "$ROOT/.env" ]]; then
      cp -f "$ROOT/.env" "$STACK_ENV_FILE"
      log "migrated existing $ROOT/.env to $STACK_ENV_FILE"
    else
      cp -f "$ROOT/compose/env.example" "$STACK_ENV_FILE"
      log "created $STACK_ENV_FILE from compose/env.example — change JWT_SECRET for production"
    fi
  fi

  local cur_project cur_token
  cur_project="$(grep -E '^COMPOSE_PROJECT_NAME=' "$STACK_ENV_FILE" | head -n1 | cut -d= -f2- || true)"
  cur_token="$(grep -E '^SDNC_UPDATER_TOKEN=' "$STACK_ENV_FILE" | head -n1 | cut -d= -f2- || true)"

  COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-${cur_project:-sdnc-console}}"
  # 镜像标签以本包为准，避免旧 .env 里的旧版本盖住本包基线；JWT 与 token 仍沿用已有 .env
  SDNC_CONSOLE_IMAGE="${SDNC_CONSOLE_IMAGE:-sdnc/console:${PKG_VERSION}}"
  SDNC_CSMCTL_IMAGE="${SDNC_CSMCTL_IMAGE:-sdnc/csmctl:${PKG_VERSION}}"
  SDNC_UPDATER_TOKEN="${SDNC_UPDATER_TOKEN:-$cur_token}"
  if [[ -z "$SDNC_UPDATER_TOKEN" ]]; then
    SDNC_UPDATER_TOKEN="$(generate_token)"
  fi

  upsert_env_kv "$STACK_ENV_FILE" "COMPOSE_PROJECT_NAME" "$COMPOSE_PROJECT_NAME"
  upsert_env_kv "$STACK_ENV_FILE" "SDNC_CONSOLE_IMAGE" "$SDNC_CONSOLE_IMAGE"
  upsert_env_kv "$STACK_ENV_FILE" "SDNC_CSMCTL_IMAGE" "$SDNC_CSMCTL_IMAGE"
  upsert_env_kv "$STACK_ENV_FILE" "SDNC_UPDATER_TOKEN" "$SDNC_UPDATER_TOKEN"
  chmod 0600 "$STACK_ENV_FILE"
}

install_sdnc_updater() {
  local updater_src=""
  if [[ -f "$ROOT/updater/sdnc-updater.py" && -f "$ROOT/updater/sdnc-updater.service" ]]; then
    updater_src="$ROOT/updater"
  elif [[ -f "$ROOT/../../sdnc-updater/sdnc-updater.py" && -f "$ROOT/../../sdnc-updater/sdnc-updater.service" ]]; then
    updater_src="$(cd "$ROOT/../../sdnc-updater" && pwd)"
  fi

  if [[ -z "$updater_src" ]]; then
    log "WARNING: updater/ payload not found in package; skipping sdnc-updater systemd setup"
    return 0
  fi

  require_cmd python3
  python3 -c 'import sys; assert sys.version_info >= (3, 8)' 2>/dev/null || die "sdnc-updater requires Python >= 3.8"

  mkdir -p "$UPDATER_INSTALL_DIR" /etc/sdnc-updater
  cp -f "$updater_src/sdnc-updater.py" "$UPDATER_INSTALL_DIR/sdnc-updater.py"
  chmod +x "$UPDATER_INSTALL_DIR/sdnc-updater.py"
  cp -f "$updater_src/sdnc-updater.service" /etc/systemd/system/sdnc-updater.service

  cat > "$UPDATER_ENV_FILE" <<EOF
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME}
COMPOSE_FILE=${STACK_COMPOSE_FILE}
ENV_FILE=${STACK_ENV_FILE}
HOTFIX_ROOT=${STACK_ROOT}/hotfix
BACKUP_ROOT=${STACK_ROOT}/backups
WORK_ROOT=${STACK_ROOT}/updater-work
SOCK_PATH=${UPDATER_SOCK}
SOCK_MODE=0660
SDNC_UPDATER_TOKEN=${SDNC_UPDATER_TOKEN}
EOF
  chmod 0600 "$UPDATER_ENV_FILE"

  systemctl daemon-reload
  systemctl enable sdnc-updater.service >/dev/null 2>&1 || true
  systemctl restart sdnc-updater.service

  local i
  for i in $(seq 1 20); do
    if [[ -S "$UPDATER_SOCK" ]]; then
      if [[ ! -S /var/run/sdnc-updater/updater.sock ]]; then
        ln -sfn "$UPDATER_SOCK" /var/run/sdnc-updater/updater.sock || true
      fi
      log "sdnc-updater ready at $UPDATER_SOCK"
      return 0
    fi
    sleep 0.5
  done
  log "WARNING: $UPDATER_SOCK not detected yet; check: systemctl status sdnc-updater"
}

up_stack() {
  ensure_compose
  prepare_stack_layout
  install_sdnc_updater
  export COMPOSE_PROJECT_NAME
  log "compose project=$COMPOSE_PROJECT_NAME dir=$COMPOSE_DIR up -d (pull never, no build, no registry)"
  # Never fall back to a pull-capable path — offline customer simulation
  "${COMPOSE[@]}" -p "$COMPOSE_PROJECT_NAME" -f "$STACK_COMPOSE_FILE" --env-file "$STACK_ENV_FILE" \
    up -d --pull never --no-build
}

wait_health() {
  local i code
  for i in $(seq 1 60); do
    code="$(curl -s -o /tmp/sdnc-health.json -w '%{http_code}' http://127.0.0.1:5001/health || true)"
    code="${code:-000}"
    if [[ "$code" == "200" ]]; then
      log "health OK"
      cat /tmp/sdnc-health.json || true
      echo
      return 0
    fi
    log "waiting health... ($i) http=$code"
    sleep 3
  done
  die "health check failed; see: docker ps; docker logs"
}

[[ "$(id -u)" -eq 0 ]] || die "run as root (sudo -i)"
PKG_VERSION="$(detect_pkg_version)"
# curl may be absent on minimal images; install.sh health check needs it.
if ! command -v curl >/dev/null 2>&1; then
  debdir="$ROOT/host-prereq/debs"
  if compgen -G "$debdir"/curl_*.deb >/dev/null; then
    dpkg -i "$debdir"/curl_*.deb "$debdir"/libcurl*.deb 2>/dev/null || dpkg -i "$debdir"/*.deb || true
  fi
fi
require_cmd curl
ensure_docker
load_images
up_stack
wait_health
log "DONE  http://<host>:5001  (default admin / admin123)"
