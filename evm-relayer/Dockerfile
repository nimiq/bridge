# syntax=docker/dockerfile:1
# Relayer image. Build context is evm-relayer/:
#   docker build -t evm-relayer evm-relayer/
# The e2e harness builds --target e2e, which adds the oracle-attest fixture.

ARG RUST_VERSION=1.100
ARG DEBIAN_RELEASE=trixie

FROM rust:${RUST_VERSION}-slim-${DEBIAN_RELEASE} AS chef

# clang for mdbx-sys's bindgen, libssl-dev for native-tls.
RUN apt-get update && \
    apt-get --no-install-recommends -y install clang libssl-dev pkg-config && \
    rm -rf /var/lib/apt/lists/*
RUN cargo install cargo-chef --locked --version 0.1.78

WORKDIR /build

FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS build
# Dependencies get their own layer, rebuilt only when Cargo.toml or Cargo.lock change.
COPY --from=planner /build/recipe.json recipe.json
RUN cargo chef cook --release --locked --recipe-path recipe.json
COPY . .
RUN cargo build --release --locked

FROM debian:${DEBIAN_RELEASE}-slim AS runtime

RUN apt-get update && \
    apt-get --no-install-recommends -y install ca-certificates libssl3t64 tini && \
    rm -rf /var/lib/apt/lists/*

# Fixed uid, so a mounted config can be made readable to it.
RUN groupadd --system --gid 1001 relayer && \
    useradd --system --uid 1001 --gid relayer --home-dir /data --no-create-home relayer && \
    install -d -o relayer -g relayer /data

COPY --from=build \
    /build/target/release/evm-relayer \
    /build/target/release/oracle-verifier \
    /usr/local/bin/

ENV NO_COLOR=1
USER relayer
# The default database_path, ./bridge-monitor-db, lands in /data.
WORKDIR /data
EXPOSE 8080

ENTRYPOINT [ "/usr/bin/tini", "--", "evm-relayer" ]
CMD [ "--config", "/etc/relayer/config.toml" ]

FROM runtime AS e2e
COPY --from=build /build/target/release/oracle-attest /usr/local/bin/
CMD [ "--config", "/data/current.toml" ]

# Default target.
FROM runtime AS relayer
