# Multi-stage build for Memento MCP Server
FROM node:24.24.0-alpine AS builder

WORKDIR /app

# Copy root package files
COPY package*.json ./
COPY tsconfig*.json ./

# Copy workspace package.json files (npm workspaces 의존성 설치에 필요)
COPY packages/memento-core/package*.json ./packages/memento-core/
COPY packages/memento-server/package*.json ./packages/memento-server/
COPY packages/memento-agent-integration/package*.json ./packages/memento-agent-integration/
COPY packages/memento-client/package*.json ./packages/memento-client/
COPY apps/experimental-example/package*.json ./apps/experimental-example/

# Install all dependencies (including dev dependencies for build) without running scripts
RUN npm ci --ignore-scripts

# Copy source (모노레포: 루트 src/ 없음 — packages·apps·scripts)
# builder 는 build:packages 가 쓰는 루트 스크립트만 넣는다. 다른 스크립트가 바뀔 때 다시 빌드하지 않는다.
COPY scripts/sync-root-server-dist.js ./scripts/
COPY packages/ ./packages/
COPY apps/ ./apps/
# copy-assets.js 가 저장소 루트의 config/ 를 dist/config/ 로 옮긴다. 안 넣으면 조용히 건너뛴다.
COPY config/ ./config/

# Workspace 패키지 빌드 (@memento/core, memento-server, client, sync:root-server-dist)
RUN npm run build:packages

# deps 와 production 이 같은 배포판, 같은 Node 판을 쓴다. 네이티브 모듈을 deps 에서 받거나 빌드해 production 으로 옮긴다.
FROM node:24.24.0-slim AS runtime-base

WORKDIR /app

# Dependencies stage
FROM runtime-base AS deps

# better-sqlite3 prebuilt 을 못 받을 때 소스 컴파일에 쓰는 도구. 이 단계에만 두고 실행 이미지에는 넣지 않는다.
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

# 코드가 바뀌어도 npm ci 층을 다시 쓰도록 package 파일만 먼저 넣는다.
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/packages/memento-core/package.json ./packages/memento-core/package.json
COPY --from=builder /app/packages/memento-server/package.json ./packages/memento-server/package.json
COPY --from=builder /app/packages/memento-agent-integration/package.json ./packages/memento-agent-integration/package.json

# Install production dependencies and rebuild native modules for Debian/Linux
# better-sqlite3: try prebuilt binaries first (much faster), fallback to source compile
# 로컬 임베딩 모델은 dependencies 의 @jee1/memento-embedding-e5-small-ko-v2(q8 onnx 약 118MB)로 함께 설치되고
# 런타임이 원격을 끈 채 그 폴더에서 읽는다(#1729). 내려받는 warmup 과 transformers.js 캐시는 없다.
# sqlite-vec: prebuilt vec0.so ships in the sqlite-vec-linux-x64 optional package (no build step), copy .so to /usr/lib/
RUN npm ci --omit=dev --ignore-scripts && \
    (npm rebuild better-sqlite3 2>/dev/null || npm rebuild better-sqlite3 --build-from-source) && \
    find /app/node_modules -name "*.so" -type f && \
    # 이 이미지(linux/glibc/x64)에서 절대 로드될 수 없는 플랫폼 바이너리를 제거한다 (#995 240MB, #1016 141MB).
    # npm 이 lockfile 에 libc 필드를 기록하지 않아 musl 변종이 걸러지지 않는다 — npm 쪽 문제라 여기서 지운다.
    # sharp: dist/sharp.cjs 의 switch(runtimePlatform) 가 linux-x64 case 만 타므로 linuxmusl-* 는 도달 불가.
    # onnxruntime-node: dist/binding.js 가 bin/napi-v6/${process.platform}/${process.arch} 를 require 하므로
    # darwin/win32 디렉터리는 도달 불가.
    # onnxruntime-web: node 진입점은 exports.node 가 가리키는 dist/transformers.node.mjs 이고, 이 번들은
    # requireFromHere("onnxruntime-node") 만 부른다. webgpu 런타임은 번들에 인라인돼 있어 'onnxruntime-web'
    # 모듈 지정자는 src/ 와 dist/transformers.web.js 에만 남는데 둘 다 exports 맵에 서브패스가 없어 도달 불가.
    # onnxruntime-common 은 실제로 import 되므로 남긴다.
    rm -rf /app/node_modules/@img/sharp-linuxmusl-x64 \
           /app/node_modules/@img/sharp-libvips-linuxmusl-x64 \
           /app/node_modules/onnxruntime-node/bin/napi-v6/darwin \
           /app/node_modules/onnxruntime-node/bin/napi-v6/win32 \
           /app/node_modules/onnxruntime-web && \
    npm cache clean --force

# Production stage
FROM runtime-base AS production

