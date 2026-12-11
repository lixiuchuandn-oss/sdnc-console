#!/usr/bin/env bash
set -euo pipefail

# 安装或无损迁移宿主机 sdnc-updater.service（幂等脚本）。
# 支持两种场景：
# 1) 已按 /opt/sdnc-stack/compose 标准编排部署（含热补丁 / updater-work / UDS 挂载）：仅安装或刷新守护服务
# 2) 存量旧方式部署（如仓库根目录 docker compose up）：继承现有 COMPOSE_PROJECT_NAME 与数据卷，
#    备份原编排与 .env，切换到标准编排模板并补齐挂载与镜像变量，仅重建 sdnc-csmctl / sdnc-console（不动 mongodb）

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
STD_COMPOSE_FILE="${COMPOSE_DIR}/docker-compose.yml"
STD_ENV_FILE="${COMPOSE_DIR}/.env"
CONSOLE_HEALTH_URL="http://127.0.0.1:5001/health"

die() {
  echo "$*" >&2
  exit 1
}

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

env_value() {
  [[ -f "$1" ]] || return 0
  grep -E "^$2=" "$1" | head -n1 | cut -d= -f2- || true
}

# 优先取运行中的容器，避免多项目并存时误选已停止的残留容器
find_service_cid() {
  local svc="$1" cid
  cid="$(docker ps --filter "label=com.docker.compose.service=${svc}" --format '{{.ID}}' | head -n 1 || true)"
  if [[ -z "${cid}" ]]; then
    cid="$(docker ps -a --filter "label=com.docker.compose.service=${svc}" --format '{{.ID}}' | head -n 1 || true)"
  fi
  printf '%s' "${cid}"
}

container_label() {
  docker inspect -f "{{ index .Config.Labels \"$2\" }}" "$1" 2>/dev/null || true
}

container_has_mount() {
  docker inspect -f '{{range .Mounts}}{{.Destination}}{{"\n"}}{{end}}' "$1" 2>/dev/null | grep -qx "$2"
}

compose_has_updater_layout() {
  local f="$1"
  grep -q '/var/run/sdnc-updater' "${f}" &&
    grep -q '/opt/sdnc/hotfix' "${f}" &&
    grep -q '/opt/csm-controller/hotfix' "${f}" &&
    grep -q '/opt/sdnc-stack/updater-work' "${f}" &&
    grep -q 'SDNC_CONSOLE_IMAGE' "${f}" &&
    grep -q 'SDNC_CSMCTL_IMAGE' "${f}"
}

find_compose_template() {
  local cand
  for cand in \
    "${SDNC_COMPOSE_TEMPLATE:-}" \
    "${SCRIPT_DIR}/../compose/docker-compose.yml" \
    "${SCRIPT_DIR}/../offline-pkg/01/compose/docker-compose.yml"; do
    if [[ -n "${cand}" && -f "${cand}" ]] && compose_has_updater_layout "${cand}"; then
      printf '%s' "${cand}"
      return 0
    fi
  done
  return 1
}

if [[ "$(id -u)" -ne 0 ]]; then
  die "请使用 root 或 sudo 运行此脚本"
fi

if ! command -v python3 >/dev/null 2>&1; then
  die "缺少 python3（要求 Python >= 3.8）"
fi

python3 - <<'PY'
import sys
if sys.version_info < (3, 8):
    raise SystemExit(f"Python 版本过低：{sys.version.split()[0]}，要求 >= 3.8")
PY

if ! command -v docker >/dev/null 2>&1; then
  die "缺少 docker 命令，请先安装 Docker Engine"
fi
docker compose version >/dev/null 2>&1 || die "缺少 docker compose v2 插件"

# 自动探测现网 sdnc-console / sdnc-csmctl 容器对应的 compose 项目与配置文件，继承已有数据卷
CONSOLE_CID="$(find_service_cid sdnc-console)"
CSMCTL_CID="$(find_service_cid sdnc-csmctl)"
DETECTED_PROJECT=""
DETECTED_CONFIG_FILES=""
if [[ -n "${CONSOLE_CID}" ]]; then
  DETECTED_PROJECT="$(container_label "${CONSOLE_CID}" com.docker.compose.project)"
  DETECTED_CONFIG_FILES="$(container_label "${CONSOLE_CID}" com.docker.compose.project.config_files)"
fi

COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-${DETECTED_PROJECT:-sdnc-console}}"
COMPOSE_FILE="${COMPOSE_FILE:-${DETECTED_CONFIG_FILES%%,*}}"
if [[ -z "${COMPOSE_FILE}" || ! -f "${COMPOSE_FILE}" ]]; then
  COMPOSE_FILE="${STD_COMPOSE_FILE}"
