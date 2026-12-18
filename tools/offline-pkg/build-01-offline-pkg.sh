#!/usr/bin/env bash
# 标准化组装 01-sdnc-csmctl-mongo 离线全量安装包（含 compose/、updater/、images/ 与 manifest.json）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

VERSION=""
IMAGES_DIR=""
HOST_PREREQ_DIR=""
OUT_DIR="$REPO_ROOT/release/sdnc-offline-pkg"
BUILD_IMAGES=0
SKIP_IMAGES=0

usage() {
  cat <<'EOF'
用法:
  bash tools/offline-pkg/build-01-offline-pkg.sh [选项]

选项:
  --version <ver>           平台版本号（默认读取 backend/package.json，如 1.1.0）
  --images-dir <dir>        已有镜像 tar 目录（包含 sdnc-console-<ver>.tar / sdnc-csmctl-<ver>.tar / mongo-4.4.tar）
  --build-images            使用仓库根 Dockerfile 与 ibr-controller/Dockerfile 构建并 docker save（需有 docker 与网/缓存）
  --host-prereq-dir <dir>   可选：宿主机离线 Docker deb / compose 二进制目录（将整体拷入 host-prereq/）
  --out-dir <dir>           输出目录（默认 release/sdnc-offline-pkg）
  --skip-images             跳过镜像拷贝/导出（仅用于结构组装冒烟验证）
  -h, --help                显示本帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --images-dir) IMAGES_DIR="$2"; shift 2 ;;
    --build-images) BUILD_IMAGES=1; shift 1 ;;
    --host-prereq-dir) HOST_PREREQ_DIR="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --skip-images) SKIP_IMAGES=1; shift 1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[build-01-pkg] ERROR: 未知参数: $1" >&2; usage; exit 1 ;;
  esac
done

PYTHON_BIN=""
if command -v python3 >/dev/null 2>&1 && python3 -c "import sys" >/dev/null 2>&1; then
  PYTHON_BIN="python3"
elif command -v python >/dev/null 2>&1 && python -c "import sys" >/dev/null 2>&1; then
  PYTHON_BIN="python"
else
  echo "[build-01-pkg] ERROR: 缺少 python3 / python" >&2
  exit 1
fi

to_py_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s' "$1"
  fi
}

if [[ -z "$VERSION" ]]; then
  VERSION="$("$PYTHON_BIN" -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$(to_py_path "$REPO_ROOT/backend/package.json")")"
fi

PKG_NAME="01-sdnc-csmctl-mongo-${VERSION}-ubuntu2004"
STAGE_ROOT="$(mktemp -d)"
cleanup() { rm -rf "$STAGE_ROOT"; }
trap cleanup EXIT

PKG_DIR="$STAGE_ROOT/$PKG_NAME"
mkdir -p "$PKG_DIR/images" "$PKG_DIR/compose" "$PKG_DIR/updater" "$OUT_DIR"

# 1) 安装脚本与 README
cp -f "$SCRIPT_DIR/01/install.sh" "$PKG_DIR/install.sh"
cp -f "$SCRIPT_DIR/01/uninstall.sh" "$PKG_DIR/uninstall.sh"
cp -f "$SCRIPT_DIR/README.md" "$PKG_DIR/README.md"
cp -f "$REPO_ROOT/docs/sdnc-business-config-guide.md" "$PKG_DIR/业务配置指南.md"
sed -i 's/\r$//' "$PKG_DIR/install.sh" "$PKG_DIR/uninstall.sh" "$PKG_DIR/README.md" "$PKG_DIR/业务配置指南.md"
chmod +x "$PKG_DIR/install.sh" "$PKG_DIR/uninstall.sh"

# 2) 编排与环境示例
cp -f "$SCRIPT_DIR/01/compose/docker-compose.yml" "$PKG_DIR/compose/docker-compose.yml"
cp -f "$SCRIPT_DIR/01/compose/env.example" "$PKG_DIR/compose/env.example"
sed -i 's/\r$//' "$PKG_DIR/compose/docker-compose.yml" "$PKG_DIR/compose/env.example"

# 3) 宿主机升级守护服务载荷 updater/
UPDATER_SRC="$REPO_ROOT/tools/sdnc-updater"
for f in sdnc-updater.py sdnc-updater.service install-sdnc-updater.sh; do
  [[ -f "$UPDATER_SRC/$f" ]] || { echo "[build-01-pkg] ERROR: 缺少 $UPDATER_SRC/$f" >&2; exit 1; }
  cp -f "$UPDATER_SRC/$f" "$PKG_DIR/updater/$f"
done
sed -i 's/\r$//' "$PKG_DIR/updater/sdnc-updater.py" "$PKG_DIR/updater/install-sdnc-updater.sh"
chmod +x "$PKG_DIR/updater/sdnc-updater.py" "$PKG_DIR/updater/install-sdnc-updater.sh"

# 4) 可选 host-prereq/
if [[ -n "$HOST_PREREQ_DIR" ]]; then
  [[ -d "$HOST_PREREQ_DIR" ]] || { echo "[build-01-pkg] ERROR: host-prereq 目录不存在: $HOST_PREREQ_DIR" >&2; exit 1; }
  mkdir -p "$PKG_DIR/host-prereq"
  cp -a "$HOST_PREREQ_DIR"/. "$PKG_DIR/host-prereq/"
