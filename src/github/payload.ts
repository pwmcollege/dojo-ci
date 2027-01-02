import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";

const CHUNK_SIZE = 4096;
const CHECKPOINT = Buffer.from('{"complete":false,"generation":');
const FOOTER = Buffer.from('],"finished":');

export function compress(input: Buffer): Buffer {
  return execFileSync("xz", ["--compress", "--stdout", "--threads=1", "-1"], {
    input,
    maxBuffer: Infinity,
  });
}

function fromBase64(text: string): Buffer {
  if (text.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw new Error("Invalid base64 payload");
  }
  return Buffer.from(text, "base64");
}

export function decompress(text: string): Buffer {
  return execFileSync("xz", ["--decompress", "--stdout"], {
    input: fromBase64(text),
    maxBuffer: Infinity,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function readPayload(path: string): Buffer {
  const raw = readFileSync(path);
  if (!raw.subarray(0, CHECKPOINT.length).equals(CHECKPOINT)) return raw;

  const footer = raw.lastIndexOf("\n", -2) + 1;
  if (
    raw.subarray(-2).toString() === "}\n" &&
    raw.subarray(footer, footer + FOOTER.length).equals(FOOTER)
  ) {
    return raw;
  }

  const lines = raw.toString("utf8").split("\n");
  const header = lines.shift();
  if (!header?.endsWith(',"results":[')) return raw;

  const { image, ...checkpoint } = JSON.parse(header + "]}");
  checkpoint.finished = Math.max(statSync(path).mtimeMs / 1000, checkpoint.started);
  checkpoint.metadata = { image };
  checkpoint.issues = [];

  lines.pop();
  checkpoint.results = lines.map((line) => JSON.parse(line.replace(/^,/, "")));
  return Buffer.from(JSON.stringify(checkpoint));
}

export function measurementLog(raw: Buffer): string {
  const large = raw.length >= 64 * 1024;
  const marker = large ? "dojo-ci:v2" : "dojo-ci:v1";
  const encoded = (large ? compress(raw) : deflateSync(raw)).toString("base64");
  const count = Math.ceil(encoded.length / CHUNK_SIZE);
  const lines = ["::group::Run measurements"];

  for (let index = 0; index < count; index++) {
    const offset = index * CHUNK_SIZE;
    const chunk = encoded.slice(offset, offset + CHUNK_SIZE);
    lines.push(`${marker} ${index + 1}/${count} ${chunk}`);
  }

  lines.push("::endgroup::");
  return lines.join("\n");
}

export function measurements(log: string) {
  const pattern = /(?:^|\s)(dojo-ci:v[12]) (\d+)\/(\d+) (\S+)/g;
  const parts = Array.from(log.matchAll(pattern));
  if (!parts.length) throw new Error("Missing measurements");

  const marker = parts[0][1];
  const encoded = parts
    .map(([, version, number, count, chunk], index) => {
      if (version !== marker || Number(number) !== index + 1 || Number(count) !== parts.length) {
        throw new Error("Incomplete measurements");
      }
      return chunk;
    })
    .join("");

  const raw = marker === "dojo-ci:v2" ? decompress(encoded) : inflateSync(fromBase64(encoded));
  const data: unknown = JSON.parse(raw.toString("utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Invalid measurements");

  return { data: data as Record<string, unknown>, raw };
}
