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
