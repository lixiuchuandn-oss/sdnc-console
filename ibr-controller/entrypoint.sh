#!/bin/sh
set -eu

META_FILE="/opt/csm-controller/.image-meta.json"
PATCH_META="/opt/csm-controller/hotfix/active/patch-meta.json"
PATCH_JAR="/opt/csm-controller/hotfix/active/app.jar"
PATCH_RES="/opt/csm-controller/hotfix/active/resources"
BUILTIN_JAR="/opt/csm-controller/app.jar"
BUILTIN_RES="/opt/csm-controller/resources"
RUNTIME_RES="/tmp/csm-runtime-resources"
RUNTIME_META="/tmp/csmctl-runtime-meta.json"

rm -rf "$RUNTIME_RES"
mkdir -p "$RUNTIME_RES"
cp -a "$BUILTIN_RES"/. "$RUNTIME_RES"/
# RUNTIME_RES 在 classpath 中排在 jar 之前；内置 .class 会遮蔽补丁 app.jar，且补丁删除的类会残留，故仅保留非 class 资源
find "$RUNTIME_RES" -type f -name '*.class' -delete

IMAGE_VERSION="$(sed -n 's/.*"imageVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$META_FILE" 2>/dev/null | head -n 1 || true)"
IMAGE_DEP="$(sed -n 's/.*"depLockSha256"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$META_FILE" 2>/dev/null | head -n 1 || true)"

USE_HOTFIX=0
HOTFIX_VER=""
if [ -f "$META_FILE" ] && [ -f "$PATCH_META" ]; then
  PATCH_BASE="$(sed -n 's/.*"baseVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PATCH_META" 2>/dev/null | head -n 1 || true)"
  PATCH_DEP="$(sed -n 's/.*"depLockSha256"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PATCH_META" 2>/dev/null | head -n 1 || true)"
  HOTFIX_VER="$(sed -n 's/.*"targetVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PATCH_META" 2>/dev/null | head -n 1 || true)"
  if [ -n "$IMAGE_VERSION" ] && [ "$IMAGE_VERSION" = "$PATCH_BASE" ]; then
    if [ -z "$PATCH_DEP" ] || [ -z "$IMAGE_DEP" ] || [ "$PATCH_DEP" = "$IMAGE_DEP" ]; then
      USE_HOTFIX=1
    else
      echo "[entrypoint] csmctl hotfix depLockSha256 mismatch ($PATCH_DEP != $IMAGE_DEP); ignoring" >&2
    fi
  else
    echo "[entrypoint] csmctl hotfix baseVersion mismatch ($PATCH_BASE != $IMAGE_VERSION); ignoring" >&2
  fi
fi

JAR_PATH="$BUILTIN_JAR"
if [ "$USE_HOTFIX" = "1" ]; then
  if [ -f "$PATCH_JAR" ]; then
    JAR_PATH="$PATCH_JAR"
  fi
  if [ -d "$PATCH_RES" ]; then
    cp -a "$PATCH_RES"/. "$RUNTIME_RES"/
  fi
  ln -sfn "$RUNTIME_RES" /usr/local/src/csm-controller/resources
  echo "[entrypoint] starting sdnc-csmctl with active hotfix=$HOTFIX_VER jar=$JAR_PATH"
else
  HOTFIX_VER=""
  ln -sfn "$BUILTIN_RES" /usr/local/src/csm-controller/resources
  echo "[entrypoint] starting sdnc-csmctl from built-in image baseline"
fi

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{"component":"csmctl","imageVersion":"%s","activeHotfixVersion":%s,"jarPath":"%s","resourcesDir":"%s","startedAt":"%s"}\n' \
  "$IMAGE_VERSION" \
  "$( [ -n "$HOTFIX_VER" ] && printf '"%s"' "$HOTFIX_VER" || printf 'null' )" \
  "$JAR_PATH" \
  "$RUNTIME_RES" \
  "$STARTED_AT" > "$RUNTIME_META"

exec java -cp "${RUNTIME_RES}:${JAR_PATH}:/opt/csm-controller/lib/*" cn.com.rivercloud.ControllerApplication
