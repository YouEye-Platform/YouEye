# Build from the repository root with the source inputs in docs/development.md.
FROM node:26.15.1-bookworm-slim AS build
WORKDIR /source
RUN npm install --global pnpm@12.31.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY control-panel/package.json ./control-panel/package.json
COPY ui/package.json ./ui/package.json
# Every shared package: the install links what each one needs.
COPY packages/account/package.json ./packages/account/package.json
COPY packages/branding/package.json ./packages/branding/package.json
COPY packages/motion/package.json ./packages/motion/package.json
RUN pnpm install --frozen-lockfile
COPY . .
ARG YOUEYE_SOURCE_COMMIT
ARG YOUEYE_SOURCE_TREE
RUN : "${YOUEYE_SOURCE_COMMIT:?Pass the source commit as a build argument}" && \
    YOUEYE_LINE="$(cat VERSION)" pnpm --dir control-panel run build
# Flatten the selected application without selecting an unrelated server entrypoint.
RUN set -eu; root=control-panel/.next/standalone; if [ -f "$root/control-panel/server.js" ]; then root="$root/control-panel"; fi; test -f "$root/server.js"; cp -a "$root" /standalone

FROM node:26.15.1-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build --chown=node:node /standalone/ ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
