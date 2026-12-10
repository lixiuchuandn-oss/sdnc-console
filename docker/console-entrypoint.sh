#!/bin/sh
set -eu

export SDNC_APP_ROOT=/opt/sdnc
export NODE_PATH=/opt/sdnc/node_modules

META_FILE="/opt/sdnc/.image-meta.json"
PATCH_META="/opt/sdnc/hotfix/active/patch-meta.json"
PATCH_DIST="/opt/sdnc/hotfix/active/dist/src/index.js"
PATCH_PUBLIC="/opt/sdnc/hotfix/active/public"

USE_HOTFIX=0
if [ -f "$META_FILE" ] && [ -f "$PATCH_META" ] && [ -f "$PATCH_DIST" ]; then
  if node -e '
    const fs = require("fs");
    const img = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const pat = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    if (String(img.imageVersion || "") !== String(pat.baseVersion || "")) {
      console.error("[entrypoint] hotfix baseVersion mismatch:", pat.baseVersion, "!= image", img.imageVersion);
      process.exit(2);
    }
    if (pat.depLockSha256 && img.depLockSha256 && String(pat.depLockSha256) !== String(img.depLockSha256)) {
      console.error("[entrypoint] hotfix depLockSha256 mismatch; ignoring stale hotfix");
      process.exit(3);
    }
  ' "$META_FILE" "$PATCH_META"; then
    USE_HOTFIX=1
  fi
fi

if [ "$USE_HOTFIX" = "1" ]; then
  export TOWER_RUNTIME_HOTFIX_META="$PATCH_META"
  if [ -f "$PATCH_PUBLIC/index.html" ]; then
    export TOWER_RUNTIME_PUBLIC_DIR="$PATCH_PUBLIC"
  fi
  echo "[entrypoint] starting sdnc-console with active hotfix: $PATCH_META"
  exec node "$PATCH_DIST"
fi

echo "[entrypoint] starting sdnc-console from built-in image baseline"
exec node /opt/sdnc/dist/src/index.js
