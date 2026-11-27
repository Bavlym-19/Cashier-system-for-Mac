# سيرفر المزامنة + لوحة المدير. يحتاج Node 22+ (node:sqlite)
FROM node:22-slim
WORKDIR /app
COPY src/pin.js src/db.js src/calc.js src/
COPY server server
ENV NODE_ENV=production DATA_DIR=/data PORT=3000 TRUST_PROXY=1 COOKIE_SECURE=1
VOLUME /data
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
