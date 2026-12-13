import { initTracing, shutdownTracing, createNamespaceServerInterceptor, createServiceTokenServerInterceptor, createTraceServerInterceptor, validateSecrets, loadSecretsIntoEnv, PIIViolationError, createAuditEntry, buildHealthResponse, healthToHttpStatus } from "@e-gaop/shared";

initTracing("tool-proxy");
loadSecretsIntoEnv();
if (process.env.NODE_ENV !== "test") {
  validateSecrets();
}

import path from "path";
import http from "http";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import pino from "pino";
import { RateLimiter, extractNamespace, getServerCredentials, getSandboxRegistry, type ISandboxRegistry, type SandboxRecord } from "@e-gaop/shared";

const SERVICE_VERSION = process.env.SERVICE_VERSION || "1.0.0";
const healthStartTime = new Date();

export function createToolProxyHealthResponse() {
  return buildHealthResponse("tool-proxy", SERVICE_VERSION, healthStartTime, []);
}

const HEALTH_SERVICE: grpc.ServiceDefinition = {
  check: {
    path: "/grpc.health.v1.Health/Check",
    requestStream: false,
    responseStream: false,
    requestSerialize: (v: unknown) => Buffer.from(JSON.stringify(v)),
    responseSerialize: (v: unknown) => Buffer.from(JSON.stringify(v)),
    requestDeserialize: (b: Buffer) => JSON.parse(b.toString()),
    responseDeserialize: (b: Buffer) => JSON.parse(b.toString()),
  },
};

const rateLimiter = new RateLimiter();

const logger = pino({
  level: process.env.NODE_ENV === "test" ? "silent" : (process.env.LOG_LEVEL || "info"),
  ...(process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test" ? {
    transport: { target: "pino-pretty", options: { colorize: true } }
  } : {}),
});

const PROTO_PATH = path.resolve(__dirname, "../../../api/proto/egaop/v1/tool.proto");

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [path.resolve(__dirname, "../../../api/proto")]
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- proto-loader returns dynamic types with no static definitions
const egaopProto = grpc.loadPackageDefinition(packageDefinition) as any;
const toolService = egaopProto.egaop.v1.ToolService;

const PII_PATTERNS: Array<{ type: string; re: RegExp }> = [
  { type: "SSN", re: /\b(?!000)(?!666)(?!9\d{2})\d{3}[- ]?(?!00)\d{2}[- ]?(?!0000)\d{4}\b/ },
  { type: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  // Credit cards (Luhn-capable formats for Visa/MC/Amex/Discover, no spaces)
  { type: "credit_card", re: /\b(?:\d{4}[- ]?){3}\d{4}\b|\b3[47]\d{2}[- ]?\d{6}[- ]?\d{5}\b|\b6(?:011|5\d{2})\d{3}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/ },
  // US phone numbers (10 digits with optional +1, separators)
  { type: "phone_us", re: /\b(\+?1[-. ]?)?\(?[2-9]\d{2}\)?[-. ]?\d{3}[-. ]?\d{4}\b/ },
  // General international phone (E.164)
  { type: "phone_e164", re: /\b\+[1-9]\d{1,3}[-. ]?\d{4,14}\b/ },
  // Date of birth (YYYY-MM-DD / MM/DD/YYYY where year is plausible)
  { type: "date_of_birth", re: /\b(?:19|20)\d{2}[-/](?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])\b|\b(?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])[-/](?:19|20)\d{2}\b/ },
  // IP address
  { type: "ip_address", re: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/ },
];

function scanForPII(data: unknown): boolean {
  const content = JSON.stringify(data);
  return PII_PATTERNS.some((p) => p.re.test(content));
}

function detectedPIIPatterns(data: unknown): string[] {
  const content = JSON.stringify(data);
  const found: string[] = [];
  for (const p of PII_PATTERNS) {
    if (p.re.test(content)) found.push(p.type);
  }
  return found;
}

interface ToolConfig {
  endpoint: string;
  method: string;
  headers?: Record<string, string>;
}

const TOOL_REGISTRY: Record<string, ToolConfig> = {
  google_search: { endpoint: "https://api.serpapi.com/search", method: "GET" },
  // P3: template overridable so deployments are not hard-wired to a
  // third-party proxy (r.jina.ai sees every fetched URL by default).
  web_fetch: {
    endpoint: process.env.WEB_FETCH_ENDPOINT_TEMPLATE || "https://r.jina.ai/http://__URL__",
    method: "GET",
  },
  code_interpreter: { endpoint: "http://localhost:8080/execute", method: "POST" },
  file_read: { endpoint: "http://localhost:8080/read", method: "GET" },
  file_write: { endpoint: "http://localhost:8080/write", method: "POST" },
  database_query: { endpoint: "http://localhost:8080/query", method: "POST" },
};

