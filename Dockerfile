# Build stage
FROM oven/bun:1.2 AS builder

WORKDIR /app

# Copy package files first for layer caching
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Copy source
COPY src/ src/
COPY tsconfig.json ./

# Runtime stage
FROM oven/bun:1.2-slim

WORKDIR /app

# Create non-root user
RUN groupadd --system platform && \
    useradd --system --gid platform --create-home platform

# Copy built application
COPY --from=builder /app/node_modules node_modules/
COPY --from=builder /app/package.json ./
COPY --from=builder /app/tsconfig.json ./
COPY --from=builder /app/src/ src/

# Create data directory with correct ownership
RUN mkdir -p /app/data && chown -R platform:platform /app/data

# Switch to non-root user
USER platform

# Environment defaults
ENV PLATFORM_LOG_LEVEL=info
ENV NODE_ENV=production

# Expose the default platform port
EXPOSE 8080

# Health check against the readiness endpoint
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD bun -e "const r = await fetch('http://localhost:8080/__admin/livez'); process.exit(r.ok ? 0 : 1)"

# Run the platform server
CMD ["bun", "run", "src/server.ts"]