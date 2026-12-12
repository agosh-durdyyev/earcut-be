# syntax=docker/dockerfile:1
FROM node:24-slim
# ffmpeg for audio analysis; Chrome Headless Shell libraries + fonts for Remotion rendering
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates \
      libnss3 libdbus-1-3 libatk1.0-0 libgbm-dev libxrandr2 libxkbcommon-dev libxfixes3 \
      libxcomposite1 libxdamage1 libatk-bridge2.0-0 libpango-1.0-0 libcairo2 libcups2 \
      fonts-noto-color-emoji fonts-noto-core \
 && (apt-get install -y --no-install-recommends libasound2t64 || apt-get install -y --no-install-recommends libasound2) \
 && rm -rf /var/lib/apt/lists/*
# yt-dlp (standalone build, pinned + checksum) for importing songs from YouTube / SoundCloud links
ADD --checksum=sha256:767ba9dce7052aa196f8b12652f433d76de128ba168966fa84b6394d5e6c6795 --chmod=755 \
    https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp_linux /usr/local/bin/yt-dlp
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# download the browser at build time, not on the first render
RUN node --input-type=module -e "import { ensureBrowser } from '@remotion/renderer'; await ensureBrowser();"
ENV NODE_ENV=production
CMD ["node", "--import", "tsx", "src/server.ts"]
