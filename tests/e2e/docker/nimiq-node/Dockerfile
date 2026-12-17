# Single-validator Nimiq devnet node for the E2E harness.
# Build: docker build --build-arg CORE_RS_REF=$(cat PIN) -t interop-e2e/nimiq-node:dev .
FROM ubuntu:24.04 AS build

RUN apt-get update && \
    apt-get --no-install-recommends -y install ca-certificates clang cmake curl git libssl-dev pkg-config && \
    rm -rf /var/lib/apt/lists/*

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
ENV PATH="/root/.cargo/bin:${PATH}"

ARG CORE_RS_REF
WORKDIR /root
# Fetch the pinned commit by hash: it need not be on a branch.
RUN git init core-rs-albatross && \
    cd core-rs-albatross && \
    git fetch --depth 1 https://github.com/nimiq/core-rs-albatross.git "${CORE_RS_REF}" && \
    git checkout FETCH_HEAD
# Devnet patch: bake the genesis block at protocol version 3 instead of 1.
# Upstream, versions only bump at election blocks when current+1 == max_supported;
# unit-albatross has max_supported 5 and genesis 1, so a fresh chain can never
# reach v3 and bridge/oracle transactions stay disabled. Starting at exactly 3
# activates them from block one and models the chain as it runs after the v3
# fork (not whatever v4/v5 may later add).
RUN cd core-rs-albatross && \
    sed -i 's/version: 1,/version: 3,/' genesis-builder/src/lib.rs && \
    grep -q "version: 3," genesis-builder/src/lib.rs
RUN cd core-rs-albatross && cargo build --release --bin nimiq-client

FROM ubuntu:24.04

RUN apt-get update && \
    apt-get --no-install-recommends -y install libssl3 tini curl && \
    rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 nimiq && \
    useradd --system --home /home/nimiq --uid 1001 --gid 1001 nimiq

COPY --from=build /root/core-rs-albatross/target/release/nimiq-client /usr/local/bin/

USER nimiq
WORKDIR /home/nimiq

# The harness bind-mounts the devnet config at /etc/nimiq/client.toml.
EXPOSE 8648

CMD [ "/usr/bin/tini", "--", "nimiq-client", "-c", "/etc/nimiq/client.toml" ]