fi
ENV_FILE="${ENV_FILE:-$(dirname "${COMPOSE_FILE}")/.env}"

mkdir -p "${UPDATER_HOME}" "${COMPOSE_DIR}" "${HOTFIX_ROOT}/console/archive" "${HOTFIX_ROOT}/csmctl/archive" "${BACKUP_ROOT}/jobs" "${WORK_ROOT}/uploads" "${WORK_ROOT}/bundles" "${RUN_DIR}" "${ENV_DIR}"
chmod 755 "${RUN_DIR}" "${HOTFIX_ROOT}" "${HOTFIX_ROOT}/console" "${HOTFIX_ROOT}/csmctl" "${WORK_ROOT}"

NEED_RECREATE=0
MIGRATE_BACKUP=""
if [[ -n "${CONSOLE_CID}" ]] && { [[ ! -f "${COMPOSE_FILE}" ]] || ! compose_has_updater_layout "${COMPOSE_FILE}"; }; then
  TEMPLATE="$(find_compose_template)" ||
    die "现网编排 ${COMPOSE_FILE} 缺少热补丁/updater-work/UDS 挂载或镜像变量，且未找到标准编排模板；请通过 SDNC_COMPOSE_TEMPLATE 指定 01 包内 compose/docker-compose.yml"
  if [[ "${COMPOSE_FILE}" != "${STD_COMPOSE_FILE}" && -f "${STD_COMPOSE_FILE}" ]]; then
    std_project="$(env_value "${STD_ENV_FILE}" COMPOSE_PROJECT_NAME)"
    if [[ -n "${std_project}" && "${std_project}" != "${COMPOSE_PROJECT_NAME}" ]]; then
      die "${STD_COMPOSE_FILE} 已属于 compose 项目 ${std_project}，与现网项目 ${COMPOSE_PROJECT_NAME} 不一致，拒绝覆盖；同一宿主机仅支持一套 SDNC 栈"
    fi
  fi

  MIGRATE_BACKUP="${BACKUP_ROOT}/migrate-$(date +%Y%m%d%H%M%S)"
  mkdir -p "${MIGRATE_BACKUP}"
  [[ -f "${COMPOSE_FILE}" ]] && cp -a "${COMPOSE_FILE}" "${MIGRATE_BACKUP}/docker-compose.yml.orig"
  [[ -f "${ENV_FILE}" ]] && cp -a "${ENV_FILE}" "${MIGRATE_BACKUP}/env.orig"
  [[ -f "${STD_COMPOSE_FILE}" && "${STD_COMPOSE_FILE}" != "${COMPOSE_FILE}" ]] && cp -a "${STD_COMPOSE_FILE}" "${MIGRATE_BACKUP}/std-docker-compose.yml.prev"
  [[ -f "${STD_ENV_FILE}" && "${STD_ENV_FILE}" != "${ENV_FILE}" ]] && cp -a "${STD_ENV_FILE}" "${MIGRATE_BACKUP}/std-env.prev"

  tr -d '\r' < "${TEMPLATE}" > "${STD_COMPOSE_FILE}.tmp"
  mv -f "${STD_COMPOSE_FILE}.tmp" "${STD_COMPOSE_FILE}"
  if [[ -f "${ENV_FILE}" && "${ENV_FILE}" != "${STD_ENV_FILE}" ]]; then
    cp -a "${ENV_FILE}" "${STD_ENV_FILE}"
  fi
  COMPOSE_FILE="${STD_COMPOSE_FILE}"
  ENV_FILE="${STD_ENV_FILE}"
  NEED_RECREATE=1
  echo "已备份原编排与 .env 至 ${MIGRATE_BACKUP}，切换为标准编排 ${COMPOSE_FILE}"
  echo "如原编排含自定义端口 / 环境变量，请对照备份手工合并到 ${COMPOSE_FILE} 或 ${ENV_FILE}"
elif [[ -n "${CONSOLE_CID}" ]] && ! container_has_mount "${CONSOLE_CID}" /var/run/sdnc-updater; then
  NEED_RECREATE=1
fi

# 若现有环境 .env 已带 SDNC_UPDATER_TOKEN 则复用，否则随机生成
TOKEN="${SDNC_UPDATER_TOKEN:-}"
if [[ -z "${TOKEN}" && -f "${UPDATER_ENV}" ]]; then
  TOKEN="$(env_value "${UPDATER_ENV}" SDNC_UPDATER_TOKEN)"
fi
if [[ -z "${TOKEN}" && -f "${ENV_FILE}" ]]; then
  TOKEN="$(env_value "${ENV_FILE}" SDNC_UPDATER_TOKEN)"
fi
if [[ -z "${TOKEN}" ]]; then
  TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
fi

