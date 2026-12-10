#!/usr/bin/env bash
# Run on target as root. Offline: overlay dist/public (and optional entrypoint.sh/.image-meta.json)
# into existing console image while preserving /opt/sdnc/entrypoint.sh startup contract.
set -euo pipefail
PLATFORM_VER="${PLATFORM_VER:-1.0.3}"
REMOTE_ROOT="${REMOTE_ROOT:-/root/sdnc-offline-pkg}"
STAGE="${STAGE:-/home/cloudmap/offline-stage}"

BASE="${BASE_IMAGE:-$(docker images --format '{{.Repository}}:{{.Tag}}' | awk '/^(sdnc-console-sdnc-console|sdnc\/console):/ {print; exit}')}"
if [[ -z "${BASE}" ]]; then
  CID="$(docker ps -aq --filter name=sdnc-console | head -1 || true)"
  if [[ -z "${CID}" ]]; then
    echo "no local console image/container to overlay" >&2
    exit 1
  fi
  BASE="$(docker inspect -f '{{.Image}}' "${CID}")"
fi
echo "USING_BASE=${BASE}"

rm -rf "${STAGE}/overlay"
mkdir -p "${STAGE}/overlay"
tar -xf "${STAGE}/console-overlay.tar" -C "${STAGE}/overlay"
test -f "${STAGE}/overlay/dist/src/index.js"
test -f "${STAGE}/overlay/public/index.html"

if [[ ! -f "${STAGE}/overlay/entrypoint.sh" ]]; then
  if ! docker run --rm --entrypoint sh "${BASE}" -c 'test -x /opt/sdnc/entrypoint.sh'; then
    echo "ERROR: ${BASE} missing executable /opt/sdnc/entrypoint.sh and overlay tarball did not supply entrypoint.sh" >&2
    exit 1
  fi
fi

if [[ ! -f "${STAGE}/overlay/.image-meta.json" ]]; then
  if ! docker run --rm --entrypoint sh "${BASE}" -c 'test -f /opt/sdnc/.image-meta.json'; then
    echo "WARNING: ${BASE} missing /opt/sdnc/.image-meta.json and overlay tarball did not supply .image-meta.json (hotfix version checks will degrade)" >&2
  fi
fi

docker rm -f sdnc-console-overlay-tmp >/dev/null 2>&1 || true
TMP="$(docker create --name sdnc-console-overlay-tmp "${BASE}")"
docker cp "${STAGE}/overlay/dist/." "${TMP}:/opt/sdnc/dist/"
docker cp "${STAGE}/overlay/public/." "${TMP}:/opt/sdnc/public/"
if [[ -f "${STAGE}/overlay/entrypoint.sh" ]]; then
  sed -i 's/\r$//' "${STAGE}/overlay/entrypoint.sh"
  chmod +x "${STAGE}/overlay/entrypoint.sh"
  docker cp "${STAGE}/overlay/entrypoint.sh" "${TMP}:/opt/sdnc/entrypoint.sh"
fi
if [[ -f "${STAGE}/overlay/.image-meta.json" ]]; then
  docker cp "${STAGE}/overlay/.image-meta.json" "${TMP}:/opt/sdnc/.image-meta.json"
fi

docker commit \
  --change 'ENV SDNC_APP_ROOT=/opt/sdnc' \
  --change 'ENV NODE_PATH=/opt/sdnc/node_modules' \
  --change 'WORKDIR /opt/sdnc' \
  --change 'CMD ["/opt/sdnc/entrypoint.sh"]' \
  "${TMP}" "sdnc/console:${PLATFORM_VER}"
docker rm -f "${TMP}" >/dev/null

# Sanity: inspect committed Cmd and Env
docker image inspect "sdnc/console:${PLATFORM_VER}" --format 'Cmd={{json .Config.Cmd}} Env={{json .Config.Env}}'

OUT="${STAGE}/sdnc-console-${PLATFORM_VER}.tar"
rm -f "${OUT}"
docker save -o "${OUT}" "sdnc/console:${PLATFORM_VER}"
mkdir -p "${REMOTE_ROOT}/01-sdnc-csmctl-mongo-${PLATFORM_VER}-ubuntu2004/images"
cp -f "${OUT}" "${REMOTE_ROOT}/01-sdnc-csmctl-mongo-${PLATFORM_VER}-ubuntu2004/images/"
ls -lah "${REMOTE_ROOT}/01-sdnc-csmctl-mongo-${PLATFORM_VER}-ubuntu2004/images/"
echo "console image ready"