const SANDBOX_TOOLS = new Set(["code_interpreter", "file_read", "file_write", "database_query"]);

const SAFE_PATH_RE = /^[a-zA-Z0-9_/.-]+$/;

const ALLOWED_WEB_FETCH_HOSTS = new Set([
  "api.serpapi.com",
  "r.jina.ai",
  "api.openai.com",
  "api.anthropic.com",
  "en.wikipedia.org",
  "wiki.wikipedia.org",
]);

function isPrivateIP(ip: string): boolean {
  if (/^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.|localhost|::1|169\.254\.|100\.64\.)/.test(ip)) return true;
  if (/^\[/.test(ip)) return true;
  return false;
}

// ── Sandbox IP allowlisting (P1-2: sandbox_ip is caller-supplied) ──
// Always denied first: loopback, link-local (cloud metadata), CGNAT,
// unspecified, multicast/reserved — even if an allowlist CIDR overlaps.
const ALWAYS_DENIED_CIDRS = [
  "127.0.0.0/8",
  "169.254.0.0/16",
  "100.64.0.0/10",
  "0.0.0.0/8",
  "224.0.0.0/4",
];
// Fallback when SANDBOX_IP_ALLOWLIST_CIDRS is unset: RFC1918 only
// (docker bridge / k8s pod CIDR ranges where sandbox containers live).
const DEFAULT_SANDBOX_CIDRS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];

function parseIPv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p[0] === "0") return null; // reject octal-style "010"
    const v = Number(p);
    if (v > 255) return null;
    n = ((n << 8) | v) >>> 0;
  }
  return n;
}

function ipInCIDR(ipNum: number, cidr: string): boolean {
  const [netStr, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const net = parseIPv4(netStr ?? "");
  if (net === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipNum & mask) >>> 0 === (net & mask) >>> 0;
}

function isAllowedSandboxIP(ip: string): boolean {
  const ipNum = parseIPv4(ip);
  if (ipNum === null) return false;
  if (ALWAYS_DENIED_CIDRS.some((c) => ipInCIDR(ipNum, c))) return false;
  const raw = process.env.SANDBOX_IP_ALLOWLIST_CIDRS;
  const allowed =
    raw === undefined
      ? DEFAULT_SANDBOX_CIDRS
      : raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length === 0) return false; // set-but-blank config denies all (fail-closed)
  return allowed.some((c) => ipInCIDR(ipNum, c));
}

function isBlockedURL(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    if (isPrivateIP(parsed.hostname)) return true;
    if (/\.internal$/i.test(parsed.hostname)) return true;
    if (/\.local$/i.test(parsed.hostname)) return true;
    if (/metadata\.google\.internal/i.test(parsed.hostname)) return true;
    return false;
  } catch {
    return true;
  }
}

