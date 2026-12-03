# 禾杨云盘工坊 · 形态 3/4：云服务器与 NAS 通用生产镜像
# Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
# 零第三方 npm 依赖，基于原生 Node.js 22 LTS (含内置 node:sqlite)

FROM node:22-alpine

LABEL org.opencontainers.image.title="Heyang CloudDrive Studio (heyang-pan-workbench)"
LABEL org.opencontainers.image.vendor="绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）"
LABEL org.opencontainers.image.licenses="MIT"

# 可选安装 ffmpeg (视频合并加工) 与 rclone (Google Drive 大空间冷备)
RUN apk add --no-cache ffmpeg rclone ca-certificates tzdata curl

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=43120 \
    PAN_DATA_DIR=/data/vault \
    PAN_HOT_FOLDER=/data/inbox \
    PAN_DEPLOY_MODE=server \
    PAN_DISABLE_ISOLATION=1

WORKDIR /app

COPY package.json index.js cordis.patch.yml LICENSE NOTICE.md ./
COPY server ./server
COPY web ./web
COPY hosts ./hosts
COPY bin ./bin
COPY scripts ./scripts

RUN mkdir -p /data/vault /data/inbox /app/logs && chmod +x /app/bin/*.mjs /app/scripts/*.mjs

EXPOSE 43120

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT:-43120}/api/health >/dev/null || exit 1

CMD ["node", "server/index.mjs"]
