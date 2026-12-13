/**
 * HTTP/1.1 message framing of every response shape the MCP endpoint
 * produces, read as raw bytes off a socket (GitHub #693).
 *
 * #693 reports a 200 that advertises `Transfer-Encoding: chunked` while its
 * body starts with `{` and carries no chunk-size line, which a strict
 * HTTP/1.1 parser rejects. A `fetch`-based test cannot see that: the client
 * decodes the framing before the test reads anything. These tests read the
 * bytes a strict parser would read and assert the message is framed one
 * valid way: chunked with well-formed chunks and no `Content-Length`, or a
 * `Content-Length` that matches the body and no `Transfer-Encoding`.
 *
 * Every path is covered: legacy `initialize` and `tools/list` (JSON), the
 * legacy SSE response (`activate_tool`), modern `server/discover`, the
 * protocol-version 400s, and the same requests through the broker.
 * A Node `http.request` client, which rejects a malformed chunk, must also
 * complete each one.
 *
 * Scope: these run the real server code under Bun's `node:http`. Obsidian
 * runs it under Electron's Node, which these tests do not cover; an
 * authenticated request in Electron was not checked for #693.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fsp from "fs/promises";
import http from "http";
import { connect } from "net";
import os from "os";
import path from "path";
import { mockApp, mockPlugin, resetMockVault } from "$/test-setup";
import {
  BROKER_PROTOCOL_VERSION,
  LEASE_HEADER,
  REGISTRATION_PATH,
  startBrokerServer,
  type BrokerServer,
} from "$/features/mcp-client-config/services/brokerServer";
import {
  createMcpService,
  destroyMcpService,
  type McpService,
} from "./mcpServer";
import {
  startHttpServer,
  stopHttpServer,
  type RunningServer,
} from "./httpServer";
import { staticTokenProvider } from "./tokenStore";

const TOKEN = "t".repeat(32);
const LEGACY_VERSION = "2025-03-26";
const MODERN_VERSION = "2026-07-28";
const routeId = "123e4567-e89b-42d3-a456-426614174000";
const routeCredential = "framing-route-credential";
const pluginId = "mcp-tools-istefox";

type RawResponse = {
  status: number;
  headers: Record<string, string>;
  /** The message body after framing is removed. */
  body: string;
};

/**
 * Parse one HTTP/1.1 response from the raw bytes and throw unless it is
 * framed exactly one valid way. The socket is read to its end
 * (`Connection: close`), so a Content-Length body must be the whole rest.
 */
function parseFramed(raw: Buffer): RawResponse {
  const headEnd = raw.indexOf("\r\n\r\n");
  if (headEnd === -1) throw new Error("no header terminator");
  const [statusLine, ...lines] = raw
    .subarray(0, headEnd)
    .toString("latin1")
    .split("\r\n");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1]);
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name in headers) throw new Error(`duplicate header ${name}`);
    headers[name] = line.slice(colon + 1).trim();
  }
  const rest = raw.subarray(headEnd + 4);
  const te = headers["transfer-encoding"];
  const cl = headers["content-length"];
  if (te !== undefined && cl !== undefined)
    throw new Error("both Transfer-Encoding and Content-Length");
  if (te !== undefined) {
    if (te.toLowerCase() !== "chunked")
      throw new Error(`unexpected Transfer-Encoding ${te}`);
    const parts: Buffer[] = [];
    let at = 0;
    for (;;) {
      const lineEnd = rest.indexOf("\r\n", at);
      if (lineEnd === -1) throw new Error("chunk-size line not terminated");
      const sizeText = rest.subarray(at, lineEnd).toString("latin1");
      if (!/^[0-9a-fA-F]+$/.test(sizeText))
        throw new Error(
          `invalid chunk size ${JSON.stringify(sizeText.slice(0, 16))}`,
        );
      const size = parseInt(sizeText, 16);
      at = lineEnd + 2;
      if (size === 0) {
        if (rest.subarray(at).toString("latin1") !== "\r\n")
          throw new Error("bytes after the last chunk");
        break;
      }
      parts.push(rest.subarray(at, at + size));
      at += size;
      if (rest.subarray(at, at + 2).toString("latin1") !== "\r\n")
        throw new Error("chunk data not followed by CRLF");
      at += 2;
    }
    return { status, headers, body: Buffer.concat(parts).toString("utf8") };
  }
  if (cl !== undefined) {
    if (Number(cl) !== rest.length)
      throw new Error(`Content-Length ${cl} but body is ${rest.length} bytes`);
    return { status, headers, body: rest.toString("utf8") };
  }
  throw new Error("neither Transfer-Encoding nor Content-Length");
}

