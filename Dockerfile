# 学生信息管理系统 —— 云端容器镜像
# 构建上下文为项目根目录（包含 server/ 与 web/）
# 云端环境变量：
#   DATABASE_URL   PostgreSQL 连接串（必须，例如 postgres://user:pass@host:5432/db?sslmode=require）
#   AI_API_KEY / AI_BASE_URL / AI_MODEL   模型配置（可选，不配则 AI 助手提示未配置）
#   CORS_ORIGIN    前端单独部署时填前端 https 地址；前后端同源可留空
#   COOKIE_SECURE  设为 1，让登录 Cookie 仅经 HTTPS 传输
#   PORT           云平台注入的监听端口（默认 3000）
FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV COOKIE_SECURE=1

# 先只复制依赖清单，利用 Docker 层缓存
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev

# 再复制后端源码与前端静态文件
COPY server ./server
COPY web ./web
RUN mkdir -p /app/server/data

WORKDIR /app/server
EXPOSE 3000
CMD ["node", "server.js"]
