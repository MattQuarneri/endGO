# endGO container example — design: docs/deployment-targets.design.md §7.
# Build from the repo root (the entry imports ../../src):
#   docker build -f examples/container/Dockerfile -t endgo-container-example .
#
# Unverified-live: no Docker was available in the environment that
# wrote this file; image build/run/push/deploy is pending truth 35.
# The entry server itself is verified directly under Bun.
#
# Base image pinned to a Bun minor line (shipped default awaiting
# ratification); digest-pin before production. No secret value is
# baked into any layer: environment is injected by the platform at
# run time, names only in descriptors/docs.
FROM oven/bun:1.4-alpine

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app

# Zero-dependency framework: no install step. The image ships the
# TypeScript source and Bun runs it directly; bundling to a single
# file is an operator choice, not required by the contract.
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun examples/container/server.ts ./examples/container/server.ts

USER bun

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health'); process.exit(r.ok ? 0 : 1)"

CMD ["bun", "examples/container/server.ts"]
