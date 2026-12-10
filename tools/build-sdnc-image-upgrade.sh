#!/usr/bin/env bash
# 标准化生成 SDNC 整镜像大版本离线升级包（sdnc-image-upgrade-<ver>.tar.gz / .zip）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

COMPONENTS="console,csmctl"
VERSION=""
MIN_FROM="1.0.3"
ROLLBACK_SUPPORTED="true"
NOTES="SDNC 整镜像大版本升级"
OUT_DIR="$REPO_ROOT/dist/image-upgrades"
FORMAT="tar.gz"
SKIP_BUILD=0

usage() {
  cat <<'EOF'
用法:
  bash tools/build-sdnc-image-upgrade.sh --version <ver> [选项]

选项:
  --version <ver>                目标版本号（例如 1.1.0；未传时读取 backend/package.json）
  --min-from <ver>               允许升级的最低当前版本（默认 1.0.3）
  --components <list>            包含组件，逗号分隔 console,csmctl（默认 console,csmctl）
  --rollback-supported <bool>    是否支持失败自动/手工回滚：true | false（默认 true）
  --notes <text>                 版本说明（默认：SDNC 整镜像大版本升级）
  --out-dir <dir>                输出目录（默认 dist/image-upgrades）
  --format <tar.gz|zip>          输出封装格式：tar.gz | zip（默认 tar.gz）
  --skip-build                   跳过 docker build，直接对本机已有镜像执行 docker save
  -h, --help                     显示本帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --components) COMPONENTS="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --min-from) MIN_FROM="$2"; shift 2 ;;
    --rollback-supported) ROLLBACK_SUPPORTED="$2"; shift 2 ;;
    --notes) NOTES="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --format) FORMAT="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift 1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[build-image-upgrade] ERROR: 未知参数: $1" >&2; usage; exit 1 ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "[build-image-upgrade] ERROR: 缺少 docker" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "[build-image-upgrade] ERROR: 缺少 python3" >&2; exit 1; }

if [[ -z "$VERSION" ]]; then
  VERSION="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$REPO_ROOT/backend/package.json")"
fi

case "$ROLLBACK_SUPPORTED" in
  true|false) ;;
  *) echo "[build-image-upgrade] ERROR: --rollback-supported 必须为 true 或 false" >&2; exit 1 ;;
esac

case "$FORMAT" in
  tar.gz|zip) ;;
  *) echo "[build-image-upgrade] ERROR: --format 仅支持 tar.gz 或 zip" >&2; exit 1 ;;
esac

GIT_COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo 'nogit')"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
BUILD_ID="$(date -u +%Y%m%d)-$GIT_COMMIT"

IFS=',' read -r -a COMP_ARR <<< "$COMPONENTS"
HAS_CONSOLE=0
HAS_CSMCTL=0
VALID_COMPS=()
for c in "${COMP_ARR[@]}"; do
  c_trimmed="$(echo "$c" | xargs)"
  case "$c_trimmed" in
    console)
      if [[ "$HAS_CONSOLE" -eq 0 ]]; then
        HAS_CONSOLE=1
        VALID_COMPS+=("console")
      fi
      ;;
    csmctl)
      if [[ "$HAS_CSMCTL" -eq 0 ]]; then
        HAS_CSMCTL=1
        VALID_COMPS+=("csmctl")
      fi
      ;;
    "") ;;
    *) echo "[build-image-upgrade] ERROR: 不支持的组件: $c_trimmed" >&2; exit 1 ;;
  esac
done

