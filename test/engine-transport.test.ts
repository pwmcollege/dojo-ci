import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { connectDocker, splitFrames } from "../src/engine/api.ts";

function frame(channel: number, text: string) {
  const header = Buffer.alloc(8);
  header[0] = channel;
  header.writeUInt32BE(Buffer.byteLength(text), 4);
  return Buffer.concat([header, Buffer.from(text)]);
}

test("Docker multiplexing rejects malformed and truncated records", () => {
  const valid = frame(1, "hello");
  assert.throws(() => splitFrames(valid.subarray(0, 7)), /header/);
  assert.throws(() => splitFrames(valid.subarray(0, 10)), /frame/);
  assert.throws(() => splitFrames(frame(3, "invalid")), /stream/);
});

test("Docker execution sends input on the upgraded socket and waits for the exit status", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-"));
  const socket = join(root, "d");
  let received = "";
  let inspected = 0;
  const server = createServer((req, res) => {
    req.resume();
    switch (req.url) {
      case "/version":
        res.end(JSON.stringify({ ApiVersion: "1.52" }));
        break;
      case "/v1.52/containers/container/exec":
        res.end(JSON.stringify({ Id: "example" }));
        break;
      case "/v1.52/exec/example/json":
        inspected++;
        res.end(JSON.stringify({ Running: inspected === 1, ExitCode: 17 }));
        break;
      default:
        res.writeHead(404).end("missing container");
    }
  });

  server.on("upgrade", (req, stream) => {
    assert.equal(req.url, "/v1.52/exec/example/start");
    stream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    stream.write(frame(1, "first "));
    stream.on("data", (chunk) => {
      received += chunk.toString();
      if (received.endsWith("\n")) {
        stream.end(Buffer.concat([frame(2, "init 0.1\n"), frame(1, "last")]));
      }
    });
  });

  server.listen(socket);
  await once(server, "listening");
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const engine = await connectDocker(socket);
  t.after(() => engine.close());
  const result = await engine.execute("container", ["unused"], "0", "example\n");
  assert.equal(received, "example\n");
  assert.equal(result.stdout.toString(), "first last");
  assert.equal(result.stderr.toString(), "init 0.1\n");
  assert.equal(result.code, 17);
  assert.equal(inspected, 2);
  await assert.rejects(engine.start("missing"), /404: missing container/);
  await engine.remove("missing");
});