function rawPost(
  port: number,
  urlPath: string,
  body: string,
  headers: Record<string, string>,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (d: Buffer) => chunks.push(d));
    socket.on("end", () => resolve(Buffer.concat(chunks)));
    socket.on("error", reject);
    const head = Object.entries({
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      connection: "close",
      ...headers,
      "content-length": String(Buffer.byteLength(body)),
    })
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    socket.write(`POST ${urlPath} HTTP/1.1\r\n${head}\r\n${body}`);
  });
}

/** Node's own client, which errors on a malformed chunk. */
function strictPost(
  port: number,
  urlPath: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
          "content-length": String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: text }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const legacyHeaders = { "mcp-protocol-version": LEGACY_VERSION };

type Case = {
  name: string;
  body: object;
  headers: Record<string, string>;
  status: number;
  contentType: string;
  /** A substring the unframed body must contain. */
  expect: string;
};

const LEGACY_CASES: Case[] = [
  {
    name: "legacy initialize (JSON)",
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LEGACY_VERSION,
        capabilities: {},
        clientInfo: { name: "framing", version: "1" },
      },
    },
    headers: {},
    status: 200,
    contentType: "application/json",
    expect: `"protocolVersion":"${LEGACY_VERSION}"`,
  },
  {
    name: "legacy tools/list (JSON)",
    body: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    headers: legacyHeaders,
    status: 200,
    contentType: "application/json",
    expect: `"name":"get_server_info"`,
  },
  {
    name: "legacy activate_tool (SSE)",
    body: {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "activate_tool", arguments: { name: "get_server_info" } },
    },
    headers: legacyHeaders,
    status: 200,
    contentType: "text/event-stream",
    expect: "event: message",
  },
];

