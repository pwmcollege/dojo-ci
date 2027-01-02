import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Task } from "../types.ts";

const userUUID = "84f2f317-2690-4abc-a5fa-ef8f4f4c7bc2";
const urlNamespace = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");

function challengeUUID(owner: string) {
  const uuid = createHash("sha1")
    .update(urlNamespace)
    .update("urn:dojo-ci:" + owner)
    .digest();
  uuid[6] = (uuid[6] & 0x0f) | 0x50;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;

  const hex = uuid.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

export function workspaceMarker() {
  const expires = Math.floor(Date.now() / 1000) + 7 * 86400;
  const payload = randomBytes(20);
  payload.writeUInt32BE(expires, 16);

  return `pwn.college{${payload.toString("base64url")}}`;
}

export function workspaceEnvironment(task: Task) {
  const reference = task.workspace?.reference ?? "dojo/" + task.key;
  const owner = task.workspace?.owner ?? reference;

  return [
    "PWN_SUDO=false",
    "PWN_USER_UUID=" + userUUID,
    "PWN_CHALLENGE_UUID=" + challengeUUID(owner),
    "PWN_CHALLENGE_REF=" + reference,
    "PWN_WORKSPACE_UUID=" + randomUUID(),
  ];
}

export function workspaceVariant(available: string[], owner: string) {
  if (!available.length) return [];

  const names = available.map((name) => Buffer.from(name)).sort(Buffer.compare);
  const seed = createHash("sha256")
    .update("pwn-variant-v1\0")
    .update(userUUID)
    .update("\0")
    .update(challengeUUID(owner))
    .digest();

  const index = Number(seed.readBigUInt64LE() % BigInt(names.length));
  return [names[index].toString()];
}