[[ ${#VALID_COMPS[@]} -gt 0 ]] || { echo "[build-image-upgrade] ERROR: 至少需要一个组件" >&2; exit 1; }

STAGE_DIR="$(mktemp -d)"
cleanup() { rm -rf "$STAGE_DIR"; }
trap cleanup EXIT

mkdir -p "$STAGE_DIR/images" "$OUT_DIR"

CONSOLE_TAG="sdnc/console:${VERSION}"
CSMCTL_TAG="sdnc/csmctl:${VERSION}"

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  if [[ "$HAS_CSMCTL" -eq 1 ]]; then
    echo "[build-image-upgrade] 构建 ${CSMCTL_TAG} ..."
    docker build \
      --build-arg PLATFORM_VERSION="$VERSION" \
      --build-arg IMAGE_BUILD_ID="$BUILD_ID" \
      -t "$CSMCTL_TAG" \
      -f "$REPO_ROOT/ibr-controller/Dockerfile" \
      "$REPO_ROOT/ibr-controller"
  fi
  if [[ "$HAS_CONSOLE" -eq 1 ]]; then
    echo "[build-image-upgrade] 构建 ${CONSOLE_TAG} ..."
    docker build \
      --build-arg PLATFORM_VERSION="$VERSION" \
      --build-arg IMAGE_BUILD_ID="$BUILD_ID" \
      -t "$CONSOLE_TAG" \
      -f "$REPO_ROOT/Dockerfile" \
      "$REPO_ROOT"
  fi
fi

ARTIFACTS_SPEC=()
if [[ "$HAS_CONSOLE" -eq 1 ]]; then
  docker image inspect "$CONSOLE_TAG" >/dev/null 2>&1 || {
    echo "[build-image-upgrade] ERROR: 找不到本机镜像 $CONSOLE_TAG" >&2; exit 1;
  }
  CONSOLE_TAR="images/sdnc-console-${VERSION}.tar"
  echo "[build-image-upgrade] 导出 $CONSOLE_TAR ..."
  docker save -o "$STAGE_DIR/$CONSOLE_TAR" "$CONSOLE_TAG"
  ARTIFACTS_SPEC+=("console|console-image-tar|${CONSOLE_TAR}|${CONSOLE_TAG}")
fi

if [[ "$HAS_CSMCTL" -eq 1 ]]; then
  docker image inspect "$CSMCTL_TAG" >/dev/null 2>&1 || {
    echo "[build-image-upgrade] ERROR: 找不到本机镜像 $CSMCTL_TAG" >&2; exit 1;
  }
  CSMCTL_TAR="images/sdnc-csmctl-${VERSION}.tar"
  echo "[build-image-upgrade] 导出 $CSMCTL_TAR ..."
  docker save -o "$STAGE_DIR/$CSMCTL_TAR" "$CSMCTL_TAG"
  ARTIFACTS_SPEC+=("csmctl|csmctl-image-tar|${CSMCTL_TAR}|${CSMCTL_TAG}")
fi

python3 - "$REPO_ROOT" "$STAGE_DIR" "$VERSION" "$MIN_FROM" "$BUILD_ID" "$BUILT_AT" "$GIT_COMMIT" "$NOTES" "$ROLLBACK_SUPPORTED" "${ARTIFACTS_SPEC[@]}" <<'PYEOF'
import hashlib
import json
import sys
from pathlib import Path

repo_root = Path(sys.argv[1])
stage_dir = Path(sys.argv[2])
version = sys.argv[3]
min_from = sys.argv[4]
build_id = sys.argv[5]
built_at = sys.argv[6]
git_commit = sys.argv[7]
notes = sys.argv[8]
rollback_supported = sys.argv[9] == "true"
specs = sys.argv[10:]

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

dep_hashes = {}
components = []
artifacts = []
for raw in specs:
    comp, kind, rel_path, repo_tag = raw.split("|", 3)
    components.append(comp)
    f = stage_dir / rel_path
    artifacts.append({
        "component": comp,
        "kind": kind,
        "repoTag": repo_tag,
        "path": rel_path,
        "sizeBytes": f.stat().st_size,
        "sha256": sha256_file(f),
    })

if "console" in components:
    h = hashlib.sha256()
    h.update((repo_root / "backend" / "package-lock.json").read_bytes())
    h.update((repo_root / "frontend" / "package-lock.json").read_bytes())
    dep_hashes["console"] = h.hexdigest()

if "csmctl" in components:
    dep_hashes["csmctl"] = sha256_file(repo_root / "ibr-controller" / "pom.xml")

manifest = {
    "schemaVersion": 2,
    "product": "sdnc",
    "bundleType": "image",
    "targetVersion": version,
    "baseVersion": min_from,
    "baseImageBuildId": build_id,
    "minFromVersion": min_from,
    "components": components,
    "rollbackSupported": rollback_supported,
    "builtAt": built_at,
    "gitCommit": git_commit,
    "releaseNotes": notes,
    "dependencyLockHash": dep_hashes,
    "artifacts": artifacts,
    "signature": None,
}
(stage_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PYEOF

OUT_FILE="$OUT_DIR/sdnc-image-upgrade-${VERSION}.${FORMAT}"
if [[ "$FORMAT" == "tar.gz" ]]; then
  tar -czf "$OUT_FILE" -C "$STAGE_DIR" manifest.json images
else
  python3 - "$STAGE_DIR" "$OUT_FILE" <<'PYEOF'
import sys, zipfile
from pathlib import Path
stage = Path(sys.argv[1])
out = Path(sys.argv[2])
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_STORED) as zf:
    for p in sorted(stage.rglob("*")):
        if p.is_file():
            zf.write(p, p.relative_to(stage).as_posix())
PYEOF
fi

echo ""
echo "SDNC 整镜像大版本升级包已生成："
echo "  文件: $OUT_FILE"
echo "  组件: ${VALID_COMPS[*]}"
echo "  目标版本: $VERSION (minFromVersion=$MIN_FROM, rollbackSupported=$ROLLBACK_SUPPORTED, commit=$GIT_COMMIT)"
