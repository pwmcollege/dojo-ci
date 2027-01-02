FROM ubuntu:latest AS base

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV DEBIAN_FRONTEND=noninteractive
ENV LC_CTYPE=C.UTF-8

FROM base AS builder

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install --no-install-recommends -y \
    gcc \
    libc6-dev

WORKDIR /build

COPY exec-suid.c .

RUN gcc -O2 -Wall -Wextra -Werror -o exec-suid exec-suid.c

FROM base AS runtime

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install --no-install-recommends -y \
    iproute2 \
    iptables \
    libatomic1 \
    python3 \
    util-linux

COPY --from=node:26-trixie-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=builder /build/exec-suid /usr/bin/exec-suid

RUN chmod 4755 /usr/bin/exec-suid