# 同步写入 compose 旁 .env（保留现有变量，仅补齐/更新 updater 与镜像变量）
touch "${ENV_FILE}"
upsert_env "${ENV_FILE}" "COMPOSE_PROJECT_NAME" "${COMPOSE_PROJECT_NAME}"
upsert_env "${ENV_FILE}" "SDNC_UPDATER_TOKEN" "${TOKEN}"
# 镜像变量缺省会落到模板默认的 1.0.3，须钉住现网实际运行镜像，避免重建时被动降级
if [[ -n "${CONSOLE_CID}" && -z "$(env_value "${ENV_FILE}" SDNC_CONSOLE_IMAGE)" ]]; then
  upsert_env "${ENV_FILE}" "SDNC_CONSOLE_IMAGE" "$(docker inspect -f '{{.Config.Image}}' "${CONSOLE_CID}")"
fi
if [[ -n "${CSMCTL_CID}" && -z "$(env_value "${ENV_FILE}" SDNC_CSMCTL_IMAGE)" ]]; then
  upsert_env "${ENV_FILE}" "SDNC_CSMCTL_IMAGE" "$(docker inspect -f '{{.Config.Image}}' "${CSMCTL_CID}")"
fi
chmod 600 "${ENV_FILE}"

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
CONSOLE_HEALTH_URL=${CONSOLE_HEALTH_URL}
CONSOLE_CHECKPOINT_URL=http://127.0.0.1:5001/api/system/upgrade/internal/checkpoint
EOF
chmod 600 "${UPDATER_ENV}"

cp -f "${SCRIPT_DIR}/sdnc-updater.py" "${UPDATER_HOME}/sdnc-updater.py"
chmod 755 "${UPDATER_HOME}/sdnc-updater.py"
cp -f "${SCRIPT_DIR}/sdnc-updater.service" /etc/systemd/system/sdnc-updater.service

systemctl daemon-reload
systemctl enable sdnc-updater.service >/dev/null 2>&1
# 旧实例残留的 sock 会让下方就绪等待提前通过，探测时恰逢重启而连接被拒
rm -f "${RUN_DIR}/updater.sock"
systemctl restart sdnc-updater.service

for _ in $(seq 1 20); do
  if [[ -S "${RUN_DIR}/updater.sock" ]]; then
    break
  fi
  sleep 0.5
done

if [[ ! -S "${RUN_DIR}/updater.sock" ]]; then
  die "sdnc-updater.sock 未就绪，请检查 journalctl -u sdnc-updater"
fi

python3 - <<PY
import socket, time
for attempt in range(20):
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect("${RUN_DIR}/updater.sock")
        break
    except (ConnectionRefusedError, FileNotFoundError):
        s.close()
        if attempt == 19:
            raise
        time.sleep(0.5)
s.sendall(b"GET /v1/status HTTP/1.1\r\nHost: localhost\r\nX-Updater-Token: ${TOKEN}\r\nConnection: close\r\n\r\n")
resp = s.recv(4096).decode("utf-8", errors="replace")
s.close()
assert "200 OK" in resp, f"unexpected response: {resp}"
print("sdnc-updater UDS /v1/status OK")
PY

if [[ "${NEED_RECREATE}" -eq 1 ]]; then
  echo "重建 sdnc-csmctl / sdnc-console 以挂载热补丁、updater-work 与 UDS 目录（mongodb 不受影响）..."
  docker compose -p "${COMPOSE_PROJECT_NAME}" -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" \
    up -d --no-deps --no-build sdnc-csmctl sdnc-console
  code=""
  for _ in $(seq 1 90); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "${CONSOLE_HEALTH_URL}" || true)"
    [[ "${code}" == "200" ]] && break
    sleep 2
  done
  [[ "${code}" == "200" ]] || die "重建后 sdnc-console 健康检查未通过（HTTP ${code:-无响应}）；可按 ${MIGRATE_BACKUP:-原编排} 回退"
  new_cid="$(find_service_cid sdnc-console)"
  container_has_mount "${new_cid}" /var/run/sdnc-updater ||
    die "重建后 sdnc-console 仍未挂载 /var/run/sdnc-updater，请检查 ${COMPOSE_FILE}"
  echo "sdnc-console 已重建并通过健康检查"
fi

echo "sdnc-updater 安装/迁移完成："
echo "  COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME}"
echo "  COMPOSE_FILE=${COMPOSE_FILE}"
echo "  ENV_FILE=${ENV_FILE}"
[[ -n "${MIGRATE_BACKUP}" ]] && echo "  MIGRATE_BACKUP=${MIGRATE_BACKUP}"
echo "  HOTFIX_ROOT=${HOTFIX_ROOT}"
echo "  SOCK_PATH=${RUN_DIR}/updater.sock"
