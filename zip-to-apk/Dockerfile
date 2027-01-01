# Server hanya butuh Node.js. Kompilasi APK dilakukan di GitHub Actions,
# jadi tidak perlu Java JDK maupun Android SDK di server.
FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    WORK_DIR=/data/work

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./
COPY public ./public
COPY ci ./ci

RUN mkdir -p /data/work && chown -R node:node /data /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Jalankan dengan: docker run --env-file .env -p 3000:3000 zip-to-apk
CMD ["node", "server.js"]
