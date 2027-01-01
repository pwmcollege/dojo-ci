#!/usr/bin/env python3

import secrets


def generate():
    from itsdangerous import URLSafeSerializer

    account_id = secrets.randbelow(900000) + 1000
    challenge_id = secrets.randbelow(9000) + 100

    serializer = URLSafeSerializer(secrets.token_bytes(32))
    inner = serializer.dumps([account_id, challenge_id])[::-1]

    return "pwn.college{" + inner + "}"


if __name__ == "__main__":
    print(generate())
