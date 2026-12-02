#!/usr/bin/env bash
set -euo pipefail
[[ "$(id -u)" -eq 0 ]] || { echo "run as root" >&2; exit 1; }
systemctl disable --now paas-vr-v2.service 2>/dev/null || true
rm -f /etc/systemd/system/paas-vr-v2.service
systemctl daemon-reload || true
echo "service stopped (install dir retained)"
