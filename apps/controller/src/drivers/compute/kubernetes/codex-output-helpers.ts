// Codex 0.158 app-server hard-codes FmtSpan::FULL on its stderr layer, so each
// instrumented call prints span "new" and "close" records, and each poll of an
// instrumented future a span "enter" and "exit" record, at the span's level:
// hundreds per turn at info (fs.read_file, fs.sandbox_*, plugins...). Unless
// RUST_LOG starts at debug or trace, the wrapper drops every span lifecycle
// record except the "new" and "close" of the codex_core::tasks "turn" span (a
// turn's start and end). Every event still passes. Two idle lines are dropped too:
// the readiness probe's loopback WebSocket connection (every 2 s), and the
// remote-control preference retry (every 1 s while Codex has no ChatGPT login),
// which is kept once per 10 minutes. On Linux, Codex warns at every session's
// network-proxy start that Unix-socket proxying is macOS-only, whatever the
// policy says; only the first such warning per app-server is kept. Codex's
// startup ERROR that no bubblewrap is on PATH is dropped: the image runs the
// bubblewrap Codex ships on purpose, because a bwrap on PATH makes Codex run a
// namespace probe that the reviewed seccomp profile denies. Codex's startup
// ERROR that project-local config is disabled until the project is trusted is
// dropped when the only folder it names is the workspace's own .codex: an empty
// one appears once any session has run, the workspace is deliberately not
// trusted, and the line is not a fault. Everything else is forwarded unchanged.
export const CODEX_STDERR_FILTER_HELPER = String.raw`
const codexVerboseLog = /^(?:debug|trace)(?:,|$)/i.test(process.env.RUST_LOG ?? "");
const CODEX_REMOTE_CONTROL_WAIT = "waiting to resolve remote control preference until authentication is available";
const CODEX_MISSING_BWRAP_WARNING = "Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.";
const CODEX_UNIX_SOCKETS_PLATFORM_WARNING = "allowUnixSockets and dangerouslyAllowAllUnixSockets are macOS-only; requests will be rejected on this platform";
const CODEX_UNTRUSTED_PROJECT_WARNING = "until the project is trusted";
const CODEX_UNTRUSTED_WORKSPACE_MESSAGE = /^Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load\.\n {4}1\. \/home\/node\/workspace\/\.codex\n {7}To load project-local config, hooks, and exec policies, add \/home\/node\/workspace as a trusted project in \S+\/config\.toml\.\n?$/;
const CODEX_STDERR_LINE_LIMIT = 65536;
let codexRemoteControlWaitAt = -Infinity;
let codexUnixSocketsPlatformWarned = false;
function codexStderrLineKept(line, now = Date.now()) {
  if (codexVerboseLog || !line.startsWith("{")) return true;
  if (
    !line.includes('"message":"new"') &&
    !line.includes('"message":"close"') &&
    !line.includes('"message":"enter"') &&
    !line.includes('"message":"exit"') &&
    !line.includes('"message":"websocket client connected"') &&
    !line.includes(CODEX_REMOTE_CONTROL_WAIT) &&
    !line.includes(CODEX_UNIX_SOCKETS_PLATFORM_WARNING) &&
    !line.includes(CODEX_MISSING_BWRAP_WARNING) &&
    !line.includes(CODEX_UNTRUSTED_PROJECT_WARNING)
  ) return true;
  let record;
  try { record = JSON.parse(line); } catch { return true; }
  if (record === null || typeof record !== "object" || record.fields === null || typeof record.fields !== "object") return true;
  const message = record.fields.message;
  if (
    (message === "new" || message === "close" || message === "enter" || message === "exit") &&
    record.span !== null &&
    typeof record.span === "object" &&
    !Array.isArray(record.span)
  ) {
    return (
      (message === "new" || message === "close") &&
      record.target === "codex_core::tasks" &&
      record.span.name === "turn"
    );
  }
  if (
    record.target === "codex_app_server_transport::transport::websocket" &&
    message === "websocket client connected" &&
    /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|\[::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}\]):\d{1,5}$/.test(String(record.fields.peer_addr))
  ) {
    return false;
  }
  if (
    record.target === "codex_app_server_transport::transport::remote_control::websocket" &&
    message === CODEX_REMOTE_CONTROL_WAIT
  ) {
    if (now - codexRemoteControlWaitAt < 600000) return false;
    codexRemoteControlWaitAt = now;
  }
  if (record.target === "codex_app_server" && message === CODEX_MISSING_BWRAP_WARNING) return false;
  if (record.target === "codex_app_server" && typeof message === "string" && CODEX_UNTRUSTED_WORKSPACE_MESSAGE.test(message)) return false;
  if (record.target === "codex_network_proxy::proxy" && message === CODEX_UNIX_SOCKETS_PLATFORM_WARNING) {
    if (codexUnixSocketsPlatformWarned) return false;
    codexUnixSocketsPlatformWarned = true;
  }
  return true;
}
// Resolves when the stream ends. A line longer than the limit is forwarded
// unfiltered as it arrives, so the wrapper never buffers without bound.
function forwardCodexStderr(stream) {
  let pending = "";
  let passthrough = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    let index;
    while ((index = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (passthrough) {
        process.stderr.write(line + "\n");
        passthrough = false;
      } else if (codexStderrLineKept(line)) {
        process.stderr.write(line + "\n");
      }
    }
    if (pending.length > CODEX_STDERR_LINE_LIMIT) {
      process.stderr.write(pending);
      pending = "";
      passthrough = true;
    }
  });
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (pending !== "" && (passthrough || codexStderrLineKept(pending))) process.stderr.write(pending);
      pending = "";
      resolve();
    };
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });
}
`;

