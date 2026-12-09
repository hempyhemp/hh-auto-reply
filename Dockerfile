# ── Stage 1: build ─────────────────────────────────────────────────────────────
FROM node:22-slim AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json yarn.lock .yarnrc.yml ./
RUN corepack enable

RUN yarn install --immutable

# Download Chromium into /root/.cache/ms-playwright (with deps for builder OS)
RUN npx playwright install --with-deps chromium

COPY tsconfig.json ./
COPY prisma ./prisma
COPY src ./src

RUN yarn prisma generate

# ── Stage 2: runtime ───────────────────────────────────────────────────────────
FROM node:22-slim AS runner

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
# opencode-ai's optional deps resolve to a musl binary on glibc (npm libc bug);
# install the meta package without optional deps and add the glibc x64 binary.
RUN npm config set fetch-retries 5 \
    && npm config set fetch-retry-mintimeout 20000 \
    && npm config set fetch-retry-maxtimeout 120000 \
    && npm config set fetch-timeout 600000 \
    && npm install -g opencode-ai@1.19.6 --omit=optional --no-audit --no-fund \
    && npm install -g opencode-linux-x64-baseline@1.19.6 --no-audit --no-fund

COPY --from=builder /app/node_modules ./node_modules

# Copy pre-downloaded browser binary, then install only system deps (no re-download)
COPY --from=builder /root/.cache/ms-playwright /root/.cache/ms-playwright
RUN npx playwright install-deps chromium

COPY --from=builder /app/src ./src
COPY --from=builder /app/prisma ./prisma
COPY package.json yarn.lock .yarnrc.yml tsconfig.json ./

RUN mkdir -p /data
ENV DATABASE_URL="file:/data/dev.db"
ENV NODE_ENV=production

VOLUME ["/data"]

CMD ["sh", "-c", "./node_modules/.bin/prisma migrate deploy && ./node_modules/.bin/tsx src/index.ts"]