const MODERN_AND_ERROR_CASES: Case[] = [
  {
    name: "modern server/discover",
    body: {
      jsonrpc: "2.0",
      id: 4,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    headers: {
      "mcp-protocol-version": MODERN_VERSION,
      "mcp-method": "server/discover",
    },
    status: 200,
    contentType: "application/json",
    expect: `"supportedVersions":["${MODERN_VERSION}"]`,
  },
  {
    name: "unsupported protocol version (middleware 400)",
    body: { jsonrpc: "2.0", id: 5, method: "server/discover", params: {} },
    headers: { "mcp-protocol-version": "1999-01-01" },
    status: 400,
    contentType: "application/json",
    expect: `"id":5`,
  },
  {
    name: "modern header without _meta (SDK 400)",
    body: { jsonrpc: "2.0", id: 6, method: "server/discover", params: {} },
    headers: {
      "mcp-protocol-version": MODERN_VERSION,
      "mcp-method": "server/discover",
    },
    status: 400,
    contentType: "application/json",
    expect: `"_meta"`,
  },
];

let svc: McpService;
let server: RunningServer;

beforeEach(async () => {
  resetMockVault();
  svc = await createMcpService({
    app: mockApp(),
    plugin: mockPlugin(),
    pluginVersion: "0.0.0-test",
    serverName: "mcp-connector",
  });
  server = await startHttpServer({
    resolveTokens: staticTokenProvider(TOKEN),
    requestHandler: svc.handleRequest,
  });
});

afterEach(async () => {
  await stopHttpServer(server);
  await destroyMcpService(svc);
});

function assertCase(res: RawResponse, c: Case): void {
  expect(res.status).toBe(c.status);
  expect(res.headers["content-type"]).toStartWith(c.contentType);
  expect(res.body).toContain(c.expect);
  if (c.contentType === "application/json") {
    // A JSON response is one complete message: it always carries its
    // length and is never chunked (frameJsonResponses). Modern
    // `server/discover` and the SDK's 400 went out chunked before it.
    expect(res.headers["transfer-encoding"]).toBeUndefined();
    expect(res.headers["content-length"]).toBeDefined();
  } else {
    // SSE must keep streaming, so it stays chunked.
    expect(res.headers["transfer-encoding"]).toBe("chunked");
  }
}

describe("direct transport: every response is validly framed (#693)", () => {
  for (const c of [...LEGACY_CASES, ...MODERN_AND_ERROR_CASES]) {
    test(`${c.name}: raw bytes`, async () => {
      const raw = await rawPost(
        server.port,
        "/mcp",
        JSON.stringify(c.body),
        c.headers,
      );
      assertCase(parseFramed(raw), c);
    });

    test(`${c.name}: strict http.request client`, async () => {
      const res = await strictPost(
        server.port,
        "/mcp",
        JSON.stringify(c.body),
        c.headers,
      );
      expect(res.status).toBe(c.status);
      expect(res.body).toContain(c.expect);
    });
  }
});

describe("broker route: forwarded responses stay validly framed (#693)", () => {
  let tempDir = "";
  let broker: BrokerServer;
  let control: http.ClientRequest | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-framing-"));
    const dataPath = path.join(
      tempDir,
      "vault",
      ".obsidian",
      "plugins",
      pluginId,
      "data.json",
    );
    await fsp.mkdir(path.dirname(dataPath), { recursive: true, mode: 0o700 });
    await fsp.writeFile(
      dataPath,
      JSON.stringify({
        mcpClientConfig: {
          codexDiscovery: {
            enabled: true,
            routeId,
            tokenId: "default",
            accessToken: routeCredential,
            dataPath,
          },
        },
      }),
      { mode: 0o600 },
    );
    broker = await startBrokerServer({ port: 0, pluginId });
    const registration = JSON.stringify({
      version: BROKER_PROTOCOL_VERSION,
      routeId,
      dataPath,
      leaseId: "lease",
      port: server.port,
    });
    await new Promise<void>((resolve, reject) => {
      control = http.request(
        {
          host: "127.0.0.1",
          port: broker.port,
          path: `${REGISTRATION_PATH}/${routeId}`,
          method: "POST",
          headers: {
            authorization: `Bearer ${routeCredential}`,
            "content-length": String(Buffer.byteLength(registration)),
            [LEASE_HEADER]: "lease",
          },
        },
        (res) => {
          res.resume();
          if (res.statusCode === 200) resolve();
          else reject(new Error(`registration failed: ${res.statusCode}`));
        },
      );
      control.on("error", reject);
      control.end(registration);
    });
  });

  afterEach(async () => {
    control?.destroy();
    await broker.close();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  const routePath = `/v1/${routeId}/mcp`;
  for (const c of [...LEGACY_CASES, ...MODERN_AND_ERROR_CASES]) {
    test(`${c.name}: raw bytes`, async () => {
      const raw = await rawPost(
        broker.port,
        routePath,
        JSON.stringify(c.body),
        c.headers,
      );
      assertCase(parseFramed(raw), c);
    });

    test(`${c.name}: strict http.request client`, async () => {
      const res = await strictPost(
        broker.port,
        routePath,
        JSON.stringify(c.body),
        c.headers,
      );
      expect(res.status).toBe(c.status);
      expect(res.body).toContain(c.expect);
    });
  }
});

describe("parseFramed rejects the #693 shape", () => {
  test("chunked header with an unframed JSON body", () => {
    const raw = Buffer.from(
      'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{"result":{}}',
      "latin1",
    );
    expect(() => parseFramed(raw)).toThrow(/chunk-size|chunk size/);
    // The same body with a line break after it, as a pretty-printed
    // response would have: the "size" is then read as `{"result":{}}`.
    expect(() =>
      parseFramed(Buffer.concat([raw, Buffer.from("\r\n", "latin1")])),
    ).toThrow("invalid chunk size");
  });

  test("Content-Length that does not match the body", () => {
    const raw = Buffer.from(
      "HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\n{}",
      "latin1",
    );
    expect(() => parseFramed(raw)).toThrow("Content-Length 5");
  });
});