// A failed Codex login or startup model check logs the class of Codex's error output
// (finding 2017), so a sighting can tell a transport failure from a provider answer.
// The output can carry provider text, URLs and the credential, so only a fixed class
// from CODEX_FAILURE_OUTPUT_CLASSES leaves this helper. It reads at most the last
// CODEX_FAILURE_OUTPUT_WINDOW characters and matches them with indexOf and fixed-width
// digit reads, never a regular expression, so its work stays linear in that window.
export const CODEX_FAILURE_OUTPUT_CLASS_HELPER = String.raw`
const CODEX_FAILURE_OUTPUT_WINDOW = 8192;
const CODEX_TLS_FAILURE_MARKERS = ["certificate", "tls handshake", "handshake failure", "unknown issuer"];
const CODEX_NETWORK_FAILURE_MARKERS = [
  "error sending request", "error trying to connect", "tcp connect error", "dns error",
  "failed to lookup address", "name does not resolve", "name or service not known",
  "name has no usable address", "temporary failure in name resolution",
  "connection refused", "connection reset", "connection closed", "connection aborted",
  "broken pipe", "unexpected eof", "network is unreachable", "host is unreachable",
  "no route to host", "timed out", "timeout",
];
// The HTTP status after a "status" or "http" word: the word starts the text or follows
// a space, tab, newline, "(" or ":" (so a URL's "?status=500" names none), then up to
// two ":", "=" or space separators and exactly three digits. Anything else names no status.
const CODEX_FAILURE_STATUS_WORD_STARTS = " \t\n(:";
function codexFailureOutputStatus(text, at, start) {
  if (at > 0 && !CODEX_FAILURE_STATUS_WORD_STARTS.includes(text[at - 1])) return 0;
  let index = start;
  while (index < start + 2 && (text[index] === ":" || text[index] === "=" || text[index] === " ")) index++;
  if (index === start) return 0;
  let status = 0;
  for (const end = index + 3; index < end; index++) {
    const digit = text.charCodeAt(index) - 48;
    if (!(digit >= 0 && digit <= 9)) return 0;
    status = status * 10 + digit;
  }
  const next = text.charCodeAt(index) - 48;
  return next >= 0 && next <= 9 ? 0 : status;
}
function codexFailureOutputClass(output, error) {
  const text = typeof output === "string" ? output.slice(-CODEX_FAILURE_OUTPUT_WINDOW).toLowerCase() : "";
  let rejected = false;
  let serverError = false;
  let otherStatus = false;
  for (const marker of ["status", "http"]) {
    for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) {
      const status = codexFailureOutputStatus(text, at, at + marker.length);
      if (status === 401 || status === 403) rejected = true;
      else if (status >= 500 && status <= 599) serverError = true;
      else if (status >= 400 && status <= 499) otherStatus = true;
    }
  }
  // A status means the provider (or a proxy) answered, so it outranks transport text.
  if (rejected) return "http_401_403";
  if (serverError) return "http_5xx";
  if (otherStatus) return "http_other";
  if (CODEX_TLS_FAILURE_MARKERS.some((marker) => text.includes(marker))) return "tls";
  if (CODEX_NETWORK_FAILURE_MARKERS.some((marker) => text.includes(marker))) return "network";
  if (error?.code === "ETIMEDOUT") return "timeout";
  return text.trim() === "" ? "empty" : "unknown";
}
// codex exec --json reports a failed turn or a fatal error as a turn.failed or error
// event on stdout, often with nothing on stderr (finding 2043). The model check passes
// the events it already parsed; only their message strings are read, newest first, the
// head of each, until one window is full. Nothing else from stdout is read. Every error
// event counts, a recovered stream notice too: the class names the output, while the
// held code and cause name the failure.
function codexFailureEventText(events) {
  const parts = [];
  let length = 0;
  for (let index = events.length - 1; index >= 0 && length < CODEX_FAILURE_OUTPUT_WINDOW; index--) {
    const event = events[index];
    const message = event?.type === "error" ? event.message
      : event?.type === "turn.failed" ? event.error?.message : undefined;
    if (typeof message !== "string") continue;
    const part = message.slice(0, CODEX_FAILURE_OUTPUT_WINDOW - length);
    parts.push(part);
    length += part.length + 1;
  }
  return parts.reverse().join("\n");
}
// The most specific class across the check's stderr and its error events, in the
// classifier's own precedence: a status, then TLS, network, timeout, other text, none.
const CODEX_FAILURE_OUTPUT_PRECEDENCE = [
  "http_401_403", "http_5xx", "http_other", "tls", "network", "timeout", "unknown", "empty",
];
function codexProbeFailureClass(stderr, events, error) {
  const classes = [
    codexFailureOutputClass(stderr, error),
    codexFailureOutputClass(Array.isArray(events) ? codexFailureEventText(events) : "", error),
  ];
  // Both classes are list members, so the fallback is only defensive.
  return CODEX_FAILURE_OUTPUT_PRECEDENCE.find((failureClass) => classes.includes(failureClass)) ?? "unknown";
}
// Owner rule (finding 2017): a failed login or model check whose output names a
// reliability class (a failed or dropped connection, a timeout, a provider or proxy
// 5xx) may pass on its own, so the step tries again within its time budget. A security
// class (a 401 or 403, another 4xx such as a rate limit, TLS) never retries, and output
// that names no class (empty, unknown) keeps the step's own rule.
const CODEX_RELIABILITY_FAILURE_CLASSES = ["network", "timeout", "http_5xx"];
const CODEX_SECURITY_FAILURE_CLASSES = ["http_401_403", "http_other", "tls"];
// The class names the most specific status or transport text, so a 401 beside network
// text, or a proxy 5xx naming a TLS failure, can still class as reliability. Output that
// names a credential, a 401, 403 or 429, a rate or usage limit, any of the classifier's
// TLS markers or a host name that cannot resolve fails the same way again (the model
// check's event rules hold these too), so it vetoes a retry whatever its class. URLs are
// dropped first: Codex names the request URL in a transport error, and a configured
// endpoint's host or path must not turn its retries off. The text is capped by the
// native process's output limit and neither pattern has nested repetition: matching is
// linear.
const CODEX_NO_RETRY_MARKERS = /unauthori[sz]ed|forbidden|credential|api.?key|\b40[13]\b|\b429\b|too many requests|rate.?limit|usage.?limit|quota|name does not resolve|name has no usable address/i;
function codexNoRetryOutput(...texts) {
  return texts.some((text) => {
    if (typeof text !== "string") return false;
    const output = text.replace(/\bhttps?:\/\/[^\s)]*/gi, "");
    const lower = output.toLowerCase();
    return CODEX_NO_RETRY_MARKERS.test(output) ||
      CODEX_TLS_FAILURE_MARKERS.some((marker) => lower.includes(marker));
  });
}
// The wait before retry n: 1 s, doubling, plus up to half again at random so runtimes
// that failed together (a restarted gateway) do not all retry at the same moment.
function codexRetryDelay(retry) {
  return Math.round(1000 * 2 ** (retry - 1) * (1 + Math.random() / 2));
}
`;
