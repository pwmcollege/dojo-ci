#!/usr/bin/env python3

import secrets

from itsdangerous import URLSafeSerializer

# site/dojo/utils/__init__.py:serialize_user_flag + api/v1/docker.py:insert_flag
account_id = secrets.randbelow(900000) + 1000
challenge_id = secrets.randbelow(9000) + 100
inner = URLSafeSerializer(secrets.token_bytes(32)).dumps([account_id, challenge_id])[
    ::-1
]

print("pwn.college{" + inner + "}")
