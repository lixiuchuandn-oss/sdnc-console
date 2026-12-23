#!/usr/bin/env bash
# 02-paas-console offline installer — NO network (no npm / nodejs.org / apt).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="${INSTALL_DIR:-/opt/paas-vr-v2}"
HTTP_PORT="${HTTP_PORT:-3000}"
NODE_VERSION="${NODE_VERSION:-22.17.0}"

log() { echo "[02-install] $*"; }
die() { echo "[02-install] ERROR: $*" >&2; exit 1; }

[[ "$(id -u)" -eq 0 ]] || die "run as root (sudo -i)"

ensure_node() {
  if command -v node >/dev/null 2>&1; then
    log "node present: $(node -v)"
    return 0
  fi
  local tarball="$ROOT/runtime/node-v${NODE_VERSION}-linux-x64.tar.xz"
  [[ -f "$tarball" ]] || die "missing $tarball (offline runtime required)"
  local dest="/opt/node-v${NODE_VERSION}"
  log "install node from offline tarball -> $dest"
  mkdir -p "$dest"
  tar -xJf "$tarball" -C "$dest" --strip-components=1
  ln -sfn "$dest/bin/node" /usr/local/bin/node
  ln -sfn "$dest/bin/npm" /usr/local/bin/npm
  ln -sfn "$dest/bin/npx" /usr/local/bin/npx
  node -v
}

extract_app() {
  local tgz="$ROOT/app/paas-vr-v2-deploy.tgz"
  [[ -f "$tgz" ]] || die "missing $tgz"
  mkdir -p "$INSTALL_DIR"
  log "extract app -> $INSTALL_DIR"
  rm -rf "$INSTALL_DIR/server/dist" "$INSTALL_DIR/web/dist"
  tar -xzf "$tgz" -C "$INSTALL_DIR"
  [[ -f "$INSTALL_DIR/server/dist/index.js" ]] || die "server/dist/index.js missing after extract"
  [[ -d "$INSTALL_DIR/server/node_modules" ]] || die "server/node_modules missing (offline bundle incomplete)"
}

write_env() {
  local envf="$INSTALL_DIR/server/.env"
  mkdir -p "$INSTALL_DIR/server"
  touch "$envf"
  if grep -q '^LISTEN_HOST=' "$envf" 2>/dev/null; then
    sed -i 's/^LISTEN_HOST=.*/LISTEN_HOST=0.0.0.0/' "$envf"
  else
    echo 'LISTEN_HOST=0.0.0.0' >>"$envf"
  fi
  if ! grep -q '^PORT=' "$envf" 2>/dev/null; then
    echo "PORT=${HTTP_PORT}" >>"$envf"
  fi
  if [[ -f "$ROOT/conf/env.example" ]]; then
    # merge missing keys only
    while IFS= read -r line || [[ -n "$line" ]]; do
      [[ -z "$line" || "$line" =~ ^# ]] && continue
      key="${line%%=*}"
      grep -q "^${key}=" "$envf" 2>/dev/null || echo "$line" >>"$envf"
    done <"$ROOT/conf/env.example"
  fi
}

install_systemd() {
  local node_bin
  node_bin="$(command -v node)"
  cat >/etc/systemd/system/paas-vr-v2.service <<UNIT
[Unit]
Description=PaaS VR console (paas-vr-v2)
After=network.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}/server
Environment=NODE_ENV=production
EnvironmentFile=-${INSTALL_DIR}/server/.env
ExecStart=${node_bin} dist/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable paas-vr-v2.service
  systemctl restart paas-vr-v2.service
  systemctl --no-pager -l status paas-vr-v2.service || true
}

open_port_best_effort() {
  if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld 2>/dev/null; then
    firewall-cmd --permanent --add-port="${HTTP_PORT}/tcp" 2>/dev/null || true
    firewall-cmd --reload 2>/dev/null || true
  fi
  if command -v iptables >/dev/null 2>&1; then
    iptables -C INPUT -p tcp --dport "${HTTP_PORT}" -j ACCEPT 2>/dev/null \
      || iptables -I INPUT 1 -p tcp --dport "${HTTP_PORT}" -j ACCEPT 2>/dev/null || true
  fi
}

verify() {
  local code i
  for i in $(seq 1 20); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HTTP_PORT}/" || echo 000)"
    if [[ "$code" =~ ^[23] ]]; then
      log "HTTP ${code} OK on :${HTTP_PORT}"
      return 0
    fi
    log "waiting http... ($i) code=$code"
    sleep 2
  done
  die "paas console not responding on :${HTTP_PORT}"
}

ensure_node
extract_app
write_env
install_systemd
open_port_best_effort
verify
log "DONE  http://<host>:${HTTP_PORT}/"
