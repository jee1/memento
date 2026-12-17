#!/bin/sh

# 데이터 폴더 권한 (#2109). 폴더 안의 파일과 폴더 권한은 서버가 정한다.
# 첨부 변환과 받아쓰기 폴더는 서버 사용자의 0700 이어야 쓰므로 재귀 chmod, chown 을 하지 않는다.
# 서버 사용자가 데이터 폴더 자체에 쓸 수 없을 때만 그 폴더 하나를 고쳐 보고, 그래도 안 되면 알린다.
if [ ! -w /app/data ] || [ ! -x /app/data ]; then
  chmod u+rwx /app/data 2>/dev/null || true
fi
if [ ! -w /app/data ] || [ ! -x /app/data ]; then
  echo "⚠️ /app/data 에 쓸 수 없습니다(서버 사용자 uid $(id -u), 폴더 소유자 uid $(stat -c %u /app/data 2>/dev/null)). 마운트한 호스트 폴더의 소유자를 서버 사용자로 맞추십시오." >&2
fi

# 서버 사용자를 바꾼 설치(예: root 로 띄우다 uid 1001 로)는 앞 사용자의 DB, -wal, -shm, 임시 폴더가 남아
# DB 가 readonly 로 열리거나 첨부가 실패한다 (#2111). 서버 오류보다 먼저 원인과 고치는 명령을 알린다.
# 서버 사용자 파일인데 쓰기 비트만 빠진 DB 파일은 주인 쓰기만 되돌린다.
server_uid=$(id -u)
server_gid=$(id -g)
blocked=""
for f in /app/data/memory.db /app/data/memory.db-wal /app/data/memory.db-shm; do
  if [ -f "$f" ] && [ ! -w "$f" ]; then
    chmod u+w "$f" 2>/dev/null || true
    [ -w "$f" ] || { blocked="$f"; break; }
  fi
done
if [ -z "$blocked" ]; then
  blocked=$(find /app/data -xdev -mindepth 1 ! -user "$server_uid" -print 2>/dev/null | head -n 1)
fi
if [ -n "$blocked" ]; then
  echo "⚠️ 서버 사용자(uid $server_uid)가 쓸 수 없거나 다른 사용자(uid $(stat -c %u "$blocked" 2>/dev/null)) 것인 파일이 데이터 폴더에 있습니다: $blocked" >&2
  echo "   서버를 띄우는 사용자를 바꿨다면 서버를 멈춘 뒤 데이터 폴더 전체의 주인을 한 번 맞추십시오: docker run --rm --user 0 -v <데이터 볼륨 또는 폴더>:/app/data --entrypoint chown <이미지> -R $server_uid:$server_gid /app/data" >&2
fi
mkdir -p /app/.memento
chmod 755 /app/.memento
chown -R memento:nodejs /app/.memento

# WAL sidecar 정리 (비정상 종료 후 재기동 시 일관성 개선)
if [ -f /app/data/memory.db ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 /app/data/memory.db "PRAGMA wal_checkpoint(PASSIVE);" >/dev/null 2>&1 || true
  fi
fi

# Docker secrets 주입 (#1115) — <VAR>_FILE 이 설정된 경우에만 동작한다.
. /app/inject-file-secrets.sh

# HTTP 서버 시작
echo "🚀 Memento HTTP 서버 시작 중..."
exec node packages/memento-server/dist/server/index.js