function isAllowedWebFetchHost(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return ALLOWED_WEB_FETCH_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

function validateSandboxArgs(toolName: string, args: Record<string, unknown> | undefined): string | null {
  switch (toolName) {
    case "code_interpreter": {
      const code = args?.code || args?.script || "";
      if (typeof code !== "string" || code.length === 0) return "No code provided";
      if (code.length > 10000) return "Code exceeds 10,000 character limit";
      return null;
    }
    case "file_read": {
      const p = args?.path || "";
      if (typeof p !== "string" || !p) return "No path provided";
      if (!SAFE_PATH_RE.test(p) || p.includes("..")) return "Invalid path";
      return null;
    }
    case "file_write": {
      const p = args?.path || "";
      if (typeof p !== "string" || !p) return "No path provided";
      if (!SAFE_PATH_RE.test(p) || p.includes("..")) return "Invalid path";
      const c = args?.content || "";
      if (typeof c !== "string" || c.length > 1000000) return "Content too large";
      return null;
    }
    case "database_query": {
      const q = args?.query || "";
      if (typeof q !== "string" || !q) return "No query provided";
      if (q.length > 10000) return "Query too long";
      if (/[;&|`$(){}!<>]/.test(q)) return "Query contains blocked characters";
      return null;
    }
    default:
      return `Unknown tool: ${toolName}`;
  }
}

function injectCredentials(toolName: string): Record<string, string> {
  const key = process.env[`TOOL_${toolName.toUpperCase()}_API_KEY`] || process.env.TOOL_DEFAULT_API_KEY || "";
  if (key) return { Authorization: `Bearer ${key}` };
  return {};
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url: string, opts: RequestInit, maxRetries = 3): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, opts);
      if (res.status >= 500 && res.status <= 599 && attempt < maxRetries) {
        await sleep(200 * 2 ** attempt);
        continue;
      }
      return res;
    } catch (err: unknown) {
      lastErr = err;
      // Network-level errors (ECONNRESET, ENOTFOUND, etc.) are retryable; abort is not.
      const name = err instanceof Error ? err.name : ((err as Record<string, unknown>)?.name as string) || "";
      if (name === "AbortError" || attempt >= maxRetries) throw err;
      await sleep(200 * 2 ** attempt);
    }
  }
  throw lastErr;
}

const sandboxRegistry: ISandboxRegistry = getSandboxRegistry();
const MAX_SANDBOX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

interface StreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
  releaseLock?(): void;
}

interface StreamBodyLike {
  getReader(): StreamReaderLike;
}

async function readResponseCapped(response: Response, maxBytes: number): Promise<string> {
  const body = response.body;
  if (!body) {
    return response.text ? await response.text() : "";
  }

  // Handle stream if getReader is available (standard fetch)
  const streamBody = body as unknown as StreamBodyLike;
  if (typeof streamBody.getReader === "function") {
    const reader = streamBody.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const reading = true;
    try {
      while (reading) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          if (totalBytes + value.byteLength > maxBytes) {
            const remaining = maxBytes - totalBytes;
            if (remaining > 0) {
              chunks.push(value.subarray(0, remaining));
              totalBytes += remaining;
            }
            await reader.cancel();
            break;
          }
          chunks.push(value);
          totalBytes += value.byteLength;
        }
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf-8");
  }

  // Mock or non-stream environment fallback
  const text = await response.text();
  if (Buffer.byteLength(text) > maxBytes) {
    return Buffer.from(text).subarray(0, maxBytes).toString("utf-8");
  }
  return text;
}

const server = new grpc.Server({
  interceptors: [createNamespaceServerInterceptor(), createServiceTokenServerInterceptor(), createTraceServerInterceptor()],
});

server.addService(toolService.service, {
  CallTool: async (call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>, callback: grpc.sendUnaryData<Record<string, unknown>>) => {
    const req = call.request;
    const agent_id = req.agent_id as string;
    const execution_id = req.execution_id as string;
    const tool_name = req.tool_name as string;
    const args = (req.args ?? {}) as Record<string, unknown>;
    const sandbox_ip = req.sandbox_ip as string | undefined;
    const startTime = Date.now();

    logger.info({ agent_id, execution_id, tool_name }, "Incoming tool invocation");

    const userId = call.metadata?.get("x-user-id")?.[0] as string | undefined;
    const rateKey = userId
      ? `user:${userId}:${tool_name}`
      : `${extractNamespace(agent_id)}:${agent_id}:${tool_name}`;
    const { allowed, retryAfterMs } = rateLimiter.check(rateKey);
    if (!allowed) {
      logger.warn({ agent_id, tool_name, userId, retryAfterMs, rateKey }, "Rate limit hit");
      return callback({
        code: grpc.status.RESOURCE_EXHAUSTED,
        message: `Rate limit exceeded. Retry after ${Math.ceil(retryAfterMs / 1000)}s.`,
      });
    }

    const config = TOOL_REGISTRY[tool_name];
    if (!config) {
      return callback(null, {
        status: "failed",
        error_message: `Unknown tool: ${tool_name}`,
        latency_ms: Date.now() - startTime,
      });
    }

    if (scanForPII(args)) {
      const patterns = detectedPIIPatterns(args);
      logger.warn({ agent_id, execution_id, tool_name, patterns }, "PII detected in tool arguments — blocking");
      return callback(new PIIViolationError("PII detected in tool arguments", { toolName: tool_name, detectedPatterns: patterns }), null);
    }

    try {
      let url = config.endpoint;
      if (url.includes("__URL__") && args.url) {
        const argsUrl = args.url as string;
        if (isBlockedURL(argsUrl)) {
          logger.warn({ tool_name, url: argsUrl }, "SSRF blocked: URL targets private/internal network");
          return callback(null, {
            status: "failed",
            error_message: "URL targets a private or internal network address",
            latency_ms: Date.now() - startTime,
          });
        }
        if (tool_name === "web_fetch" && !isAllowedWebFetchHost(argsUrl)) {
          logger.warn({ tool_name, url: argsUrl }, "SSRF blocked: URL not in allowlist");
          return callback(null, {
            status: "failed",
            error_message: "URL is not in the allowed hosts list for web_fetch",
            latency_ms: Date.now() - startTime,
          });
        }
        url = url.replace("__URL__", encodeURIComponent(argsUrl));
      }

      // P3: GET tools without a URL placeholder (google_search) never
      // received their args — the query string is appended here. The
      // serpapi api_key is a query parameter (headers are ignored by
      // the API) and is added only for google_search when configured.
      if (config.method === "GET" && !url.includes("__URL__")) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(args ?? {})) {
          if (typeof v === "string" || typeof v === "number") {
            params.set(k, String(v));
          }
        }
        if (tool_name === "google_search" && process.env.TOOL_GOOGLE_SEARCH_API_KEY) {
          params.set("api_key", process.env.TOOL_GOOGLE_SEARCH_API_KEY);
        }
        const qs = params.toString();
        if (qs) url += (url.includes("?") ? "&" : "?") + qs;
      }

      let sandboxRecord: SandboxRecord | null = null;
      if (SANDBOX_TOOLS.has(tool_name)) {
        if (!execution_id) {
          return callback(null, {
            status: "failed",
            error_message: `execution_id is required for sandbox-execution tool: ${tool_name}`,
            latency_ms: Date.now() - startTime,
          });
        }

        sandboxRecord = await sandboxRegistry.get(execution_id);
        if (!sandboxRecord) {
          return callback(null, {
            status: "failed",
            error_message: `No sandbox found for execution: ${execution_id}`,
            latency_ms: Date.now() - startTime,
          });
        }

        // Verify caller's namespace owns the sandbox
        const callerNs = (call.metadata?.get("x-egaop-namespace")?.[0] as string | undefined) || extractNamespace(agent_id);
        if (sandboxRecord.namespace !== callerNs) {
          logger.warn(
            { execution_id, callerNs, sandboxNamespace: sandboxRecord.namespace },
            "Cross-namespace sandbox access denied"
          );
          return callback(null, {
            status: "failed",
            error_message: `Cross-namespace sandbox access denied (caller: ${callerNs}, sandbox: ${sandboxRecord.namespace})`,
            latency_ms: Date.now() - startTime,
          });
        }

        // Caller-supplied sandbox_ip is deprecated and ignored; warn if it disagrees
        if (sandbox_ip && sandbox_ip !== sandboxRecord.ip) {
          logger.warn(
            { execution_id, callerProvidedIp: sandbox_ip, resolvedIp: sandboxRecord.ip },
            "Caller-supplied sandbox_ip is deprecated and ignored; disagrees with resolved sandbox IP"
          );
        }

        const targetIp = sandboxRecord.ip;
        if (!isAllowedSandboxIP(targetIp)) {
          logger.warn({ targetIp }, "SSRF blocked: resolved sandbox IP outside allowed sandbox network");
          return callback(null, {
            status: "failed",
            error_message: "Sandbox IP is not in an allowed sandbox network",
            latency_ms: Date.now() - startTime,
          });
        }

        url = `http://${targetIp}:8080/exec`;
        logger.info({ tool_name, sandboxIp: targetIp, url }, "Sandbox-routed tool: constructed URL");
      }

      // P1-2: never attach platform API credentials to sandbox-routed requests.
      // Sandbox requests receive their per-sandbox token via Authorization header.
      const creds = SANDBOX_TOOLS.has(tool_name) ? {} : injectCredentials(tool_name);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "User-Agent": "EGAOP-Tool-Proxy/1.0",
        ...config.headers,
        ...creds,
      };

      if (SANDBOX_TOOLS.has(tool_name) && sandboxRecord) {
        headers["Authorization"] = `Bearer ${sandboxRecord.token}`;
      }

      const timeoutMs = SANDBOX_TOOLS.has(tool_name) ? 10000 : 30000;
      const fetchOpts: RequestInit & { body?: string } = {
        method: config.method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        // P1-2: redirects could bounce an allowlisted target onto an
        // internal address — never follow them.
        redirect: "manual",
      };
      if (config.method === "POST" && args) {
        fetchOpts.body = JSON.stringify(args);
      }

      // Sandbox tools: send structured { tool, args } instead of shell command
      if (SANDBOX_TOOLS.has(tool_name)) {
        const validationError = validateSandboxArgs(tool_name, args);
        if (validationError) {
          return callback(null, {
            status: "failed",
            error_message: `Input validation failed: ${validationError}`,
            latency_ms: Date.now() - startTime,
          });
        }
        fetchOpts.method = "POST";
        fetchOpts.body = JSON.stringify({ tool: tool_name, args });
      }

      const response = await fetchWithRetry(url, fetchOpts);
      if (response.status >= 300 && response.status < 400) {
        logger.warn({ tool_name, status: response.status }, "SSRF blocked: redirect not followed");
        return callback(null, {
          status: "failed",
          error_message: `Redirects are not followed (got HTTP ${response.status})`,
          latency_ms: Date.now() - startTime,
        });
      }
      const body = response.ok
        ? (SANDBOX_TOOLS.has(tool_name) ? await readResponseCapped(response, MAX_SANDBOX_RESPONSE_BYTES) : await response.text())
        : `HTTP ${response.status}`;

      const latency = Date.now() - startTime;
      logger.info({ tool_name, latency, status: response.status }, "Tool call completed");

      try {
        createAuditEntry(
          "agent.tool_call",
          "info",
          { type: "agent", id: agent_id },
          { name: tool_name, result: response.ok ? "allowed" : "error" },
          { type: "tool", id: tool_name },
        );
      } catch { /* audit failure is non-fatal */ }

      // P3: non-2xx upstream responses are failures, not successes.
      if (!response.ok) {
        return callback(null, {
          status: "failed",
          error_message: `Upstream returned HTTP ${response.status}`,
          latency_ms: latency,
        });
      }

      callback(null, {
        result: { value: "SUCCESS", message: body.slice(0, 10000) },
        status: "succeeded",
        latency_ms: latency,
      });
    } catch (err: unknown) {
      const errObj = err instanceof Error ? err : new Error(String(err));
      const latency = Date.now() - startTime;
      logger.error({ tool_name, err: errObj.message }, "Tool call failed");

      try {
        createAuditEntry(
          "agent.tool_call",
          "error",
          { type: "agent", id: agent_id },
          { name: tool_name, result: "error", reason: errObj.message },
          { type: "tool", id: tool_name },
        );
      } catch { /* audit failure is non-fatal */ }

      callback(null, {
        status: "failed",
        error_message: `Tool execution failed: ${tool_name}`,
        latency_ms: latency,
      });
    }
  }
});

