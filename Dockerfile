# 后端 API 镜像（零第三方依赖，不需要 npm install）
# 前端 dist/ 若存在会一并托管（同源模式）；纯 API 部署（前端在 GitHub Pages）也可直接用。
FROM node:22-alpine
WORKDIR /app
COPY server.mjs ./
COPY shared ./shared
COPY dist ./dist
ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "server.mjs"]
