# A small stand-in for a real dojo challenge image: everything the fixture
# challenges and the runtime preflight need, and nothing else.
FROM ubuntu:24.04

RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        python3 iproute2 iptables util-linux gcc libc6-dev && \
    rm -rf /var/lib/apt/lists/*

# A minimal stand-in for pwn.college's exec-suid, so a fixture challenge can use
# the real shebang form: the kernel ignores the setuid bit on a script, so a
# challenge server that must read the root-only flag runs through a setuid
# interpreter instead. This only elevates for a script that is already owned by
# root and carries the setuid bit, which is what insert_challenge leaves behind.
COPY exec-suid.c /tmp/exec-suid.c
RUN gcc -O2 -Wall -Wextra -Werror -o /usr/bin/exec-suid /tmp/exec-suid.c && \
    chmod 4755 /usr/bin/exec-suid && \
    rm /tmp/exec-suid.c && \
    DEBIAN_FRONTEND=noninteractive apt-get purge -y gcc libc6-dev && \
    apt-get autoremove -y
