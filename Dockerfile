# The daemon with its Web UI, and round.ts for a schedule:
#
#   docker run ... tsuzuri                                   fetches and answers requests
#   docker run ... -e LOOPS_ENABLED=false tsuzuri            only answers requests, and
#   docker run ... tsuzuri bun run apps/daemon/src/round.ts  does one round, beside it
#
# Holds nothing: the record is in TSUZURI_STORAGE, what is derived from it in
# DATABASE_URL. It does not start without both.
FROM oven/bun:1 AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile && bun run build \
    # What runs needs no build tools.
    && rm -rf node_modules apps/*/node_modules packages/*/node_modules \
    && bun install --frozen-lockfile --production

FROM oven/bun:1-slim
WORKDIR /app
COPY --from=build /app ./
USER bun
# There is no password. Inside a container it has to listen to the outside, so
# whatever publishes the port decides who gets in.
ENV HOST=0.0.0.0
# No disk to leave marks on, and nothing under /app that this user may write.
ENV SPOOL_ENABLED=false
EXPOSE 8787
CMD ["bun", "run", "apps/daemon/src/index.ts"]
