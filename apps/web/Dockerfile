FROM node:24-alpine
ENV NODE_ENV=production EBA_PRODUCTION_MODE=1 PORT=8080
WORKDIR /app
COPY apps/web/server.js ./apps/web/server.js
COPY lib/http-headers.js ./lib/http-headers.js
COPY public ./public
USER node
EXPOSE 8080
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/web-healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "apps/web/server.js"]
