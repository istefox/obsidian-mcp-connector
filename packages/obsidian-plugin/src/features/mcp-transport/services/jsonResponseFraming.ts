import type { OutgoingHttpHeaders, ServerResponse } from "node:http";

/**
 * Make every `application/json` response go out with an explicit
 * `Content-Length` and no `Transfer-Encoding` (GitHub #693).
 *
 * Neither MCP transport writes the response itself: the legacy era goes
 * through `@hono/node-server`'s listener and the modern era through the
 * SDK's `toNodeHandler`. Both call `writeHead` before they know the body
 * length whenever the Web `Response` body is a stream that has not settled
 * yet, and Node then frames the body as chunked. That is valid HTTP/1.1,
 * but #693 reports a 3.4.0 install on Windows where clients saw
 * `Transfer-Encoding: chunked` on a JSON response whose bytes carried no
 * chunk framing. The cause was not reproduced, so this removes the
 * chunked path for JSON altogether: a JSON-RPC response is one complete
 * message the SDK has already built in memory, so buffering it costs
 * nothing that was not already spent, and a `Content-Length` message is
 * the framing every HTTP/1.1 client parses.
 *
 * Only an explicit `writeHead` that names `application/json` is held back,
 * and its length is recomputed from the bytes actually written, so a stale
 * `Content-Length` or a `Transfer-Encoding` it carried never reaches the
 * wire. Everything else (SSE's `text/event-stream`, which must stream and
 * keep its chunked framing, 1xx/204/304, and a head Node writes implicitly)
 * is passed through untouched, the moment it is written. `res.statusCode` is set at once either way, so code reading it
 * after the handler sees the real status.
 *
 * Call it once per request, before any handler writes to `res`.
 */
export function frameJsonResponses(res: ServerResponse): void {
  const originalWriteHead = res.writeHead.bind(res) as (
    ...args: unknown[]
  ) => ServerResponse;
  const originalWrite = res.write.bind(res) as (...args: unknown[]) => boolean;
  const originalEnd = res.end.bind(res) as (
    ...args: unknown[]
  ) => ServerResponse;
  const originalFlushHeaders = res.flushHeaders.bind(res);

  let held: {
    statusCode: number;
    statusMessage: string | undefined;
    headers: OutgoingHttpHeaders;
  } | null = null;
  const chunks: Buffer[] = [];

  const restore = () => {
    res.writeHead = originalWriteHead as ServerResponse["writeHead"];
    res.write = originalWrite as ServerResponse["write"];
    res.end = originalEnd as ServerResponse["end"];
    res.flushHeaders = originalFlushHeaders;
  };

  const toBuffer = (chunk: unknown, encoding: unknown): Buffer | null => {
    if (chunk === undefined || chunk === null) return null;
    if (typeof chunk === "string")
      return Buffer.from(
        chunk,
        typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8",
      );
    if (chunk instanceof Uint8Array)
      return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    return null;
  };

  res.writeHead = ((...args: unknown[]) => {
    const [statusCode, second, third] = args;
    const statusMessage = typeof second === "string" ? second : undefined;
    const headers = typeof second === "string" ? third : second;
    if (
      held !== null ||
      typeof statusCode !== "number" ||
      statusCode < 200 ||
      statusCode === 204 ||
      statusCode === 304 ||
      (headers !== undefined &&
        (typeof headers !== "object" ||
          headers === null ||
          Array.isArray(headers)))
    ) {
      restore();
      return originalWriteHead(...args);
    }
    const record = (headers ?? {}) as OutgoingHttpHeaders;
    const lookup = (name: string): unknown => {
      for (const key of Object.keys(record))
        if (key.toLowerCase() === name) return record[key];
      return res.getHeader(name);
    };
    const contentType = String(lookup("content-type") ?? "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      restore();
      return originalWriteHead(...args);
    }
    held = { statusCode, statusMessage, headers: { ...record } };
    res.statusCode = statusCode;
    return res;
  }) as ServerResponse["writeHead"];

  res.flushHeaders = () => {
    // Flushing would commit the chunked head this wrapper exists to avoid.
    if (held !== null) return;
    // No head yet: Node writes an implicit one from `res.statusCode` and
    // the headers set so far. Step aside first so that head is never held
    // while Node goes on to send body bytes behind it.
    restore();
    originalFlushHeaders();
  };

  res.write = ((...args: unknown[]) => {
    if (held === null) {
      // Same as flushHeaders: an implicit head must not be held.
      restore();
      return originalWrite(...args);
    }
    const [chunk, encoding, callback] = args;
    const buffer = toBuffer(chunk, encoding);
    if (buffer !== null) chunks.push(buffer);
    const cb = typeof encoding === "function" ? encoding : callback;
    if (typeof cb === "function") queueMicrotask(() => (cb as () => void)());
    return true;
  }) as ServerResponse["write"];

  res.end = ((...args: unknown[]) => {
    if (held === null) {
      restore();
      return originalEnd(...args);
    }
    const [chunk, encoding, callback] = args;
    const cb = [chunk, encoding, callback].find(
      (a): a is () => void => typeof a === "function",
    );
    const buffer =
      typeof chunk === "function" ? null : toBuffer(chunk, encoding);
    if (buffer !== null) chunks.push(buffer);
    const body = Buffer.concat(chunks);
    const headers: OutgoingHttpHeaders = {};
    for (const [key, value] of Object.entries(held.headers)) {
      const lower = key.toLowerCase();
      if (lower !== "transfer-encoding" && lower !== "content-length")
        headers[key] = value;
    }
    headers["content-length"] = body.byteLength;
    res.removeHeader("transfer-encoding");
    const { statusCode, statusMessage } = held;
    held = null;
    restore();
    if (statusMessage === undefined) originalWriteHead(statusCode, headers);
    else originalWriteHead(statusCode, statusMessage, headers);
    return cb === undefined ? originalEnd(body) : originalEnd(body, cb);
  }) as ServerResponse["end"];
}
