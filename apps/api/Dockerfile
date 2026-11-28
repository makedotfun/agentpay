# syntax=docker/dockerfile:1
# EZO's merchant API (@agentpay/api). The context is the repo root:
#   docker build -f apps/api/Dockerfile --build-arg AGENTPAY_RELEASE=<sha> -t agentpay-api:<sha> .
# BuildKit reads apps/api/Dockerfile.dockerignore for this file: only the workspace sources,
# docs/ and the one-file CLI's build script enter the context.
# Runtime config is env (apps/api/src/config.ts); the keys come from the environment at run time,
# never the image.

FROM node:24-slim AS build
ENV CI=true
RUN npm install --global pnpm@12.18.0
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter "@agentpay/api..." build
# dist/ plus production node_modules, the workspace packages copied in as built. docs/ (index.md
# and llms.txt) rides along; the app answers 404 for a file that is not there.
RUN pnpm --filter @agentpay/api deploy --prod /out \
  && mkdir -p docs \
  && cp -R docs /out/docs
# The one-file CLI and its checksum (agentpay.mjs, agentpay.mjs.sha256), and the installer the
# install line runs (install.mjs, install.mjs.sha256), which /install/ serves when
# AGENTPAY_INSTALL_SERVE is on. It prints the hashes: the CLI's is the one the release publishes.
RUN node scripts/build-cli-single.mjs --out-dir /out/install

FROM node:24-slim
ENV NODE_ENV=production \
  PORT=18780 \
  AGENTPAY_BIND=0.0.0.0 \
  AGENTPAY_DATA_DIR=/data \
  AGENTPAY_DOCS_DIR=/app/docs \
  AGENTPAY_INSTALL_DIR=/app/install
WORKDIR /app
COPY --from=build /out /app
# The ledger and channel state: mount a data directory here.
RUN mkdir -p /data && chown node:node /data
# The release sha health reports as its version; unset, the package version. Declared after the
# layers above so a new sha rebuilds only this one.
ARG AGENTPAY_RELEASE
ENV AGENTPAY_RELEASE=$AGENTPAY_RELEASE
USER node
EXPOSE 18780
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/agentpay/v1/health', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# docker stop sends SIGTERM: main.ts drains in-flight requests, stops the channel manager and
# closes sqlite before it exits.
STOPSIGNAL SIGTERM
CMD ["node", "dist/main.js"]
