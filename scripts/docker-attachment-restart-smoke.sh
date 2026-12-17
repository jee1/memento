#!/bin/sh
# 이미지로 서버를 띄워 그림, PDF, 소리 첨부를 넣고, 컨테이너를 다시 띄운 뒤 다시 넣어 모두 되는지 본다 (#2109).
# 쓰는 법: scripts/docker-attachment-restart-smoke.sh <이미지> [볼륨]
#   이미지는 첨부 변환 패키지를 넣어 빌드한 것이어야 한다(--build-arg MEMENTO_ATTACHMENT_MODULES=1).
#   볼륨을 주면 그 볼륨을 쓰고 남긴다(앞 이미지가 쓰던 볼륨으로 이어 볼 때). 주지 않으면 임시 볼륨을 만들고 지운다.
#   SMOKE_WIDEN=1 이면 서버를 띄우기 전에 임시 폴더를 0755 로 넓혀, 넓어진 폴더가 든 볼륨에서 시작한다.
#   SMOKE_USER 를 주면 그 사용자로 서버를 띄운다(예: 0 이면 root).
# 받아쓰기는 고정 문장을 쓰는 가짜 명령을 쓴다. 서버는 컨테이너 안 루프백에만 묶고 바깥 포트를 열지 않는다.
set -eu

image=${1:?이미지 이름이 필요합니다}
volume=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
client="$here/docker-attachment-smoke-client.mjs"
name="memento-attach-smoke-$$"
token="smoke-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
keep_volume=1
if [ -z "$volume" ]; then
  volume="memento-attach-smoke-$$"
  docker volume create "$volume" > /dev/null
  keep_volume=0
fi

cleanup() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  if [ "$keep_volume" = 0 ]; then docker volume rm "$volume" > /dev/null 2>&1 || true; fi
}
trap cleanup EXIT

run_client() {
  docker exec -i $user_args -e SMOKE_TOKEN="$token" -e XDG_CACHE_HOME=/tmp "$name" node --input-type=module - "$@" < "$client"
}

wait_ready() {
  for _ in $(seq 1 60); do
    if docker exec "$name" node -e "fetch('http://127.0.0.1:9001/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2> /dev/null; then
      return 0
    fi
    sleep 2
  done
  echo "서버가 뜨지 않았습니다" >&2
  docker logs "$name" 2>&1 | tail -40 >&2
  return 1
}

# 받아쓰기 명령은 기동 때 확인하므로 서버를 띄우기 전에 만든다.
user_args=""
if [ -n "${SMOKE_USER:-}" ]; then user_args="--user $SMOKE_USER"; fi
# shellcheck disable=SC2086 # user_args 는 비었거나 --user <값> 두 낱말이다.
docker run --rm -i $user_args -v "$volume:/app/data" --entrypoint node "$image" --input-type=module - setup < "$client"
# shellcheck disable=SC2086
docker run -d $user_args --name "$name" -v "$volume:/app/data" \
  -e MEMENTO_HTTP_BIND_HOST=127.0.0.1 \
  -e MEMENTO_API_TOKENS="[{\"id\":\"smoke\",\"secret\":\"$token\",\"scopes\":[\"tools:invoke\",\"tools:read\",\"tools:write\"]}]" \
  -e MEMENTO_ATTACHMENTS_ENABLED=true \
  -e MEMENTO_ATTACHMENT_INBOX_DIR=/app/data/inbox \
  -e MEMENTO_STT_COMMAND=/app/data/stt-bin/fake-stt.sh \
  "$image" > /dev/null
wait_ready

if [ "${SMOKE_WIDEN:-0}" = 1 ]; then
  docker exec "$name" sh -c 'mkdir -p /app/data/tmp/attachments /app/data/tmp/stt-spool && chmod 755 /app/data/tmp/attachments /app/data/tmp/stt-spool'
  docker restart "$name" > /dev/null
  wait_ready
fi

run_client round first
docker restart "$name" > /dev/null
wait_ready
run_client round after-restart
docker restart "$name" > /dev/null
wait_ready
run_client round after-second-restart
if docker logs "$name" 2>&1 | grep -q '첨부 임시 폴더를 정리하지 못했습니다\|받아쓰기 정리를 하지 못했습니다'; then
  echo "기동 로그에 임시 폴더 경고가 있습니다" >&2
  exit 1
fi
echo "첨부 재시작 확인 통과"
