FROM ubuntu:26.04 AS base

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV DEBIAN_FRONTEND=noninteractive
ENV LC_CTYPE=C.UTF-8

FROM base AS guest

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install --no-install-recommends -y \
    docker.io \
    iproute2 \
    iptables \
    kmod \
    mount \
    procps \
    socat

COPY --chmod=755 init.sh /sbin/dojo-init

FROM base AS runner

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install --no-install-recommends -y \
    e2fsprogs

COPY --from=guest / /guest/
COPY --chmod=755 start.sh /start

ENTRYPOINT ["/start"]

FROM nixos/nix:latest AS build

ARG PLATFORM_REVISION

WORKDIR /build

COPY runtime.nix .

RUN git init platform && \
    git -C platform fetch -q --depth=1 https://github.com/pwncollege/pwncollege.git "$PLATFORM_REVISION" && \
    git -C platform checkout -q --detach "$PLATFORM_REVISION" && \
    nix-build runtime.nix -A binaries --arg platform /build/platform --max-jobs 1 && \
    mkdir /assets && cp -L result/firecracker result/vmlinux /assets/

FROM runner AS bundled

COPY --from=build /assets/ /assets/
