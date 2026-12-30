# Effective Behavioral Approach (EBA) — HIPAA Production Container (Google Cloud Run)
# Hardened minimal Node.js 24 Alpine container running as non-root user.
FROM node:24-alpine

ENV NODE_ENV=production \
    EBA_PRODUCTION_MODE=1 \
    TRUST_PROXY=1 \
    PORT=8080

WORKDIR /app

# Install optional PostgreSQL driver (`pg`) deterministically when package-lock.json is present
COPY package*.json ./
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev --include=optional --no-audit --no-fund; \
    else \
      npm install --omit=dev --include=optional --no-audit --no-fund; \
    fi \
    && npm cache clean --force

# Copy only runtime application code, migrations, and static assets (never test files, models, or local DBs)
COPY server.js ./
COPY lib ./lib
COPY migrations ./migrations
COPY public ./public
COPY apps/web/server.js ./apps/web/server.js

# Drop root privileges for container defense-in-depth
RUN addgroup -S eba && adduser -S eba -G eba \
    && chown -R eba:eba /app
USER eba

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--no-warnings", "server.js"]
