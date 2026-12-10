#!/usr/bin/env bash
set -euo pipefail

# 安装或无损迁移宿主机 sdnc-updater.service（幂等脚本）。
# 支持两种场景：
# 1) 全新 01 离线包安装（由 install.sh 调用）
# 2) 存量已运行 SDNC 环境无损补装（继承现有 COMPOSE_PROJECT_NAME，不碰已有数据卷）

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPDATER_HOME="/opt/sdnc-updater"
STACK_ROOT="${SDNC_STACK_ROOT:-/opt/sdnc-stack}"
COMPOSE_DIR="${STACK_ROOT}/compose"
HOTFIX_ROOT="${STACK_ROOT}/hotfix"
BACKUP_ROOT="${STACK_ROOT}/backups"
WORK_ROOT="${STACK_ROOT}/updater-work"
RUN_DIR="/run/sdnc-updater"
ENV_DIR="/etc/sdnc-updater"
UPDATER_ENV="${ENV_DIR}/updater.env"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请使用 root 或 sudo 运行此脚本" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "缺少 python3（要求 Python >= 3.8）" >&2
  exit 1
fi

python3 - <<'PY'
import sys
if sys.version_info < (3, 8):
    raise SystemExit(f"Python 版本过低：{sys.version.split()[0]}，要求 >= 3.8")
PY

if ! command -v docker >/dev/null 2>&1; then
  echo "缺少 docker 命令，请先安装 Docker Engine" >&2
  exit 1
fi

# 自动探测现网正在运行的 sdnc-console 容器对应的 compose 项目与配置文件，继承已有数据卷
DETECTED_PROJECT=""
DETECTED_CONFIG_FILES=""
EXISTING_CID="$(docker ps -a --filter 'name=sdnc-console' --format '{{.ID}}' | head -n 1 || true)"
if [[ -n "${EXISTING_CID}" ]]; then
  DETECTED_PROJECT="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "${EXISTING_CID}" 2>/dev/null || true)"
  DETECTED_CONFIG_FILES="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' "${EXISTING_CID}" 2>/dev/null || true)"
fi

COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-${DETECTED_PROJECT:-sdnc-console}}"
COMPOSE_FILE="${COMPOSE_FILE:-${DETECTED_CONFIG_FILES%%,*}}"
if [[ -z "${COMPOSE_FILE}" || ! -f "${COMPOSE_FILE}" ]]; then
  COMPOSE_FILE="${COMPOSE_DIR}/docker-compose.yml"
fi
ENV_FILE="${ENV_FILE:-$(dirname "${COMPOSE_FILE}")/.env}"

mkdir -p "${UPDATER_HOME}" "${COMPOSE_DIR}" "${HOTFIX_ROOT}/console/archive" "${HOTFIX_ROOT}/csmctl/archive" "${BACKUP_ROOT}/jobs" "${WORK_ROOT}/uploads" "${WORK_ROOT}/bundles" "${RUN_DIR}" "${ENV_DIR}"
chmod 755 "${RUN_DIR}" "${HOTFIX_ROOT}" "${HOTFIX_ROOT}/console" "${HOTFIX_ROOT}/csmctl" "${WORK_ROOT}"

# 若现有环境 .env 已带 SDNC_UPDATER_TOKEN 则复用，否则随机生成
TOKEN="${SDNC_UPDATER_TOKEN:-}"
if [[ -z "${TOKEN}" && -f "${UPDATER_ENV}" ]]; then
  TOKEN="$(grep -E '^SDNC_UPDATER_TOKEN=' "${UPDATER_ENV}" | head -n1 | cut -d= -f2- || true)"
fi
if [[ -z "${TOKEN}" && -f "${ENV_FILE}" ]]; then
  TOKEN="$(grep -E '^SDNC_UPDATER_TOKEN=' "${ENV_FILE}" | head -n1 | cut -d= -f2- || true)"
fi
if [[ -z "${TOKEN}" ]]; then
  TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
fi

# 同步写入 compose 旁 .env（保留现有变量，仅补齐/更新 updater 与镜像变量）
touch "${ENV_FILE}"
upsert_env() {
  local file="$1"
  local key="$2"
  local val="$3"
  if grep -qE "^${key}=" "${file}"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "${file}"
  else
    printf '%s=%s\n' "${key}" "${val}" >> "${file}"
  fi
}

upsert_env "${ENV_FILE}" "COMPOSE_PROJECT_NAME" "${COMPOSE_PROJECT_NAME}"
upsert_env "${ENV_FILE}" "SDNC_UPDATER_TOKEN" "${TOKEN}"

cat >"${UPDATER_ENV}" <<EOF
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME}
COMPOSE_FILE=${COMPOSE_FILE}
ENV_FILE=${ENV_FILE}
HOTFIX_ROOT=${HOTFIX_ROOT}
BACKUP_ROOT=${BACKUP_ROOT}
WORK_ROOT=${WORK_ROOT}
SOCK_PATH=${RUN_DIR}/updater.sock
SOCK_MODE=0660
SDNC_UPDATER_TOKEN=${TOKEN}
CONSOLE_HEALTH_URL=http://127.0.0.1:5001/health
CONSOLE_CHECKPOINT_URL=http://127.0.0.1:5001/api/system/upgrade/internal/checkpoint
EOF
chmod 600 "${UPDATER_ENV}"

cp -f "${SCRIPT_DIR}/sdnc-updater.py" "${UPDATER_HOME}/sdnc-updater.py"
chmod 755 "${UPDATER_HOME}/sdnc-updater.py"
cp -f "${SCRIPT_DIR}/sdnc-updater.service" /etc/systemd/system/sdnc-updater.service

systemctl daemon-reload
systemctl enable --now sdnc-updater.service
systemctl restart sdnc-updater.service

for _ in $(seq 1 20); do
  if [[ -S "${RUN_DIR}/updater.sock" ]]; then
    break
  fi
  sleep 0.5
done

if [[ ! -S "${RUN_DIR}/updater.sock" ]]; then
  echo "sdnc-updater.sock 未就绪，请检查 journalctl -u sdnc-updater" >&2
  exit 1
fi

python3 - <<PY
import socket
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(5)
s.connect("${RUN_DIR}/updater.sock")
s.sendall(b"GET /v1/status HTTP/1.1\r\nHost: localhost\r\nX-Updater-Token: ${TOKEN}\r\nConnection: close\r\n\r\n")
resp = s.recv(4096).decode("utf-8", errors="replace")
s.close()
assert "200 OK" in resp, f"unexpected response: {resp}"
print("sdnc-updater UDS /v1/status OK")
PY

echo "sdnc-updater 安装/迁移完成："
echo "  COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME}"
echo "  COMPOSE_FILE=${COMPOSE_FILE}"
echo "  HOTFIX_ROOT=${HOTFIX_ROOT}"
echo "  SOCK_PATH=${RUN_DIR}/updater.sock"