fi

# 5) 镜像载荷 images/
CONSOLE_TAR="images/sdnc-console-${VERSION}.tar"
CSMCTL_TAR="images/sdnc-csmctl-${VERSION}.tar"
MONGO_TAR="images/mongo-4.4.tar"

if [[ "$SKIP_IMAGES" -eq 0 ]]; then
  if [[ "$BUILD_IMAGES" -eq 1 ]]; then
    command -v docker >/dev/null 2>&1 || { echo "[build-01-pkg] ERROR: --build-images 需要 docker" >&2; exit 1; }
    GIT_SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo 'nogit')"
    BUILD_ID="$(date -u +%Y%m%d)-$GIT_SHA"

    echo "[build-01-pkg] 构建 sdnc/csmctl:${VERSION} ..."
    docker build \
      --build-arg PLATFORM_VERSION="$VERSION" \
      --build-arg IMAGE_BUILD_ID="$BUILD_ID" \
      -t "sdnc/csmctl:${VERSION}" \
      -f "$REPO_ROOT/ibr-controller/Dockerfile" \
      "$REPO_ROOT/ibr-controller"

    echo "[build-01-pkg] 构建 sdnc/console:${VERSION} ..."
    docker build \
      --build-arg PLATFORM_VERSION="$VERSION" \
      --build-arg IMAGE_BUILD_ID="$BUILD_ID" \
      -t "sdnc/console:${VERSION}" \
      -f "$REPO_ROOT/Dockerfile" \
      "$REPO_ROOT"

    docker image inspect "mongo:4.4" >/dev/null 2>&1 || { echo "[build-01-pkg] ERROR: 本地没有 mongo:4.4，离线组装禁止 docker pull" >&2; exit 1; }
    docker save -o "$PKG_DIR/$CONSOLE_TAR" "sdnc/console:${VERSION}"
    docker save -o "$PKG_DIR/$CSMCTL_TAR" "sdnc/csmctl:${VERSION}"
    docker save -o "$PKG_DIR/$MONGO_TAR" "mongo:4.4"
  elif [[ -n "$IMAGES_DIR" ]]; then
    for f in "sdnc-console-${VERSION}.tar" "sdnc-csmctl-${VERSION}.tar" "mongo-4.4.tar"; do
      [[ -f "$IMAGES_DIR/$f" ]] || { echo "[build-01-pkg] ERROR: 缺少镜像文件 $IMAGES_DIR/$f" >&2; exit 1; }
      cp -f "$IMAGES_DIR/$f" "$PKG_DIR/images/$f"
    done
  else
    echo "[build-01-pkg] ERROR: 请指定 --images-dir <dir>、--build-images 或 --skip-images" >&2
    exit 1
  fi
fi

# 6) 生成 manifest.json
GIT_COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo 'nogit')"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
"$PYTHON_BIN" - "$(to_py_path "$PKG_DIR")" "$VERSION" "$BUILT_AT" "$GIT_COMMIT" "$CONSOLE_TAR" "$CSMCTL_TAR" "$MONGO_TAR" <<'PYEOF'
import hashlib
import json
import sys
from pathlib import Path

pkg_dir = Path(sys.argv[1])
version = sys.argv[2]
built_at = sys.argv[3]
git_commit = sys.argv[4]
console_tar, csmctl_tar, mongo_tar = sys.argv[5:8]

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

images = []
for name, rel in (
    (f"sdnc/console:{version}", console_tar),
    (f"sdnc/csmctl:{version}", csmctl_tar),
    ("mongo:4.4", mongo_tar),
):
    p = pkg_dir / rel
    entry = {"name": name, "file": rel}
    if p.exists():
        entry["sizeBytes"] = p.stat().st_size
        entry["sha256"] = sha256_file(p)
    images.append(entry)

updater_files = []
for rel in ("updater/sdnc-updater.py", "updater/sdnc-updater.service", "updater/install-sdnc-updater.sh"):
    p = pkg_dir / rel
    updater_files.append({
        "file": rel,
        "sizeBytes": p.stat().st_size,
        "sha256": sha256_file(p),
    })

manifest = {
    "package": "01-sdnc-csmctl-mongo",
    "platformVersion": version,
    "targetOs": "ubuntu-20.04",
    "arch": "x86_64",
    "builtAt": built_at,
    "gitCommit": git_commit,
    "images": images,
    "updater": updater_files,
    "ports": {"sdnc": 5001, "csmctl": 8016, "mongodb": 27017},
    "defaultLogin": {"user": "admin", "passwordHint": "admin123（首登后须修改）"},
}
(pkg_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PYEOF

OUT_TGZ="$OUT_DIR/${PKG_NAME}.tar.gz"
tar -czf "$OUT_TGZ" -C "$STAGE_ROOT" "$PKG_NAME"

echo ""
echo "01 离线安装包已组装完成："
echo "  文件: $OUT_TGZ"
echo "  包含 updater/: sdnc-updater.py, sdnc-updater.service, install-sdnc-updater.sh"
