import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";

export function connectVsock(path: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let handshake = "";

    function fail(error: Error) {
      socket.destroy();
      reject(error);
    }

    function closed() {
      fail(new Error("Guest did not accept the vsock connection"));
    }

    function receive(chunk: Buffer) {
      handshake += chunk.toString("ascii");
      if (!handshake.includes("\n")) return;

      if (!/^OK \d+\n$/.test(handshake)) {
        fail(new Error("Invalid Firecracker vsock response"));
        return;
      }

      socket.off("data", receive);
      socket.off("close", closed);
      socket.off("error", fail);
      socket.setTimeout(0);
      resolve(socket);
    }

    socket.setTimeout(2000, closed);
    socket.once("error", fail);
    socket.once("close", closed);
    socket.on("data", receive);
    socket.once("connect", () => socket.write("CONNECT " + port + "\n"));
  });
}

export async function serveDocker(socket: string, guest: string) {
  const connections = new Set<Socket>();

  const server = createServer({ allowHalfOpen: true }, (client) => {
    connections.add(client);
    client.on("error", () => client.destroy());
    client.once("close", () => connections.delete(client));

    void connectVsock(guest, 2375).then(
      (remote) => {
        if (client.destroyed) {
          remote.destroy();
          return;
        }

        remote.on("error", () => client.destroy());
        remote.once("close", () => {
          if (!remote.readableEnded) client.destroy();
        });
        client.once("close", () => remote.destroy());

        // Docker exec can close stdin long before the initializer finishes.
        client.pipe(remote, { end: false });
        remote.pipe(client);
      },
      () => client.destroy(),
    );
  });

  server.listen(socket);
  await once(server, "listening");

  return async () => {
    for (const client of connections) client.destroy();
    await server[Symbol.asyncDispose]();
  };
}