server.addService(HEALTH_SERVICE, {
  check: (_call: grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>, callback: grpc.sendUnaryData<Record<string, unknown>>) => {
    callback(null, { status: "SERVING" });
  }
});

if (process.env.NODE_ENV !== "test") {
  const PROXY_PORT = process.env.TOOL_PROXY_PORT || "50052";
  const HEALTH_PORT = parseInt(process.env.TOOL_PROXY_HEALTH_PORT || "15052", 10);

  server.bindAsync(`0.0.0.0:${PROXY_PORT}`, getServerCredentials(), (err, port) => {
    if (err) {
      logger.error(err, "Failed to bind Tool Proxy");
      return;
    }
    server.start();
    logger.info(`E-GAOP Tool Proxy listening on port ${port}`);
  });

  const healthServer = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      const response = createToolProxyHealthResponse();
      const code = healthToHttpStatus(response.status);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(response));
    } else if (req.url === "/readyz") {
      const response = buildHealthResponse("tool-proxy", SERVICE_VERSION, healthStartTime, []);
      const code = healthToHttpStatus(response.status);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(response));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  healthServer.listen(HEALTH_PORT, "0.0.0.0", () => {
    logger.info(`Health endpoint listening on port ${HEALTH_PORT}`);
  });

  const shutdown = async () => {
    logger.info("Shutting down Tool Proxy...");
    rateLimiter.dispose();
    server.tryShutdown(async () => {
      healthServer.close();
      await shutdownTracing();
      logger.info("Tool Proxy shut down");
      process.exit(0);
    });
    setTimeout(() => { logger.error("Forced shutdown"); process.exit(1); }, 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

export {
  server,
  scanForPII,
  detectedPIIPatterns,
  isPrivateIP as isPrivateOrInternalIP,
  isAllowedSandboxIP,
  isBlockedURL,
  isAllowedWebFetchHost,
  validateSandboxArgs,
  injectCredentials,
  fetchWithRetry,
  RateLimiter,
};