# Install SQLite (FTS5 is included in SQLite)
# sqlite3 CLI: start-container.sh 의 WAL 체크포인트가 쓴다.
# ca-certificates: 전에 다른 패키지에 딸려 들어오던 것을 그대로 둔다.
# git: 이미지에 든 `memento connect project` 와 agent-integration 의 git-scope 가 부른다.
RUN apt-get update && apt-get install -y sqlite3 ca-certificates git && rm -rf /var/lib/apt/lists/*

# Create group and user
RUN groupadd -g 1001 nodejs
RUN useradd -r -u 1001 -g nodejs memento

# chown -R 을 따로 돌리면 /app 전체가 새 층으로 한 번 더 복사된다. 주인은 COPY --chown 과 파일을 만든 RUN 안에서 맞춘다.
RUN chown memento:nodejs /app

# deps 의 /app 은 package.json 들과 node_modules 뿐이다. 워크스페이스 안에 node_modules 가 생겨도 함께 온다.
COPY --from=deps --chown=memento:nodejs /app ./
COPY --from=deps --chmod=755 /app/node_modules/sqlite-vec-linux-x64/vec0.so /usr/lib/vec0

# 첨부 변환 패키지(#1937). 기본 꺼짐이라 기본 이미지는 그대로다. 켜려면 --build-arg MEMENTO_ATTACHMENT_MODULES=1(디스크 약 129MB, 압축 약 56MB).
# docker/attachment-modules 의 잠금 파일로 npm ci 해 전이 의존까지 판을 고정한다. sharp 는 이미 /app/node_modules 에 있어
# 서버 모듈 경로에서 찾고, --omit=optional 로 pdfjs-dist 의 쪽 렌더용 @napi-rs/canvas 를 뺀다.
ARG MEMENTO_ATTACHMENT_MODULES=0
COPY docker/attachment-modules/package.json docker/attachment-modules/package-lock.json /tmp/attachment-modules/
RUN if [ "$MEMENTO_ATTACHMENT_MODULES" = "1" ]; then \
      mkdir -p /app/attachment-modules && cp /tmp/attachment-modules/package.json /tmp/attachment-modules/package-lock.json /app/attachment-modules/ && \
      npm ci --prefix /app/attachment-modules --omit=optional --ignore-scripts --no-audit --no-fund && \
      npm cache clean --force && \
      chown -R memento:nodejs /app/attachment-modules; \
    fi && rm -rf /tmp/attachment-modules
ENV MEMENTO_ATTACHMENT_MODULES_DIR=/app/attachment-modules

# Create data directory
RUN mkdir -p /app/data /app/.memento && chown memento:nodejs /app/data /app/.memento

# 빌드 산출물: 워크스페이스 패키지 (런타임은 memento-server 진입점 사용)
COPY --chown=memento:nodejs scripts/ ./scripts/
COPY --from=builder --chown=memento:nodejs /app/packages/memento-core/dist ./packages/memento-core/dist
COPY --from=builder --chown=memento:nodejs /app/packages/memento-server/dist ./packages/memento-server/dist
COPY --from=builder --chown=memento:nodejs /app/packages/memento-agent-integration/dist ./packages/memento-agent-integration/dist
# smoke 가 이미지 안 모델 파일을 대조할 해시. 모델 패키지(npm)에는 실리지 않는다 (#1729).
COPY --chown=memento:nodejs models/memento-embedding-e5-small-ko-v2/sha256.json ./scripts/model-sha256.json

# npm ci 는 dist 가 없을 때 돌아 bin 링크와 실행 권한을 건너뛴다. dist 를 넣은 뒤 memento-server 것만 다시 건다.
RUN npm rebuild --ignore-scripts --omit=dev memento-server && \
    chown -h memento:nodejs node_modules/.bin/memento* && \
    rm -rf /root/.npm/_logs

USER memento

# 이미지를 compose 없이 그대로 띄웠을 때의 기본값 (#1012).
# 아래 EXPOSE·HEALTHCHECK 와 CMD(start-container.sh)가 이미 HTTP·9001 을 약속하고 있는데,
# 코드 기본값은 넷 다 다른 값이라 `docker run <image>` 가 성립하지 않았다:
#   PORT                   코드 기본 3000 (environment.ts:17 MCP_SERVER_PORT) ≠ EXPOSE/HEALTHCHECK 9001
#   DB_PATH                코드 기본 ~/.memento/memory.db — memento 사용자는 홈 디렉터리가 없어 기동 실패
#   TRANSPORT_TYPE         코드 기본 stdio — start-container.sh 는 HTTP 서버를 띄운다
#   MEMENTO_HTTP_BIND_HOST 코드 기본 127.0.0.1 — -p 로 내보내도 컨테이너 밖에서 도달 불가
# compose 는 이 값들을 그대로 override 한다. 0.0.0.0 바인딩은 API 토큰이 없으면 기동이 거부되므로
# (shared/http/http-bind-policy.ts) 무인증 노출로 이어지지 않는다.
ENV PORT=9001
ENV DB_PATH=/app/data/memory.db
ENV TRANSPORT_TYPE=sse
ENV MEMENTO_HTTP_BIND_HOST=0.0.0.0

# Expose port
EXPOSE 9001

# Health check
# start-period 는 docker-compose.yml 의 40s 와 맞춘다 — 5s 는 느린 호스트에서 첫 검사가 항상 실패했다.
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
  CMD node -e "const http = require('http'); const req = http.get('http://localhost:9001/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1); }); req.on('error', () => { process.exit(1); });" || exit 1

# Copy startup script
# 아래 COPY 셋(시작 스크립트 둘, static)은 --chown 없이 root 소유로 둔다. 서버 사용자가 바꾸지 못한다.
COPY --chmod=755 scripts/start-container.sh /app/start-container.sh
COPY --chmod=755 scripts/inject-file-secrets.sh /app/inject-file-secrets.sh

# Copy static files (dashboard, graph UI)
COPY static/ /app/static/

# Start application
CMD ["/app/start-container.sh"]
