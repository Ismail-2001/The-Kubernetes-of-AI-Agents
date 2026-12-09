# Stage 1: Build
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY tsconfig.base.json ./
COPY packages/shared/ ./packages/shared/
COPY control-plane/api-server/package.json ./control-plane/api-server/
COPY api/proto/ ./api/proto/

RUN npm ci --ignore-scripts && npm run build -w packages/shared

COPY control-plane/api-server/tsconfig.json ./control-plane/api-server/
COPY control-plane/api-server/src/ ./control-plane/api-server/src/

RUN npm run build -w control-plane/api-server

# Patch Fastify v5 safeWriteHead to silently ignore duplicate writeHead calls
COPY control-plane/api-server/patch-fastify.js ./patch-fastify.js
RUN node patch-fastify.js && rm patch-fastify.js

# Runtime image must not ship devDependencies (jest, typescript, eslint, …):
# they bloat the image and carry fixable CRITICAL/HIGH CVEs that fail the
# Trivy gate. Builds are done; prune everything not in "dependencies".
RUN npm prune --omit=dev --ignore-scripts --workspace control-plane/api-server --include-workspace-root=false

# Stage 2: Production
FROM node:22-alpine AS runner
WORKDIR /app
RUN addgroup --system --gid 1001 egaop && adduser --system --uid 1001 egaop
COPY --from=builder /app/control-plane/api-server/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/control-plane/api-server/node_modules ./node_modules
COPY --from=builder /app/control-plane/api-server/package.json ./
RUN rm -rf node_modules/@e-gaop/shared
COPY --from=builder /app/packages/shared ./node_modules/@e-gaop/shared
RUN if [ -d node_modules/@e-gaop/shared/node_modules ]; then \
      cp -a node_modules/@e-gaop/shared/node_modules/. node_modules/; \
      rm -rf node_modules/@e-gaop/shared/node_modules; \
    fi
COPY --from=builder /app/api/proto /api/proto
# npm/npx are build-time tools; this image only runs prebuilt JS. Dropping npm's
# bundled transitive deps removes fixable CVEs that fail the Trivy image gate.
RUN rm -rf /usr/local/lib/node_modules/npm && rm -f /usr/local/bin/npm /usr/local/bin/npx
# Numeric UID for the non-root runtime user (egaop, gid 1001) so the id
# resolves on any host/tooling that inspects the image.
USER 1001
EXPOSE 50051 3001 15051
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "require('http').get('http://localhost:15051/healthz', r => { process.exit(r.statusCode === 200 ? 0 : 1) }).on('error', () => process.exit(1))"]
CMD ["node", "dist/index.js"]
