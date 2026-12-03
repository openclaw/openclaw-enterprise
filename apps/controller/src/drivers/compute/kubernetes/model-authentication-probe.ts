// Holds unready until an explicit restart; readiness polls never submit model calls.
// A failed probe's cause is a closed kind and a fixed token, never native output,
// provider text or a credential; the controller drops a cause outside that vocabulary.
export const AUTH_PROBE_FAILURE_HELPER = String.raw`
function holdFailedAuthentication(check = "model-probe", code = "UNAVAILABLE", cause) {
  publishRuntimeFailure(check, code, cause);
  serveHeldRuntimeFailureToTransportPeer(check, code, cause);
  console.error("Harness model authentication probe failed.");
  setInterval(() => {}, 3600000);
}
function probeFailure(kind, detail) {
  return { code: "MODEL_PROBE_FAILED", cause: detail === undefined ? { kind } : { kind, detail } };
}
// The probe log line names the provider's HTTP status and a known error code read
// from its message, never the message: provider text can echo the credential.
const PROVIDER_ERROR_CODES = ["usage_limit_reached", "rate_limit_exceeded", "rate_limit_error", "insufficient_quota", "invalid_api_key", "model_not_found", "server_error", "overloaded_error"];
function providerErrorSummary(text) {
  if (typeof text !== "string") return {};
  const status = /(?:\bstatus:? |\bHTTP |^)([45][0-9]{2})\b/i.exec(text)?.[1];
  const code = PROVIDER_ERROR_CODES.find((name) => text.includes(name));
  return { ...(status && { providerStatus: Number(status) }), ...(code && { providerCode: code }) };
}
function probeExitFailure({ error, status, signal }) {
  return probeFailure("PROCESS_EXIT", /^E[A-Z0-9]{1,15}$/.test(error?.code) ? "error-" + error.code
    : Number.isInteger(status) && status > 0 && status < 1000 ? "exit-" + status
    : /^SIG[A-Z0-9]{1,10}$/.test(signal) ? "signal-" + signal : undefined);
}
`;

