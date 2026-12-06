# One image for every hosted process (T7): the three cast members, the Stage Manager and the Audience. Each container
# picks its command in deploy/gcp/up.sh. No keys in here: .dockerignore keeps the root .env out, and the apps only
# read real environment variables (the VM's --env-file) when there is no .env.
# Build (context = repo root): docker buildx build --platform linux/amd64 -f deploy/Dockerfile -t understudy:t7 --load .
# The build stage runs on the builder's own platform: its output is plain JS (tsc) and the runtime deps (viem, the
# Anthropic SDK) have no native code, so a Mac can build the linux/amd64 image without emulating node (QEMU crashes it).
FROM --platform=$BUILDPLATFORM node:24.22.0-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@11.11.0
COPY . .
RUN pnpm install --frozen-lockfile \
      --filter "@understudy/cast..." --filter "@understudy/stage-manager..." --filter "@understudy/audience..." \
 && pnpm --filter @understudy/ens build \
 && pnpm --filter @understudy/cast --filter @understudy/stage-manager --filter @understudy/audience build

FROM node:24.22.0-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app
# The member's supervisor needs bash; the slim image has it. Run as the image's unprivileged user.
USER node
# Overridden per container in deploy/gcp/up.sh.
CMD ["apps/cast/bin/run.sh"]
