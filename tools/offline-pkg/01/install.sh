#!/usr/bin/env bash
# 01-sdnc-csmctl-mongo offline installer — NO network installs (no apt/curl/docker pull).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

log() { echo "[01-install] $*"; }
die() { echo "[01-install] ERROR: $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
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
  docker image inspect sdnc/csmctl:1.0.3 >/dev/null 2>&1 || die "sdnc/csmctl:1.0.3 missing after docker load"
  docker image inspect sdnc/console:1.0.3 >/dev/null 2>&1 || die "sdnc/console:1.0.3 missing after docker load"
  log "image tags verified"
}

up_stack() {
  if [[ ! -f "$ROOT/.env" ]]; then
    cp -f "$ROOT/compose/env.example" "$ROOT/.env"
    log "created .env from compose/env.example — change JWT_SECRET for production"
  fi
  ensure_compose
  export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-sdnc-console}"
  log "compose project=$COMPOSE_PROJECT_NAME up -d (pull never, no build, no registry)"
  # Never fall back to a pull-capable path — offline customer simulation
  "${COMPOSE[@]}" -f "$ROOT/compose/docker-compose.yml" --env-file "$ROOT/.env" \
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
