# syntax=docker/dockerfile:1
# allstarVCR container image. Multi-arch: builds and runs natively on linux/amd64 (PCs, VMs) and
# linux/arm64 (Raspberry Pi 4/5 with a 64-bit OS). On the node itself just run:
#   docker compose up -d --build
# To publish one image for both: docker buildx build --platform linux/amd64,linux/arm64 -t <you>/allstarvcr --push .

# ---------- stage 1: build the Vue frontend (static files: built once on the build machine's own CPU) ----------
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS web
WORKDIR /build
COPY frontend/package*.json frontend/
RUN cd frontend && npm ci --no-audit --no-fund
COPY frontend/ frontend/
# vite.config.js writes the bundle to ../backend/public
RUN mkdir -p backend && cd frontend && npm run build

# ---------- stage 2: runtime (target CPU; no native modules, so no compiler needed) ----------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    CONFIG_FILE=/app/.env \
    DATA_DIR=/app/data \
    STATIC_DIR=/app/public
WORKDIR /app

# lame: MP3 encoding for the net recorder; sox: converting announcements (text to speech needs
# Piper from the host: asl3-tts is an AllStarLink package, so in Docker announcements are recorded or imported)
RUN apt-get update && apt-get install -y --no-install-recommends lame sox libsox-fmt-mp3 && rm -rf /var/lib/apt/lists/*

COPY backend/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY backend/server.js ./
COPY backend/src ./src
COPY --from=web /build/backend/public ./public

# Settings: docker-compose.yml mounts your .env at /app/.env. Without one, the first-run web wizard
# appears on port 8080 and writes it.
VOLUME ["/app/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "const s=require('/app/src/settings');s.loadEnvFile();fetch('http://127.0.0.1:'+s.read(process.env,'APP_PORT')+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
