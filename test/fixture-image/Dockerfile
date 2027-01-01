FROM ubuntu:latest

RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        python3 iproute2 iptables util-linux gcc libc6-dev && \
    rm -rf /var/lib/apt/lists/*

# Fixture interpreter for setuid scripts.
COPY exec-suid.c /tmp/exec-suid.c

RUN gcc -O2 -Wall -Wextra -Werror -o /usr/bin/exec-suid /tmp/exec-suid.c && \
    chmod 4755 /usr/bin/exec-suid && \
    rm /tmp/exec-suid.c && \
    DEBIAN_FRONTEND=noninteractive apt-get purge -y gcc libc6-dev && \
    apt-get autoremove -y
