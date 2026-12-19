FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci

COPY src ./src
COPY schemas ./schemas
COPY components ./components
COPY templates ./templates
COPY README.md GLOSSARY.md LICENSE ./
RUN npm run build

FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates tini \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --home-dir /home/turbo --shell /bin/bash turbo

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/schemas ./schemas
COPY --from=build /app/components ./components
COPY --from=build /app/templates ./templates
COPY README.md GLOSSARY.md LICENSE ./

RUN mkdir -p /factory /factory/.factory-state \
  && chown -R turbo:turbo /app /factory

USER turbo
WORKDIR /factory

ENV NODE_ENV=production
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/dist/cli/bin.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "8080"]
