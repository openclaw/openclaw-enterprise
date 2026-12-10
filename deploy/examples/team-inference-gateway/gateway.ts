import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

type Settings = {
  workspaceHost: string;
  model: string;
  teamKey: string;
  tenantId: string;
  clientId: string;
  entraClientSecret: string;
};

const guid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Keep provider-specific destination and credential overrides out of the request.
const fields = new Set([
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "max_output_tokens",
  "temperature",
  "top_p",
  "stream",
  "stream_options",
  "store",
  "reasoning",
  "text",
  "include",
  "metadata",
  "user",
  "prompt_cache_key",
  "prompt_cache_retention",
  "service_tier",
  "truncation",
  "previous_response_id",
]);

function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

async function readJson(source: AsyncIterable<Uint8Array>, limit: number) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) {
    limit -= chunk.length;
    if (limit < 0) {
      throw new RangeError();
    }
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error();
  }
  return value as Record<string, unknown>;
}

// One exchange per process even when several requests arrive at expiry.
function entraTokens({ tenantId, clientId, entraClientSecret }: Settings, send: typeof fetch) {
  const authority = "https://login.microsoftonline.com/" + tenantId + "/oauth2/v2.0/token";
  let cached: { value: string; renewAt: number } | undefined;
  let pending: Promise<string> | undefined;

  async function exchange() {
    const start = Date.now();
    const result = await send(authority, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: entraClientSecret,
        scope: "2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default",
      }),
    });
    if (
      result.status !== 200 ||
      !result.body ||
      result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      await result.body?.cancel();
      throw new Error();
    }
    const payload = await readJson(result.body, 65536);
    const { access_token: value, expires_in: ttl, token_type: kind } = payload;
    if (
      "refresh_token" in payload ||
      "error" in payload ||
      typeof value !== "string" ||
      !/^[a-zA-Z0-9._~+/-]+=*$/.test(value) ||
      typeof kind !== "string" ||
      kind.toLowerCase() !== "bearer" ||
      typeof ttl !== "number" ||
      !Number.isSafeInteger(ttl) ||
      ttl > 86400 ||
      start + (ttl - 60) * 1000 <= Date.now()
    ) {
      throw new Error();
    }
    cached = { value, renewAt: start + (ttl - 60) * 1000 };
    return value;
  }
  return {
    get() {
      if (cached && Date.now() < cached.renewAt) {
        return cached.value;
      }
      pending ??= exchange().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    invalidate(value: string) {
      if (cached?.value === value) {
        cached = undefined;
      }
    },
  };
}

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { Connection: "close" }).end();
}

// Only relay complete Responses events. Drop upstream diagnostics, including
// in-band failures sent after a successful HTTP status.
async function* events(body: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder("utf8", { fatal: true });
  let buffer = "";
  let terminal = false;
  let pending: string | undefined;
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      if (end > 1048576) throw new Error();
      const line = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      if (line.includes("\r")) {
        throw new Error();
      }
      if (line.startsWith("data:")) {
        if (pending !== undefined) throw new Error();
        pending = line.slice(5).trimStart();
      }
      // A blank line commits an event. A transport EOF can split the delimiter.
      if (line !== "" || pending === undefined) continue;
      const data = pending;
      pending = undefined;
      if (data === "[DONE]") {
        if (!terminal) throw new Error();
        yield "data: [DONE]\n\n";
        return;
      }
      if (terminal) throw new Error();
      const event = JSON.parse(data);
      if (
        typeof event.type !== "string" ||
        !/^response\.[a-z._]+$/.test(event.type) ||
        event.type === "response.failed" ||
        event.type === "response.error" ||
        event.error ||
        event.response?.error
      ) {
        throw new Error();
      }
      terminal = event.type === "response.completed" || event.type === "response.incomplete";
      yield "event: " + event.type + "\ndata: " + data + "\n\n";
    }
    if (buffer.length > 1048576) {
      throw new Error();
    }
  }
  if (!terminal || pending !== undefined || buffer.length || decoder.decode()) {
    throw new Error();
  }
}

export function gateway(settings: Settings, send = fetch) {
  if (
    !/^adb-[0-9]+\.[0-9]+\.azuredatabricks\.net$/.test(settings.workspaceHost) ||
    !/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/.test(settings.model) ||
    !/^[a-zA-Z0-9_-]{43,128}$/.test(settings.teamKey) ||
    !guid.test(settings.tenantId) ||
    !guid.test(settings.clientId) ||
    !settings.entraClientSecret?.trim() ||
    settings.entraClientSecret === settings.teamKey
  ) {
    throw new Error(
      "Check the workspace hostname, model service, team key and Microsoft Entra settings",
    );
  }
  const expected = digest("Bearer " + settings.teamKey);
  const tokens = entraTokens(settings, send);
  const model = settings.model;
  const url = "https://" + settings.workspaceHost + "/ai-gateway/mlflow/v1/responses";

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      return reject(res, 404);
    }
    if (
      req.headersDistinct.authorization?.length !== 1 ||
      !timingSafeEqual(digest(req.headers.authorization ?? ""), expected)
    ) {
      return reject(res, 401);
    }
    if (
      req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      req.headers["content-encoding"]
    ) {
      return reject(res, 415);
    }
    let body;
    try {
      body = await readJson(req.iterator({ destroyOnReturn: false }), 1048576);
    } catch (error) {
      return reject(res, error instanceof RangeError ? 413 : 400);
    }
    if (body.model !== model) {
      return reject(res, 403);
    }
    // Codex attaches client metadata even on compatible endpoints. Keep it local.
    delete body.client_metadata;
    if (
      (body.tool_choice !== undefined &&
        body.tool_choice !== "auto" &&
        body.tool_choice !== "none" &&
        body.tool_choice !== "required") ||
      Object.keys(body).some((key) => !fields.has(key)) ||
      (body.tools !== undefined &&
        (!Array.isArray(body.tools) || body.tools.some((tool) => tool?.type !== "function")))
    ) {
      return reject(res, 400);
    }

    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const token = await tokens.get();
    abort.signal.throwIfAborted();
    const result = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (result.status === 401) {
      tokens.invalidate(token); // Never replay an inference request.
    }
    if (result.status !== 200 || !result.body) {
      await result.body?.cancel();
      return reject(res, 502);
    }
    const type = result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    res.setHeader("Cache-Control", "no-store");
    if (type === "text/event-stream") {
      res.setHeader("Content-Type", type);
      await pipeline(events(result.body), res);
    } else if (type === "application/json") {
      const reply = await readJson(result.body, 8388608);
      if (reply.error || reply.status === "failed" || reply.object !== "response") {
        return reject(res, 502);
      }
      res.writeHead(200, { "Content-Type": type }).end(JSON.stringify(reply));
    } else {
      await result.body.cancel();
      reject(res, 502);
    }
  }
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) {
        res.destroy();
      } else if (!res.destroyed) {
        reject(res, 502);
      }
    });
  });
  server.maxConnections = 32;
  return server;
}

if (import.meta.main) {
  gateway({
    workspaceHost: process.env.DATABRICKS_HOSTNAME ?? "",
    model: process.env.MODEL_SERVICE ?? "",
    teamKey: process.env.TEAM_KEY ?? "",
    tenantId: process.env.ENTRA_TENANT_ID ?? "",
    clientId: process.env.ENTRA_CLIENT_ID ?? "",
    entraClientSecret: process.env.ENTRA_CLIENT_SECRET ?? "",
  }).listen(8080, "127.0.0.1");
}
