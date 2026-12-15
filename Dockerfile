# Multi-stage Evernode (Sashimono) image running:
#   1. Evernode HotPocket Core (hpcore/hpfs/hpws) control plane
#   2. Midnight Archive RPC Node (midnight-node)
#   3. Midnight Standalone SQLite Indexer (indexer-standalone)
#   4. Dynamic Nginx HTTP/WebSocket gateway mapped to Evernode GP TCP ports
#
# Versions are matched against midnight-indexer's NODE_VERSIONS table.
# Override via --build-arg MIDNIGHT_NODE_TAG=... MIDNIGHT_INDEXER_TAG=...

ARG SASHIMONO_IMAGE=docker.io/evernode/sashimono:hp.latest-ubt.20.04-njs.20
ARG MIDNIGHT_NODE_TAG=2.1.101
ARG MIDNIGHT_INDEXER_TAG=4.4.200-rc.1

FROM ${SASHIMONO_IMAGE} AS sashimono
FROM docker.io/midnightntwrk/midnight-node:${MIDNIGHT_NODE_TAG} AS midnight-node
FROM docker.io/midnightntwrk/indexer-standalone:${MIDNIGHT_INDEXER_TAG} AS midnight-indexer

# Install HotPocket contract npm dependency in a build stage so the final image stays slim
FROM docker.io/library/node:20-slim AS contract-deps
WORKDIR /opt/midnight-evernode/contract
COPY contract/package.json ./package.json
COPY contract/index.js ./index.js
RUN npm install --omit=dev --no-audit --no-fund && chmod -R a+rX /opt/midnight-evernode/contract

FROM docker.io/library/debian:trixie-slim AS base-runtime

ARG MIDNIGHT_NODE_TAG
ARG MIDNIGHT_INDEXER_TAG

LABEL org.opencontainers.image.title="midnight-evernode-rpc-indexer" \
      org.opencontainers.image.description="Midnight RPC Archive Node + Standalone Indexer packaged for Evernode Sashimono" \
      org.opencontainers.image.source="https://github.com/XRPLNick/midnight-evernode-rpc-indexer" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="1.0.0" \
      midnight.node.tag="${MIDNIGHT_NODE_TAG}" \
      midnight.indexer.tag="${MIDNIGHT_INDEXER_TAG}"

ENV DEBIAN_FRONTEND=noninteractive \
    MIDNIGHT_NODE_TAG="${MIDNIGHT_NODE_TAG}" \
    MIDNIGHT_INDEXER_TAG="${MIDNIGHT_INDEXER_TAG}" \
    RUST_BACKTRACE=1

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      jq \
      libsqlite3-0 \
      libssl3 \
      nginx \
      nodejs \
      openssl \
      procps \
      sqlite3 \
      zlib1g \
      zstd && \
    rm -rf /var/lib/apt/lists/* && \
    rm -f /etc/nginx/sites-enabled/default

# 1. Evernode HotPocket runtime binaries & Ubuntu 20.04 compat shared libs
# Placed in an isolated /usr/local/lib/hotpocket directory so Debian Trixie's OpenSSL 3 stays intact.
COPY --from=sashimono /usr/local/bin/hotpocket /usr/local/bin/hotpocket
RUN mkdir -p /usr/local/lib/hotpocket
COPY --from=sashimono /usr/local/lib/libblake3.so /usr/local/lib/hotpocket/libblake3.so
COPY --from=sashimono /lib/x86_64-linux-gnu/libssl.so.1.1 /usr/local/lib/hotpocket/libssl.so.1.1
COPY --from=sashimono /lib/x86_64-linux-gnu/libcrypto.so.1.1 /usr/local/lib/hotpocket/libcrypto.so.1.1
COPY --from=sashimono /lib/x86_64-linux-gnu/libfuse3.so.3.9.0 /usr/local/lib/hotpocket/libfuse3.so.3.9.0
RUN ln -sf libfuse3.so.3.9.0 /usr/local/lib/hotpocket/libfuse3.so.3 && \
    echo "/usr/local/lib/hotpocket" > /etc/ld.so.conf.d/hotpocket.conf && ldconfig

# 2. Midnight Standalone Indexer binary & default config
COPY --from=midnight-indexer /usr/local/bin/indexer-standalone /usr/local/bin/indexer-standalone
COPY --from=midnight-indexer /opt/indexer-standalone/config.yaml /opt/indexer-standalone/config.yaml
RUN chmod +x /usr/local/bin/indexer-standalone && \
    mkdir -p /var/run/indexer-standalone /tmp/nginx /opt/midnight-evernode && \
    chmod 0777 /var/run/indexer-standalone /tmp/nginx

# 3. Supervisor, Nginx config generator, entrypoint, and HotPocket control contract
COPY container/entrypoint.sh /opt/midnight-evernode/entrypoint.sh
COPY container/supervisor.mjs /opt/midnight-evernode/supervisor.mjs
COPY container/nginx-conf.mjs /opt/midnight-evernode/nginx-conf.mjs
COPY --from=contract-deps /opt/midnight-evernode/contract /opt/midnight-evernode/contract
RUN chmod +x /opt/midnight-evernode/entrypoint.sh /opt/midnight-evernode/supervisor.mjs

# Default ports (Evernode Sashimono dynamically maps user_port, peer_port, gp_tcp_port_1, gp_tcp_port_2)
EXPOSE 8081 22861 8088 9944 30333

# Sashimono runs: docker create ... --mount type=bind,source=<dir>,target=/contract <image> run /contract
ENTRYPOINT ["/opt/midnight-evernode/entrypoint.sh"]
CMD ["run", "/contract"]

# Slim target for smaller Evernode hosts (2+ GB RAM): runs indexer-standalone + RPC proxy + HotPocket
FROM base-runtime AS indexer-only
ENV ENABLE_NODE=false \
    MIDNIGHT_NETWORK=preview \
    UPSTREAM_NODE_URL=wss://rpc.preview.midnight.network
RUN set -e; \
    for bin in /usr/local/bin/hotpocket/hpcore /usr/local/bin/hotpocket/hpfs /usr/local/bin/hotpocket/hpws /usr/local/bin/indexer-standalone; do \
      echo "Checking ldd $bin"; \
      ldd "$bin" | grep -q "not found" && { ldd "$bin"; exit 1; } || true; \
    done

# Full default target: includes midnight-node archive binary + network presets + indexer-standalone + HotPocket
FROM base-runtime AS runtime
COPY --from=midnight-node /midnight-node /midnight-node
COPY --from=midnight-node /res /res
COPY --from=midnight-node /version /midnight-node-version
RUN chmod +x /midnight-node && \
    set -e; \
    for bin in /usr/local/bin/hotpocket/hpcore /usr/local/bin/hotpocket/hpfs /usr/local/bin/hotpocket/hpws /midnight-node /usr/local/bin/indexer-standalone; do \
      echo "Checking ldd $bin"; \
      ldd "$bin" | grep -q "not found" && { ldd "$bin"; exit 1; } || true; \
    done