// The native probe disables tools and fallback and performs a bounded model turn.
// Its JSON status, not its process exit status alone, establishes provider acceptance.
//
// The probe is a whole embedded agent run. Its local work (Node and OpenClaw
// boot, SQLite session state, cleanup) took about 16 CPU-seconds on the runtime
// image, on one core however many it may use. --probe-timeout bounds OpenClaw's
// whole isolated completion, its local agent preparation included, not only the
// model turn. A fixed 30-second cap let the example 500m CPU limit starve that
// local work into MODEL_PROBE_TIMEOUT before the turn finished. The cap is now
// the 15-second timeout, 5 seconds of slack, and 45 CPU-seconds of local work at
// the container's CPU limit (cgroup cpu.max, at most one core), at most 600 s.
// A probe that reaches the cap after waiting for CPU for over a quarter of the
// time reports MODEL_PROBE_CPU_STARVED: a restart would get the same CPU. The
// same holds when OpenClaw's own timer fires first (status "timeout"), but its
// window is only the last 15 s: Node and OpenClaw boot before it start, and at
// 500m that boot alone is throttled 6-7 s of a ~24 s hung-provider probe, over a
// quarter of the whole run. So a CLI timeout is judged on its window only, from
// per-second samples a preload in the CLI takes: it is CPU starvation when over
// a quarter of the window waited for CPU and no 5 s stretch of it was idle
// (each second under a tenth waiting). A hung provider leaves the CLI idle for
// most of the window; its own local work there at the limit still read up to
// 26% waiting on a remote test VM, so the quarter alone misread 2 of 40 hung
// probes (finding 2675). Without a window reading it stays MODEL_PROBE_TIMEOUT.
// The preload (OPENCLAW_PROBE_CPU_WINDOW) samples the cgroup each second on the
// CLI's main thread with the wrapper's own cpuWaitSample and, at exit, writes
// the samples from the last one at least 15 s old, then the exit sample.
// The wait is the larger of the cgroup cpu.pressure delta (throttling and node
// contention) and the cpu.stat throttled time (throttling only), each used only
// when both of its samples are valid: on one CI VM pressure read 8x low and hid
// a starved probe as a timeout (finding 2271). throttled_usec adds up every
// CPU's throttled time (about 9x the wall time in a starved test run), so it
// is capped at the throttled periods' wall time (nr_throttled x cpu.max period).
// OpenClaw buckets provider 401/403 and invalid-key responses as "auth". Only
// that deterministic rejection fails the deployment before its deadline.
// The turn allows 256 output tokens. A reasoning model spends output tokens on
// thinking before any text; at 16 it returned none and the probe failed.
// The Gateway times its model-probe phase from wrapper start: it is the first step.
// At the cap only the probe's own process is killed; its children can still
// write into the probe directory, so removing it can fail (ENOTEMPTY). Removal
// retries briefly, then the event reports only the error code as cleanupError
// and the probe result stands: a failed cleanup must not lose it (finding 2610).
// Generated code stays compact: the Gateway program is near the exec limit.
export const OPENCLAW_AUTH_PROBE_HELPERS = String.raw`
${AUTH_PROBE_FAILURE_HELPER}
function probeOpenClawAuthenticationFailure() {
  const fs = require("node:fs");
  const [quota, period] = cpuCgroupFile(fs, "cpu.max").split(" ");
  const capMs = Math.min(600000, OPENCLAW_PROBE_TIMEOUT_MS + 5000 + Math.ceil(45000 / Math.min(1, quota / period || 1)));
  const before = cpuWaitSample(fs);
  const cleanup = {};
  let code = runOpenClawAuthenticationProbe(fs, capMs, cleanup), cause, provider;
  if (typeof code === "object") ({ code, cause, ...provider } = code);
  const { elapsedMs, cpuWaitMs, pressureWaitMs, throttledWaitMs } = cpuWaitBetween(before, cpuWaitSample(fs));
  if (code === "CAP") code = cpuStarved(elapsedMs, cpuWaitMs);
  console.error(JSON.stringify({ event: "openclaw.model_probe", elapsedMs, capMs, cpuWaitMs, pressureWaitMs, throttledWaitMs, code: code ?? "READY", cause, ...provider, ...cleanup }));
  return code === undefined ? undefined : { code, cause };
}

// The full probe needs 10-20 s of local work before its model request. A
// rejected credential is found first with one empty request to the default
// endpoint, sent with the credential exactly as OpenClaw sends it: the provider
// authenticates before validating, so only 401 means rejection. Anything else
// (400, an error, the 10 s limit) proves nothing and the full probe decides,
// so acceptance still needs a real model turn. A configured endpoint, API,
// headers or request option other than allowPrivateNetwork, a model whose API or
// endpoint differs from the provider's, or an Anthropic setup token, skips this
// request. The request goes to the
// path of the configured API: a key may be scoped to one endpoint, and OpenAI
// answers 401 for a missing scope. A 401 is classified from the provider's error
// code and a few fixed OpenAI and Anthropic phrases into a closed vocabulary (the
// body itself is never kept): "missing_api_key" means the request arrived without
// a usable credential (OpenAI answers "Missing bearer or basic authentication in
// header", code null, to an absent, empty, schemeless or duplicated Authorization
// header), which under a Sandbox provider points at the credential proxy rather
// than the key. "responseHeaderMarker" reports which response header names were
// seen, never their values, and never names the provider (the log omits it):
// "provider-like" (OpenAI's x-request-id plus an openai-* or x-openai-* header, or
// Anthropic's request-id plus x-should-retry), "openshell-policy" (the
// X-OpenShell-Policy header the OpenShell supervisor stamps on its own answers,
// today 403/502), "mixed" (both) or "none". It is an observation, not an origin:
// the relay forwards an upstream 401 with its headers intact. "bodyShape" names the
// 401 body's form ("json-error-code", "json-error-no-code": an error object with or
// without a non-null code, "json-no-error", "non-json" or "empty"; absent if the
// body could not be read); "providerErrorCode" and
// "providerErrorType" carry error.code and error.type only when they are in the
// closed sets below, else "other". The child alone reads the body and writes only
// those tokens to stdout; the parent keeps a token only if it is in the same sets,
// so message text, header values and the body never leave the child.
const UPFRONT_ENDPOINTS = {
  openai: ["https://api.openai.com/v1", { "openai-responses": "/responses", "openai-completions": "/chat/completions" }, (key) => ({ authorization: "Bearer " + key })],
  anthropic: ["https://api.anthropic.com", { "anthropic-messages": "/v1/messages" }, (key) => !key.startsWith("sk-ant-oat") && { "x-api-key": key, "anthropic-version": "2023-06-01" }],
};
const UPFRONT_REJECTION_CODES = { 4: "invalid_api_key", 5: "missing_api_key", 6: "insufficient_permissions" };
const UPFRONT_HEADER_MARKERS = { 0: "none", 10: "provider-like", 20: "openshell-policy", 30: "mixed" };
const UPFRONT_BODY_SHAPES = ["json-error-code", "json-error-no-code", "json-no-error", "non-json", "empty"];
const UPFRONT_ERROR_CODES = ["invalid_api_key", "insufficient_permissions", "invalid_organization", "mismatched_organization", "no_organization", "invalid_project", "mismatched_project", "account_deactivated", "deactivated_workspace", "ip_not_authorized"];
const UPFRONT_ERROR_TYPES = ["invalid_request_error", "authentication_error", "permission_error"];
const upfrontToken = (name, value, names) => (names.includes(value) ? { [name]: value } : {});
function credentialRejectedUpfront(provider, fragment, key, stage) {
  fragment ??= {};
  const [base, paths, authorize] = UPFRONT_ENDPOINTS[provider] ?? [];
  const headers = authorize?.(key.trim());
  const api = fragment.api ?? Object.keys(paths ?? {})[0];
  if (!headers || Object.keys(fragment).some((name) => !["baseUrl", "api", "models", "request"].includes(name)) ||
    Object.keys(fragment.request ?? {}).some((name) => name !== "allowPrivateNetwork") ||
    String(fragment.baseUrl ?? base).replace(/\/+$/, "") !== base || !Object.hasOwn(paths, api) ||
    JSON.stringify(fragment.models ?? []).includes('"headers"') ||
    (Array.isArray(fragment.models) && fragment.models.some((model) => (model?.api !== undefined && model.api !== api) || model?.baseUrl !== undefined))) return false;
  const path = paths[api];
  stage("preflight");
  // The exit status is a 401's header marker (0, 10, 20 or 30) plus its class (3:
  // unclassified, 4-6: the codes above); anything else proves nothing.
  const { status, stdout } = require("node:child_process").spawnSync(process.execPath, ["-e",
    'fetch(process.env.U,{method:"POST",headers:JSON.parse(process.env.H),body:"{}",signal:AbortSignal.timeout(8000)}).then(async(r)=>{if(r.status!==401)process.exit(0);const n=[...r.headers.keys()],p=(r.headers.has("x-request-id")&&n.some((k)=>/^(x-)?openai-/.test(k)))||(r.headers.has("request-id")&&r.headers.has("x-should-retry")),o=r.headers.has("x-openshell-policy"),s=o?(p?30:20):p?10:0;let t,e,b="";try{t=await r.text()}catch{}if(typeof t==="string")if(!t.trim())b="empty";else try{const j=JSON.parse(t);b="json-no-error";if(j?.error&&typeof j.error==="object"&&!Array.isArray(j.error)){e=j.error;b=e.code==null?"json-error-no-code":"json-error-code"}}catch{b="non-json"}const c=e?.code,m=typeof e?.message==="string"?e.message:"",k=(x,l)=>x==null?"":JSON.parse(l).includes(x)?x:"other";try{require("node:fs").writeSync(1,JSON.stringify([b,k(c,process.env.C),k(e?.type,process.env.T)]))}catch{}process.exit(s+(c==="invalid_api_key"||/invalid x-api-key/i.test(m)?4:/didn.t provide an api key|no api key provided|x-api-key header is required|missing bearer or basic authentication/i.test(m)?5:c==="insufficient_permissions"||/insufficient permissions|missing scopes/i.test(m)?6:3))},()=>process.exit(0))',
  ], {
    env: { U: base + path, H: JSON.stringify({ ...headers, "content-type": "application/json" }), C: JSON.stringify(UPFRONT_ERROR_CODES), T: JSON.stringify(UPFRONT_ERROR_TYPES), NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, SSL_CERT_FILE: process.env.SSL_CERT_FILE },
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 1024, timeout: 10000, killSignal: "SIGKILL",
  });
  if (!Number.isInteger(status)) return false;
  const rejection = status % 10;
  const marker = UPFRONT_HEADER_MARKERS[status - rejection];
  if (!(rejection >= 3 && rejection <= 6) || marker === undefined) return false;
  let tokens;
  try { tokens = JSON.parse(stdout); } catch {}
  const [bodyShape, errorCode, errorType] = Array.isArray(tokens) ? tokens : [];
  return { providerStatus: 401, responseHeaderMarker: marker, ...(UPFRONT_REJECTION_CODES[rejection] === undefined ? {} : { providerCode: UPFRONT_REJECTION_CODES[rejection] }),
    ...upfrontToken("bodyShape", bodyShape, UPFRONT_BODY_SHAPES), ...upfrontToken("providerErrorCode", errorCode, [...UPFRONT_ERROR_CODES, "other"]), ...upfrontToken("providerErrorType", errorType, [...UPFRONT_ERROR_TYPES, "other"]) };
}

function cpuCgroupFile(fs, name) { try { return fs.readFileSync("/sys/fs/cgroup/" + name, "utf8"); } catch { return ""; } }
function cpuWaitSample(fs) {
  const period = cpuCgroupFile(fs, "cpu.max").split(" ")[1], stat = cpuCgroupFile(fs, "cpu.stat");
  return [Date.now(), ...[/^some .*total=(\d+)/m.exec(cpuCgroupFile(fs, "cpu.pressure")), /throttled_usec (\d+)/.exec(stat), /nr_throttled (\d+)/.exec(stat)].map((m, i) => (m?.[1] * (i === 2 ? period : 1)) / 1000)];
}
function cpuWaitBetween(before, after) {
  const [elapsedMs, pressure, throttled, periods] = after.map((total, i) => { const wait = total - before[i]; return Number.isFinite(total) && Number.isFinite(before[i]) && wait >= 0 ? wait : NaN; });
  const pressureWaitMs = Math.round(pressure), throttledWaitMs = Math.round(Math.min(throttled, periods));
  const waits = [pressureWaitMs, throttledWaitMs].filter(Number.isFinite);
  return { elapsedMs, cpuWaitMs: waits.length ? Math.max(...waits) : NaN, pressureWaitMs, throttledWaitMs };
}
const cpuStarved = (elapsedMs, cpuWaitMs) => (cpuWaitMs > elapsedMs / 4 ? "MODEL_PROBE_CPU_STARVED" : "MODEL_PROBE_TIMEOUT");
const OPENCLAW_PROBE_TIMEOUT_MS = 15000;
const OPENCLAW_PROBE_CPU_WINDOW = (file) => "try{if(require(\"node:worker_threads\").isMainThread){const fs=require(\"node:fs\");" + cpuCgroupFile + cpuWaitSample +
  "const a=[cpuWaitSample(fs)];setInterval(()=>a.push(cpuWaitSample(fs)),1000).unref();process.on(\"exit\",()=>{try{const e=cpuWaitSample(fs);fs.writeFileSync(" +
  JSON.stringify(file) + ",JSON.stringify([...a.slice(Math.max(0,a.findLastIndex((s)=>s[0]<=e[0]-" + OPENCLAW_PROBE_TIMEOUT_MS + "))),e]))}catch{}})}}catch{}";
function cpuWindowFailure(samples) {
  const window = cpuWaitBetween(samples[0], samples.at(-1));
  let idleMs = 0, stretchMs = 0;
  for (let i = 1; i < samples.length; i++) {
    const step = cpuWaitBetween(samples[i - 1], samples[i]);
    stretchMs = step.cpuWaitMs <= step.elapsedMs / 10 ? stretchMs + step.elapsedMs : 0;
    idleMs = Math.max(idleMs, stretchMs);
  }
  return { code: idleMs < 5000 ? cpuStarved(window.elapsedMs, window.cpuWaitMs) : "MODEL_PROBE_TIMEOUT", timeoutWindowMs: window.elapsedMs, timeoutWindowCpuWaitMs: window.cpuWaitMs, timeoutWindowIdleMs: idleMs };
}

function runOpenClawAuthenticationProbe(fs, capMs, cleanup) {
  const stageStartedAt = Date.now();
  const stage = (stage) => console.error(JSON.stringify({ event: "openclaw.model_probe_stage", stage, elapsedMs: Date.now() - stageStartedAt, capMs }));
  stage("prepare");
  const { spawnSync } = require("node:child_process");
  const temporary = (process.env.TMPDIR || "/tmp").replace(/\/+$/, "");
  const directory = fs.mkdtempSync(temporary + "/openclaw-auth-probe-");
  try {
    const model = process.env.OPENCLAW_HARNESS_MODEL;
    const provider = process.env.OPENCLAW_HARNESS_PROVIDER;
    const credentialEnvironment = process.env.OPENCLAW_HARNESS_CREDENTIAL_ENV;
    if (typeof provider !== "string" || typeof credentialEnvironment !== "string" ||
      typeof model !== "string" || !model.startsWith(provider + "/") ||
      !process.env[credentialEnvironment]?.trim()) return "UNAVAILABLE";
    const configuration = JSON.parse(process.env.OPENCLAW_HARNESS_PROBE_CONFIG);
    if (configuration.agents?.defaults?.model !== model) return "UNAVAILABLE";
    const rejected = credentialRejectedUpfront(provider, configuration.models?.providers?.[provider], process.env[credentialEnvironment], stage);
    if (rejected !== false) return { code: "AUTHENTICATION_FAILED", ...rejected };
    configuration.agents.defaults.workspace = directory + "/workspace";
    fs.mkdirSync(directory + "/workspace", { mode: 0o700 });
    const configPath = directory + "/openclaw.json";
    fs.writeFileSync(configPath, JSON.stringify(configuration), { mode: 0o600 });
    const windowPath = directory + "/cpu-window.json";
    fs.writeFileSync(directory + "/cpu-window.cjs", OPENCLAW_PROBE_CPU_WINDOW(windowPath), { mode: 0o600 });
    stage("spawn");
    const result = spawnSync("node", [
      "--require", directory + "/cpu-window.cjs",
      "/app/openclaw.mjs", "models", "status", "--json", "--probe",
      "--probe-provider", provider, "--probe-concurrency", "1",
      "--probe-timeout", String(OPENCLAW_PROBE_TIMEOUT_MS), "--probe-max-tokens", "256",
    ], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        TMPDIR: directory,
        OPENCLAW_STATE_DIR: directory + "/state",
        OPENCLAW_CONFIG_PATH: configPath,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
        SSL_CERT_FILE: process.env.SSL_CERT_FILE,
        [credentialEnvironment]: process.env[credentialEnvironment],
      },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: capMs, killSignal: "SIGKILL", maxBuffer: 262144,
    });
    stage("returned");
    if (result.error?.code === "ETIMEDOUT") return "CAP";
    if (result.status !== 0 || result.error) return probeExitFailure(result);
    let output;
    try { output = JSON.parse(result.stdout); } catch { return probeFailure("INVALID_OUTPUT", "json"); }
    const results = output?.auth?.probes?.results;
    // Configured custom-provider env references are reported by native OpenClaw as
    // models.json; built-in ambient credentials retain the env source requirement.
    const source = credentialEnvironment === "OCE_MODEL_API_KEY" ? "models.json" : "env";
    if (!Array.isArray(results) || results.length !== 1 ||
      results[0]?.provider !== provider || results[0].model !== model ||
      results[0].source !== source) return probeFailure("INVALID_OUTPUT", "shape");
    const status = results[0].status;
    if (status === "ok") return undefined;
    if (status === "auth") return "AUTHENTICATION_FAILED";
    if (status === "timeout") {
      try { return cpuWindowFailure(JSON.parse(fs.readFileSync(windowPath, "utf8"))); } catch { return "MODEL_PROBE_TIMEOUT"; }
    }
    return { ...probeFailure("PROBE_STATUS", ["format", "rate_limit", "billing", "unknown", "no_model"].includes(status) ? status : "other"), ...providerErrorSummary(results[0].error) };
  } catch {
    return probeFailure("WRAPPER_ERROR");
  } finally {
    stage("cleanup");
    try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch (error) { cleanup.cleanupError = /^E[A-Z0-9]{1,15}$/.test(error?.code) ? error.code : "other"; }
    stage("complete");
  }
}
`;
