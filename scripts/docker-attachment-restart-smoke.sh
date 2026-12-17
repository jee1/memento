#!/bin/sh
# 이미지로 서버를 띄워 그림, PDF, 소리 첨부를 넣고, 컨테이너를 다시 띄운 뒤 다시 넣어 모두 되는지 본다 (#2109).
# 쓰는 법: scripts/docker-attachment-restart-smoke.sh <이미지> [볼륨]
#   이미지는 첨부 변환 패키지를 넣어 빌드한 것이어야 한다(--build-arg MEMENTO_ATTACHMENT_MODULES=1).
#   볼륨을 주면 그 볼륨을 쓰고 남긴다(앞 이미지가 쓰던 볼륨으로 이어 볼 때). 주지 않으면 임시 볼륨을 만들고 지운다.
#   SMOKE_WIDEN=1 이면 첫 회차 뒤 데이터 폴더 전체를 0755 로 넓혀, 넓어진 폴더와 파일이 든 볼륨에서 이어 본다.
#   SMOKE_USER 를 주면 그 사용자로 서버를 띄운다(예: 0 이면 root).
# 받아쓰기는 고정 문장을 쓰는 가짜 명령을 쓴다. 서버는 컨테이너 안 루프백에만 묶고 바깥 포트를 열지 않는다.
# 일회용 토큰은 명령줄 대신 0600 env 파일로 넘긴다.
set -eu

image=${1:?이미지 이름이 필요합니다}
volume=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
client="$here/docker-attachment-smoke-client.mjs"
name="memento-attach-smoke-$$"
token="smoke-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
env_file=$(mktemp)
chmod 600 "$env_file"
keep_volume=1
if [ -z "$volume" ]; then
  volume="memento-attach-smoke-$$"
  docker volume create "$volume" > /dev/null
  keep_volume=0
fi

cleanup() {
  docker rm -f "$name" > /dev/null 2>&1 || true
  if [ "$keep_volume" = 0 ]; then docker volume rm "$volume" > /dev/null 2>&1 || true; fi
  rm -f "$env_file"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

{
  echo "SMOKE_TOKEN=$token"
  echo "MEMENTO_API_TOKENS=[{\"id\":\"smoke\",\"secret\":\"$token\",\"scopes\":[\"tools:invoke\",\"tools:read\",\"tools:write\"]}]"
} > "$env_file"

user_args=""
if [ -n "${SMOKE_USER:-}" ]; then user_args="--user $SMOKE_USER"; fi

run_client() {
  # shellcheck disable=SC2086 # user_args 는 비었거나 --user <값> 두 낱말이다.
  docker exec -i $user_args --env-file "$env_file" -e XDG_CACHE_HOME=/tmp "$name" node --input-type=module - "$@" < "$client"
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

restart() {
  docker restart "$name" > /dev/null
  wait_ready
}

# 받아쓰기 명령은 기동 때 확인하므로 서버를 띄우기 전에 만든다.
# shellcheck disable=SC2086
docker run --rm -i $user_args -v "$volume:/app/data" --entrypoint node "$image" --input-type=module - setup < "$client"
# shellcheck disable=SC2086
docker run -d $user_args --name "$name" -v "$volume:/app/data" --env-file "$env_file" \
  -e MEMENTO_HTTP_BIND_HOST=127.0.0.1 \
  -e MEMENTO_ATTACHMENTS_ENABLED=true \
  -e MEMENTO_ATTACHMENT_INBOX_DIR=/app/data/inbox \
  -e MEMENTO_STT_COMMAND=/app/data/stt-bin/fake-stt.sh \
  "$image" > /dev/null
wait_ready

run_client round first
if [ "${SMOKE_WIDEN:-0}" = 1 ]; then
  # 예전 시작 스크립트가 기동마다 하던 일을 그대로 한다: 데이터 폴더 전체를 0755 로.
  # shellcheck disable=SC2086
  docker exec $user_args "$name" chmod -R 755 /app/data
fi
restart
run_client round after-restart
restart
run_client round after-second-restart

logs=$(docker logs "$name" 2>&1)
if printf '%s\n' "$logs" | grep -F '[CONFIG WARN]' | grep -q -e 'tmp/attachments' -e 'tmp/stt-spool'; then
  echo "기동 로그에 임시 폴더 경고가 있습니다" >&2
  printf '%s\n' "$logs" | grep -F '[CONFIG WARN]' >&2
  exit 1
fi
# 정상 설치에서 시작 스크립트의 데이터 폴더 경고가 거짓으로 나지 않는다 (#2111).
if printf '%s\n' "$logs" | grep -q -e '데이터 폴더에 있습니다' -e '파일인데 쓸 수 없습니다' -e '/app/data 에 쓸 수 없습니다'; then
  echo "기동 로그에 데이터 폴더 경고가 있습니다" >&2
  printf '%s\n' "$logs" | grep -F '⚠️' >&2
  exit 1
fi
echo "첨부 재시작 확인 통과"
