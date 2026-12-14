import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { frameJsonResponses } from "./jsonResponseFraming";

/**
 * The wrapper on a bare Node server, driven the way the two MCP response
 * writers drive `res` when the body is a stream that has not settled yet:
 * `writeHead` with no length, `flushHeaders`, then several `write`s and an
 * `end` (hono's `responseViaResponseObject`, the SDK's `toNodeHandler`).
 * Without the wrapper Node frames that response as chunked (#693).
 */
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0))
    await new Promise<void>((r) => s.close(() => r()));
});

async function serve(
  handler: (res: ServerResponse) => void | Promise<void>,
  wrap = true,
): Promise<number> {
  const server = createServer((req, res) => {
    req.resume();
    if (wrap) frameJsonResponses(res);
    void handler(res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return (server.address() as { port: number }).port;
}

function rawGet(port: number): Promise<{ head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (d: Buffer) => chunks.push(d));
    socket.on("end", () => {
      const raw = Buffer.concat(chunks).toString("latin1");
      const at = raw.indexOf("\r\n\r\n");
      resolve({
        head: raw.slice(0, at).toLowerCase(),
        body: raw.slice(at + 4),
      });
    });
    socket.on("error", reject);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
  });
}

const JSON_PARTS = ['{"jsonrpc":"2.0",', '"id":1,', '"result":{"ok":"è"}}'];
const JSON_BODY = JSON_PARTS.join("");

function streamJson(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.flushHeaders();
  for (const part of JSON_PARTS.slice(0, -1)) res.write(part);
  res.end(new TextEncoder().encode(JSON_PARTS[JSON_PARTS.length - 1]));
}

describe("frameJsonResponses", () => {
  test("fail-before: without it, a streamed JSON response is chunked", async () => {
    const port = await serve(streamJson, false);
    const { head } = await rawGet(port);
    expect(head).toContain("transfer-encoding: chunked");
    expect(head).not.toContain("content-length");
  });

  test("a streamed JSON response goes out with Content-Length and no chunking", async () => {
    const port = await serve(streamJson);
    const { head, body } = await rawGet(port);
    expect(head).not.toContain("transfer-encoding");
    expect(head).toContain(
      `content-length: ${Buffer.byteLength(JSON_BODY, "utf8")}`,
    );
    expect(Buffer.from(body, "latin1").toString("utf8")).toBe(JSON_BODY);
  });

  test("a hand-set Transfer-Encoding on a JSON head is dropped", async () => {
    const port = await serve((res) => {
      res.setHeader("transfer-encoding", "chunked");
      res.writeHead(201, "Created", {
        "Content-Type": "application/json; charset=utf-8",
        "Transfer-Encoding": "chunked",
      });
      res.end("{}");
    });
    const { head, body } = await rawGet(port);
    expect(head).toStartWith("http/1.1 201 created");
    expect(head).not.toContain("transfer-encoding");
    expect(head).toContain("content-length: 2");
    expect(body).toBe("{}");
  });

  test("statusCode is visible while the head is held", async () => {
    let seen = 0;
    const port = await serve((res) => {
      res.writeHead(404, { "content-type": "application/json" });
      seen = res.statusCode;
      res.end("{}");
    });
    await rawGet(port);
    expect(seen).toBe(404);
  });

  test("write and end callbacks still run", async () => {
    const calls: string[] = [];
    const port = await serve((res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{", () => calls.push("write"));
      res.end("}", () => calls.push("end"));
    });
    await rawGet(port);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.sort()).toEqual(["end", "write"]);
  });

  test("SSE keeps streaming with chunked framing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const port = await serve(async (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write("event: message\ndata: 1\n\n");
      await gate;
      res.end("event: message\ndata: 2\n\n");
    });
    // The first event must arrive before the stream ends: nothing buffers it.
    const firstEvent = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      let raw = "";
      socket.on("data", (d: Buffer) => {
        raw += d.toString("latin1");
        if (raw.includes("data: 1")) {
          resolve(raw);
          release();
        }
      });
      socket.on("error", reject);
      socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    });
    expect(firstEvent.toLowerCase()).toContain("transfer-encoding: chunked");
    expect(firstEvent).not.toContain("data: 2");
  });

  test("a JSON head with both a length and chunking gets the real length only", async () => {
    const port = await serve((res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": "99",
        "transfer-encoding": "chunked",
      });
      res.end("{}");
    });
    const { head, body } = await rawGet(port);
    expect(head).not.toContain("transfer-encoding");
    expect(head).toContain("content-length: 2");
    expect(head).not.toContain("content-length: 99");
    expect(body).toBe("{}");
  });

  test("an implicit JSON head (setHeader, then write) is not held", async () => {
    const port = await serve((res) => {
      res.setHeader("content-type", "application/json");
      res.write("{");
      res.end("}");
    });
    const { head, body } = await rawGet(port);
    expect(head).toStartWith("http/1.1 200");
    expect(head).toContain("transfer-encoding: chunked");
    expect(body).toBe("1\r\n{\r\n1\r\n}\r\n0\r\n\r\n");
  });

  test("a 204 with a JSON content-type gets no Content-Length", async () => {
    const port = await serve((res) => {
      res.writeHead(204, { "content-type": "application/json" });
      res.end();
    });
    const { head } = await rawGet(port);
    expect(head).toStartWith("http/1.1 204");
    expect(head).not.toContain("content-length");
  });

  test("a bodiless status is untouched", async () => {
    const port = await serve((res) => {
      res.writeHead(401);
      res.end();
    });
    const { head } = await rawGet(port);
    expect(head).toStartWith("http/1.1 401");
  });
});
