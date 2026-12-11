/// <reference lib="es2024.string" />
import type {
  ChannelEgressOptions,
  ChannelUpstreamProxyEndpoint,
} from "../apps/controller/src/drivers/compute/kubernetes/channel-egress-policy.ts";
import { proxyAddressForbidden } from "../apps/controller/src/drivers/compute/kubernetes/channel-proxy-address.ts";
import { normalizeAgentNetworkProxy } from "../packages/contracts/src/agent-network-proxy.ts";
import { oidcEnrollmentPolicy } from "../apps/controller/src/auth/oidc-enrollment.ts";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { dirname, isAbsolute, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isKubernetesNamespaceName,
  isKubernetesResourceName,
} from "../apps/controller/src/drivers/compute/kubernetes/resource-name.ts";
import { modelEgressWarning } from "../apps/controller/src/drivers/compute/kubernetes/model-egress.ts";

import {
  normalizeOpenAiBaseUrl,
  openAiBaseUrlRewritesIpv4,
  openAiBaseUrlSpellingMessage,
} from "../apps/controller/src/drivers/openai-endpoint.ts";
import { isBackendId, isName, NAME_RULE } from "../packages/contracts/src/api/plain-text.ts";
import { sha256ImageReferenceProblem } from "../packages/occ/src/image-reference.ts";
import {
  REPOSITORY_DRIVER_ID,
  preparedRepositoryBackend,
  preparedRepositoryInstallation,
} from "./lib/prepared-repository-installation.ts";
import type { SandboxNetworkPolicyDefault } from "../packages/contracts/src/index.ts";

type OidcEnrollmentValues = Omit<ReturnType<typeof oidcEnrollmentPolicy>, "createAccount"> & {
  createAccount:
    | Exclude<ReturnType<typeof oidcEnrollmentPolicy>["createAccount"], { enabled: false }>
    | { enabled: false; requireVerifiedEmail: boolean };
};
interface SignInCredentials {
  secretName?: string;
  clientIdKey?: string;
  clientSecretKey?: string;
}
interface OidcProviderValues extends SignInCredentials {
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  tokenAuth?: string;
  displayName?: string;
  enrollment?: OidcEnrollmentValues;
  legacyCallback?: boolean;
}
interface SignInValues extends SignInCredentials {
  enabled: boolean;
  allowedDomains?: unknown[];
  issuer?: string;
  authorizationUrl?: string;
  tokenUrl?: string;
  jwksUrl?: string;
  tokenAuth?: string;
  displayName?: string;
  enrollment?: OidcEnrollmentValues;
  providers?: Record<string, OidcProviderValues>;
}
interface ExternalSignInValues {
  recoveryUserId?: string | undefined;
  passwordSignIn?: string;
  google?: SignInValues;
  oidc?: SignInValues;
}
interface CollectorExporter {
  namespaceLabels?: InputRecord;
  podLabels?: InputRecord;
  cidr?: string;
  port?: number;
}
interface RepositoryValues {
  enabled: boolean;
  authority?: string;
  preparedCustodySecretName?: string;
  image?: string;
  backendId?: string;
  registryConfigMapName?: string;
  serviceConfigSecretName?: string;
  appKeySecretName?: string;
  tlsSecretName?: string;
  publicCaSecretName?: string;
  serviceName?: string | undefined;
}
interface ChatGptValues {
  enabled: boolean;
  secretName: string;
  key: string;
}
interface SecretValues {
  bootstrap: { adminEmail: string; credentials: { secretName: string } };
  database: { caSecretName?: string; caMountPath?: string };
  repositoryCredentials: RepositoryValues;
  backend?: { chatgpt: ChatGptValues };
  logging: { collector: { enabled: boolean } };
  gatewayRouting: { private: { apiKeySecretName: string } };
  auth: ExternalSignInValues;
}
interface Driver {
  id: string;
  configuration: InputRecord;
}
interface Backend extends Driver {
  type: string;
  drivers: Record<string, string>;
}
interface NetworkPeer {
  namespace: string;
  podLabels: InputRecord;
  port?: number;
}

interface ProfileValues extends SecretValues {
  strandsBox?: { workerReadiness: true };
  images: { controller: string };
  installation: { name: string };
  auth: ExternalSignInValues & { baseUrl: string };
  agentNativeAdmin: { enabled: boolean; domain: string; sessionMode?: string };
  database: { cidrs: unknown[]; caSecretName?: string; caKey?: string; caMountPath?: string };
  api: {
    clients: { namespace: string; podLabels: InputRecord }[];
    trustedProxy?: { preset: string; cidrs: unknown[]; clientAddressHeader?: string };
  };
  cluster: { cidrs: unknown[] };
  controlPlane: { nodeSelector?: InputRecord; installationChecksum?: string };
  dns: { namespace: string; podLabels: InputRecord };
  gatewayRouting: {
    enabled: boolean;
    gatewayClassName: string;
    private: { apiKeySecretName: string };
    envoyNamespace: string;
  };
  metrics: {
    enabled: boolean;
    scraperNamespaceLabels?: InputRecord;
    scraperPodLabels?: InputRecord;
  };
  logging: { collector: { enabled: boolean; exporter?: CollectorExporter } };
  channelEgress?:
    (ChannelEgressOptions & { enabled: true; gatewayClassName: string }) | { enabled: false };
  publicGithubRead?: { enabled: boolean; clusterIP: string; upstreamCidrs: unknown[] };
}
interface KubernetesDriver {
  id: string;
  configuration: { authentication: { mode: string } };
}
interface ResourceRequests {
  requests: { cpu: string; memory: string };
  limits: { cpu: string; memory: string };
}
interface ComputeConfiguration {
  stockTenantAdmission?: StockTenantAdmission;
  authentication: { mode: string };
  images: { gateway: string; agent: string; requireImmutableDigest: boolean };
  resources: {
    gateway: ResourceRequests;
    agent: ResourceRequests;
    namespace: { quota: { pods: string }; containerDefaults: ResourceRequests };
  };
  network: {
    dns: { namespace: string; podLabels: InputRecord };
    gatewayPort: number;
    gatewayTrustedProxyCidrs: unknown[];
    pluginStatusProxySourceCidrs: unknown[];
    providerHarness?: { mode: "namespace"; port: 18790 };
    repositoryCredentials?: NetworkPeer;
    publicGithubRead?: NetworkPeer & { address: string };
  };
  servicePrincipalCredentials:
    | { mode: "disabled" }
    | { mode: "projectedServiceAccountToken"; audience: string; expirationSeconds: number };
  runtime: {
    gatewayStorageClassName: string;
    nodeSelector: InputRecord;
    gatewayNodeSelector: InputRecord;
    transportSecretPrefix: string;
    modelProvider?: { protocol: unknown; baseUrl: string; supportsStandaloneWebSearch?: boolean };
    codexSeccompProfile?: string;
    channelEgress?: ChannelEgressOptions;
  };
}
interface RenderedInstallation {
  occ: { cluster: string };
  observability?: { url: string };
  backend: Backend[];
  presets: { includeDefaults: boolean; files?: unknown[] };
  drivers: {
    plugin: Profile["installation"]["drivers"]["plugin"];
    configuration: KubernetesDriver;
    iam: Driver;
    compute: { id: string; configuration: ComputeConfiguration };
    secret: KubernetesDriver;
    token_service: Driver;
    credential_proxy?: { id: string; implementation: "strands-box" };
    service_account?: Driver;
    sandbox?: Driver;
  };
  repository?: Driver | ReturnType<typeof preparedRepositoryInstallation>;
  sandboxNetworkPolicyDefaults?: readonly SandboxNetworkPolicyDefault[];
}

// Site JSON stays unknown until the owning field validator consumes it. Invalid
// entries remain available for diagnostics; these records are not validated config.
type InputRecord = Record<string, unknown>;
interface Diagnostics {
  errors: string[];
  warnings: string[];
  prerequisites: string[];
  nextSteps: string[];
}
type Errors = Pick<Diagnostics, "errors">;
type FieldPath = [...string[], string];
interface StringRule {
  pattern?: RegExp;
  validate?: (value: string) => boolean | string;
  description?: string;
}
interface RenderArguments {
  profile?: string;
  input?: string;
  outDir?: string;
}
// Checked-in profiles are trusted definitions, not operator-supplied JSON.
interface Profile extends InputRecord {
  name: string;
  installation: {
    drivers: { plugin: { id: string; configuration?: InputRecord }[] };
  };
}
interface OutputFiles {
  values: string;
  installation: string;
  preflight: string;
}

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const profilesDir = resolve(repoRoot, "deploy/profiles");
const allowedProfiles = new Set(["openclaw", "codex", "stock-box"]);
const dnsSubdomain = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
// Kubernetes Service names are DNS-1035 labels. The chart refuses any other
// repositoryCredentials.serviceName.
const dns1035Label = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const kubernetesSecretKey = /^[-._A-Za-z0-9]+$/;
function isKubernetesSecretKey(value: string) {
  return (
    value !== "." &&
    !value.startsWith("..") &&
    value.length <= 253 &&
    kubernetesSecretKey.test(value)
  );
}
// The rule for a Kubernetes resource name field, such as a GatewayClass or Secret name.
const resourceNameRule = {
  validate: isKubernetesResourceName,
  description: "a Kubernetes resource name of at most 253 characters",
};
const secretKeyRule = {
  validate: isKubernetesSecretKey,
  description: "a Kubernetes Secret key of at most 253 characters",
};
// Keep a field-specific diagnostic for uppercase repository paths.
function pullableImageReference(value: string) {
  const problem = sha256ImageReferenceProblem(value);
  if (problem === "uppercase-repository") {
    return "repository path must be lowercase; Kubernetes refuses to pull an uppercase one. Only the registry host and the tag may use uppercase.";
  }
  return problem === undefined;
}
// The chart and Node's URL parser both refuse an octet above 255 and a port above 65535.
// The shape check alone still matches 192.0.2.999 and port 99999.
// Compute and the API's Slack directory also refuse the unspecified address, which names
// no proxy.
const dnsHostname =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// Google hosted domains in the shape the API's domainPattern and the chart accept after
// they trim and lowercase the entry. Preflight accepts only the trimmed, lowercase spelling.
// A DNS hostname whose last label starts with a digit, or a name longer than 253
// characters, is not one of those domains.
const googleHostedDomain =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// OCC's ChatGPT workspace rule (packages/occ/src/backends.ts WORKSPACE_ID). Startup
// refuses every other spelling, including a nil UUID.
const chatGptWorkspaceId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A refusal that writes no preflight. The CLI prints it to stderr and exits 1;
// in-process callers of renderInstallationProfile receive it as a rejection.
export class RenderRefusal extends Error {}

function fail(message: string): never {
  throw new RenderRefusal(message);
}

function usage() {
  return `Usage: node scripts/render-installation-profile.ts --profile openclaw|codex|stock-box \\
  --input <site-inputs.json> --out-dir <rendered-directory>

The renderer writes values.yaml, installation.yaml, and preflight.json. Missing
or invalid required inputs write preflight.json and exit nonzero.
`;
}

function parseArgs(argv: string[]): RenderArguments {
  const parsed: RenderArguments = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const next = () => {
      index += 1;
      if (index >= argv.length || argv[index]!.startsWith("--")) {
        fail(`${arg} requires a value.\n\n${usage()}`);
      }
      return argv[index]!;
    };
    if (arg === "--profile") {
      parsed.profile = next();
    } else if (arg === "--input") {
      parsed.input = next();
    } else if (arg === "--out-dir") {
      parsed.outDir = next();
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(usage());
      process.exit(0);
    } else {
      fail(`unsupported argument ${arg}.\n\n${usage()}`);
    }
  }
  // renderInstallationProfile checks the parsed arguments, for in-process callers too.
  return parsed;
}

function record(value: unknown, path: string, diagnostics: Errors): InputRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    diagnostics.errors.push(`${path} must be an object.`);
    return {};
  }
  return value as InputRecord;
}

function closed(value: InputRecord, path: string, keys: string[], diagnostics: Errors) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      diagnostics.errors.push(`${path}.${key} is not supported by installation profiles.`);
    }
  }
}

async function readJson(path: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    fail(`${label} ${path} is unavailable or invalid JSON.`);
  }
}

async function readProfile(name: string): Promise<Profile> {
  const diagnostics = { errors: [] };
  const profile = record(
    await readJson(resolve(profilesDir, `${name}.json`), `profile ${name}`),
    `profile ${name}`,
    diagnostics,
  );
  if (diagnostics.errors.length > 0) {
    fail(diagnostics.errors.join("\n"));
  }
  if (profile.name !== name) {
    fail(`profile ${name} must declare matching name.`);
  }
  if (profile.name === "default") {
    fail("default is not an installation profile.");
  }
  return profile as Profile;
}

function yamlScalar(value: unknown): string {
  if (typeof value === "string") {
    if (value.length === 0) {
      return '""';
    }
    // Helm reads values with YAML 1.1 rules, where words such as no/on/y are
    // booleans and forms such as 1e3, 0x1f, 1:20, .inf and dates are numbers
    // or timestamps. Emit a plain scalar only when it cannot resolve to one of
    // those or start with an indicator (@, -, ., :); quote everything else.
    if (
      /^[A-Za-z0-9_./:@-]+$/.test(value) &&
      /^[A-Za-z_/]|^[0-9].*\//.test(value) &&
      !value.endsWith(":") &&
      !/^(?:y|n|yes|no|true|false|on|off|null)$/i.test(value)
    ) {
      return value;
    }
    // JSON escapes only C0 controls. Inside a double-quoted scalar Helm's YAML parser folds a
    // raw U+0085 into a space and refuses raw DEL, the other C1 controls, U+FFFE and U+FFFF.
    // U+2028, U+2029 and U+FEFF are YAML line-break and byte-order characters. Escape them
    // all so Helm reads the exact string preflight checked.
    return JSON.stringify(value).replace(
      /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) {
    return "null";
  }
  fail(`cannot render unsupported scalar ${typeof value}.`);
}

function toYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "[]";
    }
    return (value as unknown[])
      .map((entry) => {
        if (typeof entry === "object" && entry !== null) {
          return `${pad}- ${toYaml(entry, indent + 2).trimStart()}`;
        }
        return `${pad}- ${yamlScalar(entry)}`;
      })
      .join("\n");
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as InputRecord).filter(([, entry]) => entry !== undefined);
    if (entries.length === 0) {
      return "{}";
    }
    return entries
      .map(([key, entry]) => {
        if (typeof entry === "object" && entry !== null) {
          const rendered = toYaml(entry, indent + 2);
          return `${pad}${yamlScalar(key)}:${rendered === "{}" || rendered === "[]" ? ` ${rendered}` : `\n${rendered}`}`;
        }
        return `${pad}${yamlScalar(key)}: ${yamlScalar(entry)}`;
      })
      .join("\n");
  }
  return yamlScalar(value);
}

function renderYaml(value: unknown) {
  return `${toYaml(value)}\n`;
}

function sha256Hex(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// The bootstrap Job trims, lowercases, then requires one @ and a dotted domain.
function administratorEmail(value: string) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim().toLowerCase());
}

function asString(
  source: InputRecord,
  path: FieldPath,
  diagnostics: Errors,
  { pattern, validate, description }: StringRule = {},
) {
  const value = source[path.at(-1)!];
  if (typeof value !== "string" || value.trim().length === 0) {
    diagnostics.errors.push(`${path.join(".")} must be a nonempty string.`);
    return "";
  }
  if (pattern !== undefined && !pattern.test(value)) {
    diagnostics.errors.push(`${path.join(".")} must be ${description}.`);
    return value;
  }
  // A string is that field's own refusal. false keeps the shared description.
  if (validate !== undefined) {
    const accepted = validate(value);
    if (typeof accepted === "string") {
      diagnostics.errors.push(`${path.join(".")} ${accepted}`);
    } else if (!accepted) {
      diagnostics.errors.push(`${path.join(".")} must be ${description}.`);
    }
  }
  return value;
}

// Kubernetes Compute startup's rule and messages (finding 1296). The normalized URL is the one
// Compute uses.
function sharedModelBaseUrl(runtime: InputRecord, diagnostics: Diagnostics) {
  const field = "runtime.modelProvider.baseUrl";
  const value = asString(
    runtime.modelProvider as InputRecord,
    field.split(".") as FieldPath,
    diagnostics,
  );
  // Normalize only after the raw spelling is accepted. `https://192.168.1/v1` would otherwise
  // become `https://192.168.0.1/v1` and pass Compute.
  if (typeof value === "string" && value !== "" && openAiBaseUrlRewritesIpv4(value)) {
    diagnostics.errors.push(
      `${field} IPv4 host must be four decimal octets from 0 to 255 with no leading zeros; other spellings parse as a different address.`,
    );
    return value;
  }
  const url = normalizeOpenAiBaseUrl(value);
  if (url === undefined && value !== "") {
    diagnostics.errors.push(
      openAiBaseUrlSpellingMessage(field, value) ??
        `${field} requires HTTPS, a nonzero port, and a path ending in /v1 without credentials, wildcards, query, or fragment.`,
    );
  }
  // Compute startup warns too: an operator's own NetworkPolicy can admit it (finding 2284).
  const blocked = url === undefined ? undefined : modelEgressWarning(field, url);
  if (blocked !== undefined) {
    diagnostics.warnings.push(blocked);
  }
  return url ?? value;
}

function sharedModelProvider(runtime: InputRecord, diagnostics: Diagnostics) {
  const provider = record(runtime.modelProvider, "runtime.modelProvider", diagnostics);
  closed(
    provider,
    "runtime.modelProvider",
    ["protocol", "baseUrl", "supportsStandaloneWebSearch"],
    diagnostics,
  );
  if (
    !(["openai-responses", "openai-completions"] as readonly unknown[]).includes(provider.protocol)
  ) {
    diagnostics.errors.push(
      "runtime.modelProvider.protocol must be openai-responses or openai-completions.",
    );
  }
  return {
    protocol: provider.protocol,
    baseUrl: sharedModelBaseUrl(runtime, diagnostics),
    ...(provider.supportsStandaloneWebSearch === undefined
      ? {}
      : {
          supportsStandaloneWebSearch: asBoolean(
            provider,
            ["runtime", "modelProvider", "supportsStandaloneWebSearch"],
            diagnostics,
          ),
        }),
  };
}

// URL parsing strips only C0 controls and spaces (U+0000 to U+0020) from the ends.
function stripUrlEdges(value: string) {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  return value.slice(start, end);
}

// Node drops an empty user info (https://@host, https://:@host, https:@host) and publishes the
// host alone; Helm's URL parser keeps it, and the chart refuses an @ in the auth base URL. Like
// URL parsing, this drops tabs and newlines and skips slashes or backslashes after the scheme,
// so any @ before the host counts.
function writtenUserinfo(value: string) {
  return /^[a-z][a-z\d+.-]*:[/\\]*[^/\\?#]*@/i.test(stripUrlEdges(value).replace(/[\t\n\r]/g, ""));
}

// The API and the bootstrap Job accept only an absolute HTTP(S) origin (validHttpBaseURL).
// Like the chart, this also refuses spellings URL parsing repairs: https:host, /. and /%2e,
// and other Unicode spaces or invisible characters at either end (NBSP, U+3000, U+FEFF,
// U+200B), which the API's parser keeps and mostly refuses. Both ends must be a letter, mark,
// number, punctuation or symbol, as in the chart. Inside, the chart also allows the joiners
// U+200C and U+200D that some IDN labels need, and refuses other spaces and invisible
// characters: the host parser refuses spaces, and drops tabs and most invisible characters.
// (URL parsing below refuses < and >, which the chart refuses explicitly.) Node's Unicode
// tables can be newer than Helm's, so a letter assigned since then passes here and fails in
// the chart; no realistic host uses one. Like both, it refuses a bare ? or # (https://host?),
// which parses to an empty query or fragment but would break the API's auth routes.
// Sprig urlParse aborts when the written host percent-encodes an ASCII byte: a % whose first
// hex digit is 0-7 (https://ex%61mple.com, https://example.com%2e). Node publishes the decoded
// host instead. Escapes whose first hex digit is 8-F stay, because Helm decodes those and
// then checks the host (https://ex%C3%A4.com). %25, a truncated %, and %GG already fail URL
// parsing. An IPv4 host that contains % and decodes to an IPv4 address stays on ipv4HostKept.
// The chart runs its character checks on the decoded host too. Node drops some invisible
// characters such as U+00AD and U+200B from a host, so https://ex%C2%ADample.com parses here
// and fails in the chart; check the decoded written host. (Node already refuses the chart's
// compatibility characters, encoded or not.) Helm built with Go 1.24.9 (Helm 3.19.2) refuses
// an IPv4-mapped IPv6 host (::ffff:0:0/96) in any spelling, which newer Go and Node accept
// (Node publishes [::ffff:x:y]). Refuse it so the outcome does not depend on the Helm build.
function httpOrigin(value: string) {
  const stripped = stripUrlEdges(value);
  if (
    /[?#]/.test(stripped) ||
    /^[^\p{L}\p{M}\p{N}\p{P}\p{S}]|[^\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(stripped) ||
    /[^\p{L}\p{M}\p{N}\p{P}\p{S}\u200c\u200d]/u.test(stripped) ||
    !/^https?:\/\/[^/?#]*\/?$/i.test(stripped)
  ) {
    return false;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username.length !== 0 ||
    url.password.length !== 0 ||
    writtenUserinfo(value) ||
    url.pathname !== "/" ||
    url.search.length !== 0 ||
    url.hash.length !== 0 ||
    !ipv4HostKept(value, url)
  ) {
    return false;
  }
  // Same written host as ipv4HostKept: C0 and space edges, then the origin's host group.
  const writtenHost = /^[a-z][a-z\d+.-]*:\/\/([^/?#:]+)/i.exec(stripped)?.[1];
  if (writtenHost !== undefined && /%[0-7][0-9A-Fa-f]/.test(writtenHost)) {
    return "host must not percent-encode an ASCII byte; the chart's URL parser rejects it.";
  }
  if (writtenHost !== undefined && writtenHost.includes("%")) {
    let decodedHost;
    try {
      decodedHost = decodeURIComponent(writtenHost);
    } catch {
      return false;
    }
    if (/[^\p{L}\p{M}\p{N}\p{P}\p{S}\u200c\u200d]/u.test(decodedHost)) {
      return "host must not percent-encode a space or invisible character; the chart refuses it in the decoded host.";
    }
  }
  if (url.hostname.startsWith("[")) {
    const groups = ipv6Groups(url.hostname.slice(1, -1));
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
      return "host must not be an IPv4-mapped IPv6 address, which Helm 3.19.2's URL parser rejects; write the IPv4 address instead.";
    }
  }
  return true;
}

// The same rule as the chart and OCC_AUTH_BASE_URL: a leading zero is octal, and
// hex, shorthand, a single integer or a trailing dot publish a different host. isIP accepts
// only four decimal octets from 0 to 255 with no leading zeros, and the parser serializes every
// IPv4 host that way, so the written host must equal the parsed one. Callers refuse user info
// first (writtenUserinfo), so the host follows scheme:// directly.
function ipv4HostKept(raw: string, url: URL) {
  if (isIP(url.hostname) !== 4) {
    return true;
  }
  const stripped = stripUrlEdges(raw);
  const written = /^[a-z][a-z\d+.-]*:\/\/([^/?#:]+)/i.exec(stripped)?.[1];
  return written === url.hostname;
}

// KubernetesComputeDriver.validateCodexSeccompProfile. A localhost profile is a
// relative path: no absolute path or backslash, no empty, "." or ".." segment,
// and no segment named unconfined in any case.
function isCodexSeccompProfile(value: string) {
  if (isAbsolute(value) || value.includes("\\")) {
    return false;
  }
  return value.split("/").every((segment) => {
    return (
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      segment.toLowerCase() !== "unconfined"
    );
  });
}

function parsedObservabilityUrl(value: string) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    writtenUserinfo(value) ||
    url.hash !== ""
  ) {
    return undefined;
  }
  return url;
}

// ipv4HostKept is the chart and OCC_AUTH_BASE_URL written-host rule. Node's URL parser
// already refuses an octet above 255, so a parsed IPv4 hostname never has one.
function observabilityDestination(value: string) {
  const url = parsedObservabilityUrl(value);
  return url !== undefined && ipv4HostKept(value, url);
}

// The controller image's top-level symlinks (root Dockerfile runtime stage, node:24-bookworm-slim):
// Debian base-files links /var/run and /var/lock into /run, and merged /usr links the rest.
const runtimeImageLinks = new Map([
  ["/var/run", "/run"],
  ["/var/lock", "/run/lock"],
  ["/bin", "/usr/bin"],
  ["/lib", "/usr/lib"],
  ["/lib64", "/usr/lib64"],
  ["/sbin", "/usr/sbin"],
]);

// Resolves a mount destination as the container runtime does inside that image: one component
// at a time, following image symlinks (the chart's openclaw.runtimeMountDestination).
function runtimeMountDestination(path: string) {
  let resolved = "/";
  for (const part of path.split("/")) {
    if (part === "..") {
      resolved = posix.dirname(resolved);
    } else if (part !== "" && part !== ".") {
      resolved = posix.join(resolved, part);
      resolved = runtimeImageLinks.get(resolved) ?? resolved;
    }
  }
  return resolved;
}

function validateDatabaseCaMount(values: SecretValues, diagnostics: Errors) {
  if (!values.database.caSecretName) {
    return;
  }
  // Profiles use the chart's bootstrap mount and private gateway CA, with no
  // executionCluster override. Match the active database-client mounts only.
  const reserved = new Set([
    "/etc/openclaw/installation",
    "/run/openclaw-worker",
    "/run/openclaw-bootstrap",
    "/etc/openclaw/gateway-api-key",
    "/etc/openclaw/gateway-ca",
  ]);
  if (values.repositoryCredentials.enabled) {
    for (const path of [
      "/etc/openclaw/repository-registry",
      "/etc/openclaw/repository-ca",
      "/var/run/secrets/kubernetes.io/serviceaccount",
      "/run/openclaw/repository-control",
      "/etc/openclaw/prepared-repository",
    ]) {
      reserved.add(path);
    }
  }
  if (values.backend?.chatgpt.enabled) {
    reserved.add("/etc/openclaw/chatgpt");
  }
  const destination = runtimeMountDestination(values.database.caMountPath!);
  if ([...reserved].some((path) => runtimeMountDestination(path) === destination)) {
    diagnostics.errors.push(
      "controlPlane.databaseCa.mountPath must be distinct from other active mounts in the production database clients.",
    );
  }
}

function optionalString(
  source: InputRecord,
  path: FieldPath,
  diagnostics: Errors,
  { pattern, validate, description }: StringRule = {},
) {
  const value = source[path.at(-1)!];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    diagnostics.errors.push(`${path.join(".")} must be a nonempty string when supplied.`);
    return undefined;
  }
  if (
    (pattern !== undefined && !pattern.test(value)) ||
    (validate !== undefined && !validate(value))
  ) {
    diagnostics.errors.push(`${path.join(".")} must be ${description}.`);
  }
  return value;
}

function asBoolean(source: InputRecord, path: FieldPath, diagnostics: Errors, fallback = false) {
  const value = source[path.at(-1)!];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    diagnostics.errors.push(`${path.join(".")} must be a boolean.`);
    return fallback;
  }
  return value;
}

function optionalPositiveInteger(
  source: InputRecord,
  path: FieldPath,
  diagnostics: Errors,
  { max }: { max?: number } = {},
) {
  const value = source[path.at(-1)!];
  if (value === undefined) {
    return undefined;
  }
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < 1 ||
    (max !== undefined && (value as number) > max)
  ) {
    diagnostics.errors.push(
      max === undefined
        ? `${path.join(".")} must be a positive integer when supplied.`
        : `${path.join(".")} must be an integer from 1 through ${max} when supplied.`,
    );
    return undefined;
  }
  return value as number;
}

function labelMap(source: InputRecord, path: FieldPath, diagnostics: Errors): InputRecord {
  const value = source[path.at(-1)!];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    diagnostics.errors.push(`${path.join(".")} must be an object of Kubernetes labels.`);
    return {};
  }
  if (Object.keys(value).length === 0) {
    diagnostics.errors.push(`${path.join(".")} must contain at least one Kubernetes label.`);
  }
  for (const [key, entry] of Object.entries(value as InputRecord)) {
    if (typeof entry !== "string") {
      diagnostics.errors.push(`${path.join(".")}.${key} must be a string.`);
    }
  }
  return value as InputRecord;
}

const labelName = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;

// Kubernetes label syntax: a name of at most 63 characters with an optional prefix, and a
// value that is empty or follows the name rule. `isPrefix` decides the prefix rule.
function labelSyntax(
  labels: InputRecord,
  path: FieldPath,
  diagnostics: Errors,
  isPrefix: (value: string) => boolean,
) {
  for (const [key, value] of Object.entries(labels)) {
    const parts = key.split("/");
    const name = parts.at(-1)!;
    const prefix = parts.length === 2 ? parts[0] : undefined;
    if (
      parts.length > 2 ||
      name.length > 63 ||
      labelName.exec(name)?.[0] !== name ||
      (prefix !== undefined && !isPrefix(prefix))
    ) {
      diagnostics.errors.push(`${path.join(".")} keys must be Kubernetes label keys.`);
    }
    if (
      typeof value === "string" &&
      value !== "" &&
      (value.length > 63 || labelName.exec(value)?.[0] !== value)
    ) {
      diagnostics.errors.push(`${path.join(".")} values must be Kubernetes label values.`);
    }
  }
  return labels;
}

// Kubernetes node selector labels: the chart applies this rule to
// controlPlane.nodeSelector, and Kubernetes applies it to every Pod's nodeSelector, so the
// runtime selectors in Installation configuration follow it too. Kubernetes allows empty
// label values, as in `node-role.kubernetes.io/infra: ""`.
function nodeSelector(source: InputRecord, path: FieldPath, diagnostics: Errors) {
  const labels = labelMap(source, path, diagnostics);
  return labelSyntax(labels, path, diagnostics, isKubernetesResourceName);
}

// NetworkPolicy peer selectors (DNS, API clients, metrics scrapers). Compute's validatePeer
// applies this rule to every peer at startup, and Kubernetes to every NetworkPolicy: empty
// values are allowed and the key prefix is a DNS subdomain of at most 253 characters.
function peerSelector(source: InputRecord, path: FieldPath, diagnostics: Errors) {
  const labels = labelMap(source, path, diagnostics);
  return labelSyntax(labels, path, diagnostics, isKubernetesResourceName);
}

function stringArray(
  source: InputRecord,
  path: FieldPath,
  diagnostics: Errors,
  { pattern, validate, description, nonempty = true }: StringRule & { nonempty?: boolean } = {},
) {
  const value = source[path.at(-1)!];
  if (!Array.isArray(value) || (nonempty && value.length === 0)) {
    diagnostics.errors.push(`${path.join(".")} must be a${nonempty ? " nonempty" : ""} list.`);
    return [];
  }
  (value as unknown[]).forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      diagnostics.errors.push(`${path.join(".")}[${index}] must be a nonempty string.`);
    } else if (
      (pattern !== undefined && !pattern.test(entry)) ||
      (validate !== undefined && !validate(entry))
    ) {
      diagnostics.errors.push(`${path.join(".")}[${index}] must be ${description}.`);
    }
  });
  return value as unknown[];
}

// parseCidr accepts only "0" or a decimal prefix with no leading zero. Number("08") is 8,
// which would admit a prefix the API and the chart both refuse.
function decimalPrefix(rawPrefix: string | undefined) {
  if (!/^(0|[1-9][0-9]*)$/.test(rawPrefix ?? "")) {
    return Number.NaN;
  }
  return Number(rawPrefix);
}

function isIpv4Cidr(value: string, requiredPrefix?: number) {
  const [address, rawPrefix, extra] = value.split("/");
  if (extra !== undefined || rawPrefix === undefined || isIP(address!) !== 4) {
    return false;
  }
  const prefix = decimalPrefix(rawPrefix);
  if (!Number.isSafeInteger(prefix) || prefix < 1 || prefix > 32) {
    return false;
  }
  return requiredPrefix === undefined || prefix === requiredPrefix;
}

// Compute refuses a CIDR that covers every address in each list that grants reach (scopedCidr
// in the Kubernetes Compute Driver), with the same words. These profile lists are IPv4-only,
// so that range is a /0. Status proxy sources wider than one address also warn there and here.
function sourceCidrs(
  controlPlane: InputRecord,
  key: string,
  diagnostics: Diagnostics,
  { warnWide = false } = {},
) {
  const path: FieldPath = ["controlPlane", key];
  const everyAddress = (value: string) => value.endsWith("/0") && isIP(value.slice(0, -2)) === 4;
  const cidrs = stringArray(controlPlane, path, diagnostics, {
    validate: (value) => everyAddress(value) || isIpv4Cidr(value),
    description: "an IPv4 CIDR",
  });
  cidrs.forEach((value, index) => {
    if (typeof value !== "string") {
      return;
    }
    if (everyAddress(value)) {
      diagnostics.errors.push(`${path.join(".")}[${index}] cannot cover every address.`);
    } else if (warnWide && isIpv4Cidr(value) && !isIpv4Cidr(value, 32)) {
      diagnostics.warnings.push(
        `${path.join(".")}[${index}] covers more than one address: every Pod in it can reach the Agent status port. Use the API server /32 source addresses.`,
      );
    }
  });
  return cidrs;
}

function validateNativeAdminDomains(domain: string, authBaseUrl: string, diagnostics: Errors) {
  if (!dnsHostname.test(domain.toLowerCase())) {
    diagnostics.errors.push(
      "controlPlane.agentNativeAdminDomain must be a DNS hostname without a wildcard, port, scheme, or path.",
    );
    return;
  }
  if (diagnostics.errors.some((error) => error.startsWith("controlPlane.authBaseUrl"))) {
    return;
  }
  // Load the auth owner lazily so a plain checkout still writes a useful preflight refusal.
  let deriveSharedCookieDomain: typeof import("../apps/controller/src/auth/configuration.ts").deriveSharedCookieDomain;
  try {
    ({ deriveSharedCookieDomain } = createRequire(import.meta.url)(
      "../apps/controller/src/auth/configuration.ts",
    ));
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND" &&
      (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
    ) {
      throw error;
    }
    diagnostics.errors.push(
      "Shared browser sessions need the public suffix list: run pnpm install first.",
    );
    return;
  }
  try {
    deriveSharedCookieDomain(authBaseUrl, domain);
  } catch {
    diagnostics.errors.push(
      new URL(authBaseUrl).protocol !== "https:"
        ? "controlPlane.authBaseUrl must use HTTPS for shared browser sessions."
        : "controlPlane.authBaseUrl and controlPlane.agentNativeAdminDomain must share a non-public DNS suffix.",
    );
  }
}

// A Kubernetes Namespace name: a DNS label of at most 63 characters. The chart selects API
// client and DNS peers by kubernetes.io/metadata.name, which only ever holds such a name.
const namespaceRule = {
  validate: isKubernetesNamespaceName,
  description: "a Kubernetes namespace name (a DNS label of at most 63 characters)",
};

function clientSelectors(source: InputRecord, diagnostics: Errors) {
  if (!Array.isArray(source.apiClients) || source.apiClients.length === 0) {
    diagnostics.errors.push("controlPlane.apiClients must be a nonempty list.");
    return [];
  }
  return source.apiClients.map((client, index) => {
    const current = record(client, `controlPlane.apiClients[${index}]`, diagnostics);
    closed(current, `controlPlane.apiClients[${index}]`, ["namespace", "podLabels"], diagnostics);
    return {
      namespace: asString(
        current,
        ["controlPlane", "apiClients", String(index), "namespace"],
        diagnostics,
        namespaceRule,
      ),
      podLabels: peerSelector(
        current,
        ["controlPlane", "apiClients", String(index), "podLabels"],
        diagnostics,
      ),
    };
  });
}

const recoveryUserIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const trustedProxyPresets = ["ingress-nginx", "aws", "generic"];
const passwordSignInPolicies = ["all", "recovery-only"];

// Ported from the API's trusted-proxy parser (apps/controller/src/auth/client-address.ts
// ipv6Groups and parseCidr), which the chart mirrors. Expands an address isIP accepted.
function ipv6Groups(address: string) {
  const hex = address.replace(/\d+\.\d+\.\d+\.\d+$/, (tail) => {
    const octets = tail.split(".").map(Number);
    return `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  });
  const [head, tail] = hex.split("::");
  const left = head === "" ? [] : head!.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...zeros, ...right].map((group: string) => parseInt(group, 16));
}

// A trusted proxy CIDR as the API and the chart accept it. The chart refuses zone IDs,
// which isIP accepts. An IPv4-mapped address (::ffff:0:0/96) is an IPv4 address to the API,
// so its prefix is 1 through 32. Any other IPv6 range that contains all of ::ffff:0:0/96
// would trust every IPv4 peer, because BlockList matches IPv4 peers against it.
function isCidr(value: string) {
  const [address, rawPrefix, extra] = value.split("/");
  const family = isIP(address ?? "");
  if (extra !== undefined || family === 0 || address!.includes("%")) {
    return false;
  }
  const prefix = decimalPrefix(rawPrefix);
  if (!Number.isSafeInteger(prefix) || prefix < 1 || prefix > (family === 4 ? 32 : 128)) {
    return false;
  }
  if (family === 4) {
    return true;
  }
  const groups = ipv6Groups(address!);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return prefix <= 32;
  }
  const coversIpv4 =
    prefix <= 96 &&
    groups.slice(0, 6).every((group, index) => {
      const shift = 16 - Math.min(16, Math.max(0, prefix - index * 16));
      const mappedGroup = index === 5 ? 0xffff : 0;
      return group >> shift === mappedGroup >> shift;
    });
  return !coversIpv4;
}

function signInCredentials(
  source: InputRecord,
  path: FieldPath,
  diagnostics: Errors,
  requireSecretName: boolean,
): SignInCredentials {
  const readName = requireSecretName ? asString : optionalString;
  const secretName = readName(source, [...path, "secretName"], diagnostics, resourceNameRule);
  const clientIdKey = optionalString(source, [...path, "clientIdKey"], diagnostics, secretKeyRule);
  const clientSecretKey = optionalString(
    source,
    [...path, "clientSecretKey"],
    diagnostics,
    secretKeyRule,
  );
  // Omitted keys retain these chart defaults; a one-key override can collide too.
  if ((clientIdKey ?? "client-id") === (clientSecretKey ?? "client-secret")) {
    diagnostics.errors.push(
      `${path.join(".")} client ID and client secret must use different Secret keys.`,
    );
  }
  return {
    ...(secretName === undefined ? {} : { secretName }),
    ...(clientIdKey === undefined ? {} : { clientIdKey }),
    ...(clientSecretKey === undefined ? {} : { clientSecretKey }),
  };
}

function renderGoogle(source: InputRecord, diagnostics: Errors) {
  const path: FieldPath = ["controlPlane", "google"];
  const rendered: SignInValues = {
    enabled: true,
    ...signInCredentials(source, path, diagnostics, false),
  };
  if (source.allowedDomains !== undefined) {
    rendered.allowedDomains = stringArray(source, [...path, "allowedDomains"], diagnostics, {
      validate: (value) => googleHostedDomain.test(value),
      description:
        "a lowercase DNS domain name of at most 253 characters whose last label starts with a letter, such as example.com",
      nonempty: false,
    });
  }

  return rendered;
}

// The chart's OIDC URL pattern: https, a DNS host spelled in ASCII, an optional :443, and a
// path without a query or fragment.
const oidcEndpoint =
  /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::443)?(?:\/[^?#]*)?$/i;

// The OIDC URLs as both the chart and the API accept them: https on 443, a DNS host, and no
// userinfo, query or fragment. Like both, it checks the value after JavaScript's trim, which
// the API applies. URL parsing repairs spellings the chart refuses (a tab or a percent-escape
// in the host, an IDN host, backslashes), so the chart's pattern applies too, and an issuer
// must not name a port. Returns the lowercase host, or undefined.
function oidcEndpointHost(value: string, { issuer = false } = {}) {
  const trimmed = value.trim();
  // Match the API before URL parsing can strip an embedded tab or newline.
  if (/\p{C}/u.test(trimmed)) {
    return undefined;
  }
  const match = oidcEndpoint.exec(trimmed);
  if (match === null || match[1]!.length > 253 || (issuer && /^https:\/\/[^/]*:/i.test(trimmed))) {
    return undefined;
  }
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 &&
    dnsHostname.test(url.hostname)
    ? url.hostname
    : undefined;
}

const oidcEndpointRule: StringRule = {
  validate: (value) => oidcEndpointHost(value) !== undefined,
  description: "an https URL on port 443 with a DNS host name and no query or fragment",
};

type OidcAuthModule = typeof import("../apps/controller/src/auth/oidc.ts");

function loadOidcRules(diagnostics: Errors): OidcAuthModule | undefined {
  // Load the OIDC owner lazily so a plain checkout without node_modules still runs
  // non-OIDC preflight checks (oidc.ts imports better-auth/oauth2).
  try {
    return createRequire(import.meta.url)("../apps/controller/src/auth/oidc.ts") as OidcAuthModule;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND" &&
      (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
    ) {
      throw error;
    }
    diagnostics.errors.push(
      "OIDC sign-in validation needs installed dependencies: run pnpm install first.",
    );
    return undefined;
  }
}

const singleProviderOidcFields = [
  "enrollment",
  "issuer",
  "authorizationUrl",
  "tokenUrl",
  "jwksUrl",
  "secretName",
  "clientIdKey",
  "clientSecretKey",
  "tokenAuth",
  "displayName",
];
const oidcProviderFields = [...singleProviderOidcFields, "legacyCallback"];

function renderOidcProvider(
  source: InputRecord,
  path: FieldPath,
  options: { key?: string; displayNamePattern: RegExp },
  diagnostics: Errors,
): { values: OidcProviderValues; buttonLabel: string } {
  const credentials = signInCredentials(source, path, diagnostics, options.key !== undefined);
  const issuer = asString(source, [...path, "issuer"], diagnostics, {
    validate: (value) => oidcEndpointHost(value, { issuer: true }) !== undefined,
    description:
      "an https URL on port 443 with a DNS host name and no query or fragment, written without a port",
  });
  const authorizationUrl = asString(
    source,
    [...path, "authorizationUrl"],
    diagnostics,
    oidcEndpointRule,
  );
  const tokenUrl = asString(source, [...path, "tokenUrl"], diagnostics, oidcEndpointRule);
  const jwksUrl = asString(source, [...path, "jwksUrl"], diagnostics, oidcEndpointRule);
  const tokenAuth = optionalString(source, [...path, "tokenAuth"], diagnostics, {
    validate: (value) => ["client_secret_post", "client_secret_basic"].includes(value),
    description: "client_secret_post or client_secret_basic",
  });
  let displayName: string | undefined;
  let buttonLabel: string;
  if (options.key !== undefined) {
    if (source.displayName === undefined) {
      buttonLabel = options.key;
    } else {
      displayName = optionalString(source, [...path, "displayName"], diagnostics, {
        validate: (value) => options.displayNamePattern.test(value.trim()),
        description: "1 to 40 printable characters",
      });
      buttonLabel = displayName !== undefined ? displayName.trim() : "";
    }
  } else {
    const rawDisplayName = source.displayName;
    if (rawDisplayName === undefined) {
      buttonLabel = "single sign-on";
    } else if (typeof rawDisplayName !== "string") {
      diagnostics.errors.push(
        `${path.join(".")}.displayName must be 1 to 40 printable characters.`,
      );
      buttonLabel = "single sign-on";
    } else {
      const trimmed = rawDisplayName.trim();
      if (trimmed.length > 0 && !options.displayNamePattern.test(trimmed)) {
        diagnostics.errors.push(
          `${path.join(".")}.displayName must be 1 to 40 printable characters.`,
        );
      }
      if (rawDisplayName.length > 0) {
        displayName = rawDisplayName;
      }
      buttonLabel = trimmed.length > 0 ? trimmed : "single sign-on";
    }
  }
  let enrollment: OidcEnrollmentValues | undefined;
  if (source.enrollment !== undefined) {
    try {
      const policy = oidcEnrollmentPolicy(source.enrollment);
      enrollment = {
        ...policy,
        // The resolved disabled policy has no Role; omit the internal null so
        // the rendered operator input still passes the same configuration parser.
        createAccount: policy.createAccount.enabled
          ? policy.createAccount
          : { enabled: false, requireVerifiedEmail: policy.createAccount.requireVerifiedEmail },
      };
    } catch (error) {
      diagnostics.errors.push(`${path.join(".")}.enrollment: ${(error as Error).message}`);
    }
  }
  return {
    values: {
      ...credentials,
      issuer,
      authorizationUrl,
      tokenUrl,
      jwksUrl,
      ...(tokenAuth === undefined ? {} : { tokenAuth }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(enrollment === undefined ? {} : { enrollment }),
    },
    buttonLabel,
  };
}

function renderOidc(source: InputRecord, hasGoogle: boolean, diagnostics: Errors): SignInValues {
  const rules = loadOidcRules(diagnostics);
  if (rules === undefined) {
    return { enabled: true };
  }
  const {
    MAX_OIDC_PROVIDERS,
    OIDC_PROVIDER_KEY_PATTERN,
    OIDC_DISPLAY_NAME_PATTERN,
    oidcDisplayNamesMatch,
  } = rules;
  const seenLabels: string[] = hasGoogle ? ["Google"] : [];
  const checkLabel = (path: string, buttonLabel: string) => {
    const existing = seenLabels.find((label) => oidcDisplayNamesMatch(buttonLabel, label));
    if (existing !== undefined) {
      diagnostics.errors.push(
        `${path} display label ${JSON.stringify(buttonLabel)} conflicts with another configured sign-in provider label ${JSON.stringify(existing)}.`,
      );
    } else {
      seenLabels.push(buttonLabel);
    }
  };
  if (source.providers === undefined) {
    const { values, buttonLabel } = renderOidcProvider(
      source,
      ["controlPlane", "oidc"],
      { displayNamePattern: OIDC_DISPLAY_NAME_PATTERN },
      diagnostics,
    );
    checkLabel("controlPlane.oidc", buttonLabel);
    return { enabled: true, ...values };
  }
  for (const field of singleProviderOidcFields) {
    if (source[field] !== undefined) {
      diagnostics.errors.push(
        `controlPlane.oidc.${field} cannot be combined with controlPlane.oidc.providers.`,
      );
    }
  }
  const rawProviders = record(source.providers, "controlPlane.oidc.providers", diagnostics);
  const providerKeys = Object.keys(rawProviders).sort();
  if (
    typeof source.providers === "object" &&
    source.providers !== null &&
    !Array.isArray(source.providers) &&
    (providerKeys.length === 0 || providerKeys.length > MAX_OIDC_PROVIDERS)
  ) {
    diagnostics.errors.push(
      `controlPlane.oidc.providers must define 1 to ${MAX_OIDC_PROVIDERS} providers.`,
    );
  }
  const providers: Record<string, OidcProviderValues> = {};
  let legacyCallbackKey: string | undefined;
  for (const key of providerKeys) {
    const providerPath: FieldPath = ["controlPlane", "oidc", "providers", key];
    const providerLabel = providerPath.join(".");
    if (!OIDC_PROVIDER_KEY_PATTERN.test(key)) {
      diagnostics.errors.push(
        `${providerLabel} key must match ${OIDC_PROVIDER_KEY_PATTERN.source}.`,
      );
    }
    const providerSource = record(rawProviders[key], providerLabel, diagnostics);
    closed(providerSource, providerLabel, oidcProviderFields, diagnostics);
    const { values, buttonLabel } = renderOidcProvider(
      providerSource,
      providerPath,
      { key, displayNamePattern: OIDC_DISPLAY_NAME_PATTERN },
      diagnostics,
    );
    if (providerSource.legacyCallback !== undefined) {
      const legacyCallback = asBoolean(
        providerSource,
        [...providerPath, "legacyCallback"],
        diagnostics,
      );
      if (legacyCallback) {
        if (legacyCallbackKey !== undefined) {
          diagnostics.errors.push(
            `at most one provider in controlPlane.oidc.providers may set legacyCallback: true (set on both ${legacyCallbackKey} and ${key}).`,
          );
        } else {
          legacyCallbackKey = key;
        }
        values.legacyCallback = true;
      }
    }
    if (buttonLabel.length > 0) {
      checkLabel(providerLabel, buttonLabel);
    }
    providers[key] = values;
  }
  return { enabled: true, providers };
}

// Mirrors the chart's auth.google/auth.oidc checks. Activation is one-way, so every
// profile rerender after activation must keep rendering these values.
function renderExternalSignIn(
  controlPlane: InputRecord,
  google: InputRecord,
  oidc: InputRecord,
  authBaseUrl: string,
  diagnostics: Errors,
) {
  // The scheme as URL parsing reads it, like the API: HTTPS:// and surrounding spaces pass.
  if (!URL.canParse(authBaseUrl) || new URL(authBaseUrl).protocol !== "https:") {
    diagnostics.errors.push("controlPlane.authBaseUrl must use HTTPS with external sign-in.");
  }
  let recoveryUserId;
  if (controlPlane.recoveryUserId === undefined) {
    diagnostics.errors.push(
      "controlPlane.recoveryUserId is required with controlPlane.google or controlPlane.oidc.",
    );
  } else {
    recoveryUserId = asString(controlPlane, ["controlPlane", "recoveryUserId"], diagnostics, {
      pattern: recoveryUserIdPattern,
      description: "the existing local password administrator's user ID",
    });
  }
  const passwordSignIn = optionalString(
    controlPlane,
    ["controlPlane", "passwordSignIn"],
    diagnostics,
    {
      validate: (value) => passwordSignInPolicies.includes(value),
      description: passwordSignInPolicies.join(" or "),
    },
  );
  return {
    recoveryUserId,
    ...(passwordSignIn === undefined ? {} : { passwordSignIn }),
    ...(controlPlane.google === undefined ? {} : { google: renderGoogle(google, diagnostics) }),
    ...(controlPlane.oidc === undefined
      ? {}
      : { oidc: renderOidc(oidc, controlPlane.google !== undefined, diagnostics) }),
  };
}

function renderTrustedProxy(source: InputRecord, diagnostics: Errors) {
  const path: FieldPath = ["controlPlane", "trustedProxy"];
  const preset = asString(source, [...path, "preset"], diagnostics, {
    validate: (value) => trustedProxyPresets.includes(value),
    description: trustedProxyPresets.join(", or "),
  });
  const cidrs = stringArray(source, [...path, "cidrs"], diagnostics, {
    validate: isCidr,
    description:
      "an IPv4 or IPv6 CIDR with a nonzero prefix, no zone ID, a prefix of 1 through 32 for an IPv4-mapped address, and not covering every IPv4 address",
  });
  // Like the chart, which lowercases the header before its checks and before it sets
  // OCC_AUTH_CLIENT_IP_HEADER: X-Forwarded-For is x-forwarded-for.
  const clientAddressHeader = optionalString(
    source,
    [...path, "clientAddressHeader"],
    diagnostics,
    {
      validate: (value) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.toLowerCase()),
      description: "a single HTTP header name of at most 64 characters",
    },
  )?.toLowerCase();
  // Same list and order as the chart's api.trustedProxy.clientAddressHeader refusal.
  const refusedClientAddressHeaders = [
    "x-occ-client-ip",
    "cookie",
    "forwarded",
    "authorization",
    "host",
    "origin",
    "x-api-key",
  ];
  if (refusedClientAddressHeaders.includes(clientAddressHeader!)) {
    diagnostics.errors.push(
      `controlPlane.trustedProxy.clientAddressHeader cannot be ${clientAddressHeader}; use a header that carries plain client addresses, such as x-forwarded-for or x-real-ip.`,
    );
  }
  if (preset === "generic" && clientAddressHeader === undefined) {
    diagnostics.errors.push(
      "controlPlane.trustedProxy.clientAddressHeader is required for the generic preset.",
    );
  }
  if (
    preset !== "generic" &&
    clientAddressHeader !== undefined &&
    clientAddressHeader !== "x-forwarded-for"
  ) {
    diagnostics.errors.push(
      `controlPlane.trustedProxy preset ${preset} reads x-forwarded-for; use the generic preset for ${clientAddressHeader}.`,
    );
  }
  return {
    preset,
    cidrs,
    ...(clientAddressHeader === undefined ? {} : { clientAddressHeader }),
  };
}

function section(source: InputRecord, key: string, diagnostics: Errors, required = true) {
  const value = source[key];
  if (value === undefined) {
    if (required) {
      diagnostics.errors.push(`${key} is required.`);
    }
    return {};
  }
  return record(value, key, diagnostics);
}

// YAML has no escape for a lone UTF-16 surrogate, so Helm cannot parse a values.yaml that
// carries one and no consumer accepts it.
function wellFormedText(value: unknown, path: string, diagnostics: Errors) {
  if (typeof value === "string") {
    if (!value.isWellFormed()) {
      diagnostics.errors.push(`${path} must be well-formed Unicode text.`);
    }
  } else if (Array.isArray(value)) {
    (value as unknown[]).forEach((entry, index) =>
      wellFormedText(entry, `${path}[${index}]`, diagnostics),
    );
  } else if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value as InputRecord)) {
      const keyPath = path === "" ? key : `${path}.${key}`;
      if (!key.isWellFormed()) {
        diagnostics.errors.push(`${path || "input"} keys must be well-formed Unicode text.`);
      }
      wellFormedText(entry, keyPath, diagnostics);
    }
  }
}

function buildInput(rawInput: unknown, diagnostics: Errors, profile: string) {
  wellFormedText(rawInput, "", diagnostics);
  const input = record(rawInput, "input", diagnostics);
  const isStockBox = profile === "stock-box";
  closed(
    input,
    "input",
    isStockBox
      ? [
          "controlPlane",
          "runtime",
          "channels",
          "stockBox",
          "presets",
          "sandboxNetworkPolicyDefaults",
        ]
      : [
          "controlPlane",
          "runtime",
          "channels",
          "codex",
          "repository",
          "publicGithubRead",
          "presets",
        ],
    diagnostics,
  );
  const stockBox = isStockBox ? section(input, "stockBox", diagnostics) : undefined;
  const controlPlane = section(input, "controlPlane", diagnostics);
  const runtime = section(input, "runtime", diagnostics);
  const channels = section(input, "channels", diagnostics, false);
  const codex = section(input, "codex", diagnostics, false);
  const repository = section(input, "repository", diagnostics, false);
  const publicGithubRead = section(input, "publicGithubRead", diagnostics, false);
  closed(
    publicGithubRead,
    "publicGithubRead",
    ["enabled", "clusterIP", "upstreamCidrs"],
    diagnostics,
  );
  const presets = section(input, "presets", diagnostics, false);
  closed(
    presets,
    "presets",
    isStockBox ? ["includeDefaults"] : ["includeDefaults", "files"],
    diagnostics,
  );
  closed(
    controlPlane,
    "controlPlane",
    [
      "releaseName",
      "namespace",
      "clusterName",
      "controllerImage",
      "authBaseUrl",
      "adminEmail",
      "bootstrapCredentialsSecretName",
      "apiClients",
      "databaseCidrs",
      "clusterCidrs",
      "clusterPort",
      "dns",
      "gatewayClassName",
      "gatewayApiKeySecretName",
      "agentNativeAdminDomain",
      "agentNativeAdminSessionMode",
      "gatewayTrustedProxyCidrs",
      "pluginStatusProxySourceCidrs",
      "nodeSelector",
      "envoyNamespace",
      "metrics",
      "databaseCa",
      "loggingCollector",
      "observabilityUrl",
      "recoveryUserId",
      "passwordSignIn",
      "google",
      "oidc",
      "trustedProxy",
    ],
    diagnostics,
  );
  closed(
    runtime,
    "runtime",
    [
      "image",
      "gatewayStorageClassName",
      "nodeSelector",
      "gatewayNodeSelector",
      "transportSecretPrefix",
      ...(isStockBox ? [] : ["codexSeccompProfile", "modelProvider"]),
    ],
    diagnostics,
  );
  closed(
    channels,
    "channels",
    isStockBox
      ? ["managedEgress"]
      : ["managedEgress", "excludedCidrs", "upstreamProxies", "proxyTrust"],
    diagnostics,
  );
  closed(codex, "codex", ["managedServiceAccounts"], diagnostics);
  closed(
    repository,
    "repository",
    [
      "enabled",
      "authority",
      "preparedCustodySecretName",
      "image",
      "backendId",
      "registryConfigMapName",
      "serviceConfigSecretName",
      "appKeySecretName",
      "tlsSecretName",
      "publicCaSecretName",
      "serviceName",
    ],
    diagnostics,
  );

  const dns = section(controlPlane, "dns", diagnostics);
  closed(dns, "controlPlane.dns", ["namespace", "podLabels"], diagnostics);
  const metrics = section(controlPlane, "metrics", diagnostics, false);
  closed(
    metrics,
    "controlPlane.metrics",
    ["scraperNamespaceLabels", "scraperPodLabels"],
    diagnostics,
  );
  const databaseCa = section(controlPlane, "databaseCa", diagnostics, false);
  closed(databaseCa, "controlPlane.databaseCa", ["secretName", "key", "mountPath"], diagnostics);
  const loggingCollector = section(controlPlane, "loggingCollector", diagnostics, false);
  closed(loggingCollector, "controlPlane.loggingCollector", ["enabled", "exporter"], diagnostics);
  if (controlPlane.github !== undefined) {
    diagnostics.errors.push(
      "controlPlane.github was removed; use controlPlane.oidc.enrollment. See docs/guides/deploy/oidc-upgrade.md.",
    );
  }
  const google = section(controlPlane, "google", diagnostics, false);
  closed(
    google,
    "controlPlane.google",
    ["secretName", "clientIdKey", "clientSecretKey", "allowedDomains"],
    diagnostics,
  );
  const oidc = section(controlPlane, "oidc", diagnostics, false);
  closed(oidc, "controlPlane.oidc", [...singleProviderOidcFields, "providers"], diagnostics);
  const trustedProxy = section(controlPlane, "trustedProxy", diagnostics, false);
  closed(
    trustedProxy,
    "controlPlane.trustedProxy",
    ["preset", "cidrs", "clientAddressHeader"],
    diagnostics,
  );
  const managedServiceAccounts = section(codex, "managedServiceAccounts", diagnostics, false);
  closed(
    managedServiceAccounts,
    "codex.managedServiceAccounts",
    ["workspaceId", "adminSecretName", "adminSecretKey", "credentialTtlSeconds"],
    diagnostics,
  );

  return {
    stockBox,
    sandboxNetworkPolicyDefaults: input.sandboxNetworkPolicyDefaults,
    controlPlane,
    runtime,
    channels,
    codex,
    repository,
    publicGithubRead,
    dns,
    metrics,
    databaseCa,
    loggingCollector,
    managedServiceAccounts,
    presets,
    google,
    oidc,
    trustedProxy,
  };
}

// The installation, database and auth Secrets the profile leaves at the chart defaults, and
// the default sign-in Secret of each provider.
const chartSecrets = {
  installation: "occ-installation-startup",
  database: "occ-database",
  auth: "occ-auth",
};
const signInSecretDefaults = {
  google: "occ-google-login",
  oidc: "occ-oidc-login",
};
// The profile leaves private TLS to Helm. Reserve both generated Secret names
// so a credential cannot overwrite the leaf certificate or its root CA.
function chartGatewaySecretNames(releaseName: string, namespace: string) {
  const gatewayName = `${releaseName}-agent-gateways`.slice(0, 63).replace(/-$/, "");
  const routeLabel = sha256Hex(`${namespace}/${gatewayName}`).slice(0, 12);
  return {
    tls: `${gatewayName}-tls`.slice(0, 63).replace(/-$/, ""),
    root: `occ-gateway-${routeLabel}-root`,
  };
}
// The chart's dedicated-Secret rule (openclaw.validate), in the chart's order: each Secret the
// profile names must differ from the chart's own and generated Secrets and from every Secret
// listed before it. cert-manager writes the generated Gateway Secrets, and Envoy Gateway accepts
// every entry of the gateway API key Secret as a client key (findings 1044, 1046, 1048). The
// enabled log collector's config and exporter Secrets stay at the chart defaults (finding 1054).
// The public CA settings may share one Secret with each other, as the chart allows (finding 1059).
const chartCollectorSecretNames = ["occ-otel-collector-config", "occ-otel-collector-exporter"];
function dedicatedSecrets(
  values: ProfileValues,
  releaseName: string,
  namespace: string,
  diagnostics: Errors,
) {
  const generated = chartGatewaySecretNames(releaseName, namespace);
  const holders = new Map<string, string>([
    ...Object.entries(chartSecrets).map(
      ([role, name]) => [name, `${name} is also the chart's ${role} Secret`] as const,
    ),
    [generated.tls, `the chart generates ${generated.tls} for the Gateway TLS certificate`],
    [generated.root, `the chart generates ${generated.root} for the Gateway root CA`],
    ...(values.logging.collector.enabled ? chartCollectorSecretNames : []).map(
      (name) => [name, `the chart's log collector uses ${name}`] as const,
    ),
  ]);
  const { auth, backend, channelEgress, repositoryCredentials: repository } = values;
  const fields: [field: string, name: string | undefined, group?: "ca"][] = [
    ["controlPlane.bootstrapCredentialsSecretName", values.bootstrap.credentials.secretName],
  ];
  if (backend?.chatgpt?.enabled) {
    fields.push(["codex.managedServiceAccounts.adminSecretName", backend.chatgpt.secretName]);
  }
  fields.push(["controlPlane.databaseCa.secretName", values.database.caSecretName, "ca"]);
  // The Worker can read the entire proxy CA Secret in Envoy's namespace.
  if (channelEgress?.enabled && channelEgress.envoyNamespace === namespace) {
    fields.push(["channels.proxyTrust.caSecretName", channelEgress.proxyTrust?.caSecretName, "ca"]);
  }
  fields.push([
    "controlPlane.gatewayApiKeySecretName",
    values.gatewayRouting.private.apiKeySecretName,
  ]);
  if (auth.google) {
    fields.push([
      "controlPlane.google.secretName",
      auth.google.secretName ?? signInSecretDefaults.google,
    ]);
  }
  if (auth.oidc?.providers) {
    for (const [key, provider] of Object.entries(auth.oidc.providers)) {
      fields.push([`controlPlane.oidc.providers.${key}.secretName`, provider.secretName]);
    }
  } else if (auth.oidc) {
    fields.push([
      "controlPlane.oidc.secretName",
      auth.oidc.secretName ?? signInSecretDefaults.oidc,
    ]);
  }
  if (repository.enabled) {
    for (const key of [
      "serviceConfigSecretName",
      "appKeySecretName",
      "preparedCustodySecretName",
      "tlsSecretName",
    ] as const) {
      fields.push([`repository.${key}`, repository[key]]);
    }
    fields.push(["repository.publicCaSecretName", repository.publicCaSecretName, "ca"]);
  }
  const groups = new Map<string, "ca" | undefined>();
  for (const [field, name, group] of fields) {
    if (!name) {
      continue;
    }
    const holder = holders.get(name);
    if (holder === undefined) {
      holders.set(name, `${name} is also ${field}`);
      groups.set(name, group);
    } else if (group === undefined || groups.get(name) !== group) {
      diagnostics.errors.push(`${field} must name a dedicated Secret; ${holder}.`);
    }
  }
}

// The chart's collector egress (logging.collector.exporter): one approved exporter or proxy
// IPv4 host as a /32, or paired in-cluster selectors, and an optional TCP port (the chart
// defaults to 443). The chart refuses an enabled collector without one (finding 1047).
function collectorExporter(loggingCollector: InputRecord, enabled: boolean, diagnostics: Errors) {
  const path: FieldPath = ["controlPlane", "loggingCollector", "exporter"];
  if (loggingCollector.exporter === undefined) {
    if (enabled) {
      diagnostics.errors.push(
        `${path.join(".")} is required with enabled: true; set cidr to the one approved exporter or proxy IPv4 host as a /32, or namespaceLabels and podLabels for an in-cluster exporter.`,
      );
    }
    return undefined;
  }
  const exporter = loggingCollector.exporter;
  if (typeof exporter !== "object" || exporter === null || Array.isArray(exporter)) {
    diagnostics.errors.push(`${path.join(".")} must be an object.`);
    return undefined;
  }
  const exporterRecord = exporter as InputRecord;
  closed(
    exporterRecord,
    path.join("."),
    ["cidr", "port", "namespaceLabels", "podLabels"],
    diagnostics,
  );
  if (!enabled) {
    diagnostics.errors.push(
      `${path.join(".")} requires controlPlane.loggingCollector.enabled: true.`,
    );
  }
  const rendered: CollectorExporter = {};
  const cidr = optionalString(exporterRecord, [...path, "cidr"], diagnostics, {
    validate: (value) => isIpv4Cidr(value, 32),
    description: "one approved exporter or proxy IPv4 host with /32, such as 203.0.113.10/32",
  });
  const selectors =
    exporterRecord.namespaceLabels !== undefined || exporterRecord.podLabels !== undefined;
  if (selectors) {
    if (exporterRecord.namespaceLabels === undefined || exporterRecord.podLabels === undefined) {
      diagnostics.errors.push(`${path.join(".")} requires both namespaceLabels and podLabels.`);
    } else {
      rendered.namespaceLabels = peerSelector(
        exporterRecord,
        [...path, "namespaceLabels"],
        diagnostics,
      );
      rendered.podLabels = peerSelector(exporterRecord, [...path, "podLabels"], diagnostics);
    }
  }
  if (cidr !== undefined && selectors) {
    diagnostics.errors.push(
      `${path.join(".")} requires either cidr or namespaceLabels and podLabels, not both.`,
    );
  } else if (cidr === undefined && !selectors) {
    diagnostics.errors.push(`${path.join(".")} requires cidr or namespaceLabels and podLabels.`);
  }
  if (cidr !== undefined) {
    rendered.cidr = cidr;
  }
  const port = optionalPositiveInteger(exporterRecord, [...path, "port"], diagnostics, {
    max: 65535,
  });
  if (port !== undefined) {
    rendered.port = port;
  }
  return rendered;
}

// The renderer must run before workspace packages are installed. Keep the
// managed name calculation in step with Kubernetes Compute's managedNamespaceName,
// UUIDv4 for NamespaceId, and lowercase 8-4-4-4-12 hex UUID for Kubernetes UIDs.
const stockNamespaceUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const stockKubeUid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
interface StockTenantAdmission {
  namespaceId: string;
  namespaceName: string;
  namespaceUid: string;
  policyVersion: "v1.36";
}

function configureStockBox(
  stock: InputRecord,
  values: ProfileValues,
  installation: RenderedInstallation,
  releaseName: string,
  namespace: string,
  diagnostics: Diagnostics,
) {
  const compute = installation.drivers.compute.configuration;
  const phase = stock.phase;
  const common = ["phase", "companionImage", "policyVersion", "credentialDelivery", "github"];
  if (phase !== "bootstrap" && phase !== "bound") {
    diagnostics.errors.push("stockBox.phase must be bootstrap or bound.");
  } else {
    closed(
      stock,
      "stockBox",
      [
        ...common,
        ...(phase === "bound"
          ? ["namespaceId", "namespaceName", "namespaceUid"]
          : ["bootstrapNamespace"]),
      ],
      diagnostics,
    );
  }
  const delivery = optionalString(stock, ["stockBox", "credentialDelivery"], diagnostics, {
    validate: (mode) => mode === "dedicated-key" || mode === "managed",
    description: "dedicated-key or managed",
  });
  const github = optionalString(stock, ["stockBox", "github"], diagnostics, {
    validate: (mode) => mode === "git" || mode === "git-and-api",
    description: "git or git-and-api",
  });
  if (github && delivery !== "managed") {
    diagnostics.errors.push("stockBox.github requires stockBox.credentialDelivery: managed.");
  }
  if (stock.policyVersion !== "v1.36") {
    diagnostics.errors.push("stockBox.policyVersion must be v1.36.");
  }
  const companionImage = asString(stock, ["stockBox", "companionImage"], diagnostics, {
    validate: pullableImageReference,
    description: "an immutable image reference with a SHA-256 digest",
  });
  if (
    companionImage.includes("@") &&
    compute.images.gateway.includes("@") &&
    companionImage.split("@").at(-1) === compute.images.gateway.split("@").at(-1)
  ) {
    diagnostics.errors.push(
      "stockBox.companionImage must have a different digest from runtime.image.",
    );
  }

  const selector = compute.runtime.nodeSelector;
  const arch = selector["kubernetes.io/arch"];
  if ((arch !== "arm64" && arch !== "amd64") || selector["kubernetes.io/os"] !== "linux") {
    diagnostics.errors.push(
      "runtime.nodeSelector must select kubernetes.io/os linux and kubernetes.io/arch arm64 or amd64.",
    );
  }
  // Require the selector to identify a qualified pool. Only the operator
  // can verify that NodeRestriction is active and the nodes are qualified.
  if (
    !Object.keys(selector).some((key) => {
      const prefix = key.split("/")[0];
      return (
        key.includes("/") &&
        (prefix === "node-restriction.kubernetes.io" ||
          prefix?.endsWith(".node-restriction.kubernetes.io"))
      );
    }) ||
    Object.values(selector).some((value) => value === "")
  ) {
    diagnostics.errors.push(
      "runtime.nodeSelector requires a protected node-restriction.kubernetes.io pool label and nonempty values.",
    );
  }

  let target = "";
  if (phase === "bound") {
    const namespaceId = asString(stock, ["stockBox", "namespaceId"], diagnostics, {
      validate: (id) => id.startsWith("ns_") && stockNamespaceUuid.test(id.slice(3)),
      description: "an OCE Namespace ID (ns_ plus a lowercase UUIDv4)",
    });
    target = asString(stock, ["stockBox", "namespaceName"], diagnostics, namespaceRule);
    if (target !== `oce-${sha256Hex(namespaceId).slice(0, 15)}`) {
      diagnostics.errors.push(
        "stockBox.namespaceName must match the managed name for stockBox.namespaceId.",
      );
    }
    const namespaceUid = asString(stock, ["stockBox", "namespaceUid"], diagnostics, {
      pattern: stockKubeUid,
      description: "the live Kubernetes namespace UID (lowercase UUID)",
    });
    compute.stockTenantAdmission = {
      namespaceId,
      namespaceName: target,
      namespaceUid,
      policyVersion: "v1.36",
    };
  } else if (phase === "bootstrap") {
    target = asString(stock, ["stockBox", "bootstrapNamespace"], diagnostics, namespaceRule);
    if (!target.startsWith("stock-box-unused-")) {
      diagnostics.errors.push(
        "stockBox.bootstrapNamespace must start with stock-box-unused- and name an unused namespace.",
      );
    }
  }
  if (
    target &&
    [namespace, values.gatewayRouting.envoyNamespace, values.dns.namespace].includes(target)
  ) {
    diagnostics.errors.push("stockBox must not target the control-plane, Envoy or DNS namespace.");
  }

  values.strandsBox = { workerReadiness: true };
  compute.images.agent = companionImage;
  compute.network.providerHarness = { mode: "namespace", port: 18790 };
  compute.servicePrincipalCredentials = { mode: "disabled" };
  compute.runtime.modelProvider = {
    protocol: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    supportsStandaloneWebSearch: false,
  };
  const endpoints = [{ host: "api.openai.com", ports: [443] }];
  if (github) {
    endpoints.push({ host: "github.com", ports: [443] });
    if (github === "git-and-api") {
      endpoints.push({ host: "api.github.com", ports: [443] });
    }
    installation.backend.push({
      id: "github-primary",
      type: "github",
      configuration: {},
      drivers: { repo: REPOSITORY_DRIVER_ID },
    });
    installation.repository = {
      id: REPOSITORY_DRIVER_ID,
      configuration: { sessionDurationSeconds: 600 },
    };
    diagnostics.prerequisites.push(
      "For private access, register the GitHub App in Console, approve repositories and assign Agent access. Unless sandboxNetworkPolicyDefaults is [], new revisions also allow public Git reads.",
    );
    if (github === "git-and-api") {
      diagnostics.warnings.push(
        "The GitHub API permits public metadata reads for selected repositories, even with sandboxNetworkPolicyDefaults: [].",
      );
    }
  }
  installation.drivers.sandbox = {
    id: "strands-box-sandbox",
    configuration: {
      kubernetes: {
        stockLauncher: { namespace: target },
        seccompProfile: "oce-strands-box-v0.3.1.json",
        nodeSelector: selector,
        controlPlanePeer: {
          namespace,
          podLabels: {
            "app.kubernetes.io/name": "openclaw-enterprise",
            "app.kubernetes.io/instance": releaseName,
            "app.kubernetes.io/component": "worker",
          },
        },
      },
      policy: { network: { endpoints } },
    },
  };
  if (delivery === "managed") {
    installation.drivers.credential_proxy = {
      id: installation.drivers.sandbox.id,
      implementation: "strands-box",
    };
  }

  diagnostics.warnings.push(
    "File validation only. Do not deploy an Agent or deliver credentials until the operator verifies the live tenant and admission protections.",
  );
  diagnostics.prerequisites.push(
    "Verify Kubernetes 1.36, a single cluster, a qualified protected Linux node pool, stock Box node profiles and the companion built from the selected Gateway digest.",
    "Block launches and material delivery. Verify no RuntimeClass exemption and no alternate writers. Keep the independent freeze and all effective protections on any failure or unknown outcome.",
  );
  if (phase === "bootstrap") {
    diagnostics.prerequisites.push(
      `Verify ${target} is absent. Never create or register it. Keep managed tenants Restricted.`,
    );
    diagnostics.nextSteps.push(
      `Prepare ${namespace}/occ-installation-startup from installation.yaml and the database, auth and routing Secrets. Leave the bootstrap Secret name unused for occ to create.`,
      `Run occ installation install --release ${releaseName} --chart deploy/helm/openclaw-enterprise --kube-namespace ${namespace} --values values.yaml --receipt <fresh-receipt-directory> with the reviewed kubeconfig and context.`,
      "Verify the Installation and images. Use occ namespace list to select the empty default Namespace created at bootstrap. Once its Restricted backing Namespace exists, grant the tenant API and Worker RoleBindings before waiting for ready.",
      "Record the OCE ID, backing name, live UID and Gateway membership. Render bound in a separate directory for the same release and images. Keep the tenant Restricted through guard installation.",
    );
  } else if (phase === "bound") {
    diagnostics.prerequisites.push(
      `Verify ${target} is the original empty managed tenant. Check the Installation, release, image digests and reviewed startup Secret transition, including any immutable Secret successor and chart reference.`,
    );
    diagnostics.nextSteps.push(
      "Follow docs/guides/deploy/strands-box-installation.md: verify the authenticated Installation ID, bind the startup Secret, and prepare offline with node scripts/prepare-stock-box-transition.ts --input /private/request.json --out-dir /private/NEW.",
      `Freeze competing writers, drain API and unbound Workers, settle managedFields ownership of all six PSA labels on ${target}, and pin enforce/audit/warn versions to v1.36 using atomic UID and resourceVersion JSON Patch tests.`,
      "While still Restricted, install and verify both the independently controlled reserve and primary guard sets on every serving API server (Pods, scheduling, and tenant lock) via trusted audit records.",
      "Have the pinned operator switch enforce alone to Baseline v1.36 (keeping audit and warn Restricted at v1.36), verify live stock admission and denials, and create successor-secret.json once.",
      `Run helm upgrade ${releaseName} deploy/helm/openclaw-enterprise --namespace ${namespace} --values /private/NEW/api-values.json --wait, verify the hook, mounted Secret bytes, and zero bound Workers, then run the second upgrade with worker-values.json.`,
      "To retire or recover, stop Agents, drain writers, restore enforce to Restricted with atomic UID/resourceVersion tests, prepare an unbind transition, and retire the tenant lock only after unbound verification.",
    );
  }
}

function buildRendered(
  profile: Profile,
  parsed: ReturnType<typeof buildInput>,
  diagnostics: Diagnostics,
) {
  const {
    controlPlane,
    runtime,
    channels,
    codex,
    repository,
    publicGithubRead,
    dns,
    metrics,
    databaseCa,
    loggingCollector,
    managedServiceAccounts,
    presets,
    google,
    oidc,
    trustedProxy,
  } = parsed;
  const releaseName = asString(controlPlane, ["controlPlane", "releaseName"], diagnostics, {
    validate: (value) => value.length <= 53 && dnsSubdomain.test(value),
    description: "a valid Helm release name of at most 53 characters",
  });
  const namespace = asString(
    controlPlane,
    ["controlPlane", "namespace"],
    diagnostics,
    namespaceRule,
  );
  // The bootstrap Job applies isName to installation.name, and the chart mirrors that rule.
  const clusterName = asString(controlPlane, ["controlPlane", "clusterName"], diagnostics, {
    validate: isName,
    description: NAME_RULE,
  });
  const controllerImage = asString(controlPlane, ["controlPlane", "controllerImage"], diagnostics, {
    validate: pullableImageReference,
    description: "an immutable image reference with a SHA-256 digest",
  });
  const runtimeImage = asString(runtime, ["runtime", "image"], diagnostics, {
    validate: pullableImageReference,
    description: "an immutable image reference with a SHA-256 digest",
  });
  const authBaseUrl = asString(controlPlane, ["controlPlane", "authBaseUrl"], diagnostics, {
    validate: httpOrigin,
    description: "an absolute HTTP(S) origin URL without a path, query, fragment, or user info",
  });
  const externalSignIn = controlPlane.google !== undefined || controlPlane.oidc !== undefined;
  const signIn: ExternalSignInValues = externalSignIn
    ? renderExternalSignIn(controlPlane, google, oidc, authBaseUrl, diagnostics)
    : {};
  // Without a trusted proxy the API sees the ingress as every browser's address. Existing
  // source-preserving setups (such as an NLB) stay valid, so this warns rather than fails
  // (see openclaw.trustedProxy.notice in the chart for why that was re-checked).
  if (controlPlane.trustedProxy === undefined) {
    diagnostics.warnings.push(
      externalSignIn
        ? "controlPlane.trustedProxy is not set: failed password sign-ins are limited per email only, and external sign-in starts have no per-client limit, because every browser behind a proxy shares its address. Set it unless the API sees each client's own address. Behind an HTTP proxy, API calls fail with 403 until it is set."
        : "controlPlane.trustedProxy is not set: failed password sign-ins are limited per email only, with no per-client-address limit. Set it when a proxy fronts the API. Behind an HTTP proxy, API calls fail with 403 until it is set.",
    );
  }
  if (!externalSignIn && controlPlane.recoveryUserId !== undefined) {
    diagnostics.errors.push(
      "controlPlane.recoveryUserId requires controlPlane.google or controlPlane.oidc.",
    );
  }
  if (!externalSignIn && controlPlane.passwordSignIn !== undefined) {
    diagnostics.errors.push(
      "controlPlane.passwordSignIn requires controlPlane.google or controlPlane.oidc.",
    );
  }
  const sessionMode =
    optionalString(controlPlane, ["controlPlane", "agentNativeAdminSessionMode"], diagnostics, {
      validate: (value) => ["shared-cookie", "host-only-exchange"].includes(value),
      description: "shared-cookie or host-only-exchange",
    }) ?? "shared-cookie";
  const agentNativeAdminDomain = asString(
    controlPlane,
    ["controlPlane", "agentNativeAdminDomain"],
    diagnostics,
  );
  validateNativeAdminDomains(agentNativeAdminDomain, authBaseUrl, diagnostics);
  if (
    sessionMode === "host-only-exchange" &&
    (controlPlane.oidc === undefined || controlPlane.google !== undefined)
  ) {
    diagnostics.errors.push(
      "controlPlane.agentNativeAdminSessionMode host-only-exchange requires OIDC sign-in without Google.",
    );
  }
  if (controlPlane.google === undefined && agentNativeAdminDomain.length > 214) {
    diagnostics.errors.push(
      "controlPlane.agentNativeAdminDomain must not exceed 214 characters, leaving room for the Agent hostname prefix.",
    );
  }
  const agentNativeAdmin = {
    enabled: controlPlane.google === undefined,
    domain: agentNativeAdminDomain.toLowerCase(),
    ...(sessionMode === "host-only-exchange" ? { sessionMode } : {}),
  };
  const envoyNamespace =
    optionalString(controlPlane, ["controlPlane", "envoyNamespace"], diagnostics, namespaceRule) ??
    "envoy-gateway-system";
  const repositoryEnabled = asBoolean(repository, ["repository", "enabled"], diagnostics, false);
  const managedEgressEnabled = asBoolean(
    channels,
    ["channels", "managedEgress"],
    diagnostics,
    profile.name !== "stock-box",
  );
  if (profile.name === "stock-box" && managedEgressEnabled) {
    diagnostics.errors.push("channels.managedEgress must be disabled for stock-box.");
  }
  const exclusions = managedEgressEnabled
    ? (stringArray(channels, ["channels", "excludedCidrs"], diagnostics, {
        validate: isCidr,
        description: "a canonical installation network CIDR",
      }) as string[])
    : [];
  const upstreamProxies: ChannelUpstreamProxyEndpoint[] = [];
  if (channels.upstreamProxies !== undefined) {
    if (!Array.isArray(channels.upstreamProxies) || channels.upstreamProxies.length > 32) {
      diagnostics.errors.push("channels.upstreamProxies must contain at most 32 endpoints.");
    } else {
      for (const [index, raw] of channels.upstreamProxies.entries()) {
        const path = `channels.upstreamProxies[${index}]`;
        const endpoint = record(raw, path, diagnostics);
        closed(endpoint, path, ["url", "addresses"], diagnostics);
        let url = "";
        try {
          url = normalizeAgentNetworkProxy({ url: endpoint.url }).url;
        } catch {
          diagnostics.errors.push(
            `${path}.url must be an HTTP or HTTPS endpoint without credentials.`,
          );
        }
        const addresses = stringArray(
          endpoint,
          ["channels", `upstreamProxies[${index}]`, "addresses"],
          diagnostics,
          {
            validate: (value) => {
              const address = value.endsWith("/32") ? value.slice(0, -3) : "";
              return isIP(address) === 4 && !proxyAddressForbidden(address, exclusions);
            },
            description: "an approved IPv4 /32 outside metadata and cluster infrastructure ranges",
          },
        ) as string[];
        if (addresses.length > 16 || new Set(addresses).size !== addresses.length) {
          diagnostics.errors.push(
            `${path}.addresses must contain 1 to 16 unique IPv4 /32 addresses.`,
          );
        }
        if (upstreamProxies.some((entry) => entry.url === url)) {
          diagnostics.errors.push(`${path}.url must be unique.`);
        }
        upstreamProxies.push({ url, addresses });
      }
    }
  }
  let proxyTrust: ChannelEgressOptions["proxyTrust"];
  if (channels.proxyTrust !== undefined) {
    const trust = record(channels.proxyTrust, "channels.proxyTrust", diagnostics);
    closed(trust, "channels.proxyTrust", ["caSecretName", "caKey"], diagnostics);
    proxyTrust = {
      caSecretName: asString(
        trust,
        ["channels", "proxyTrust", "caSecretName"],
        diagnostics,
        namespaceRule,
      ),
      caKey: asString(trust, ["channels", "proxyTrust", "caKey"], diagnostics, {
        pattern: /^[-._A-Za-z0-9]+$/,
        description: "a Kubernetes Secret key",
      }),
    };
  }
  if (
    (!managedEgressEnabled || upstreamProxies.length === 0) &&
    (upstreamProxies.length > 0 || proxyTrust !== undefined)
  ) {
    diagnostics.errors.push(
      "Channel proxy inputs require managed egress and at least one upstream endpoint.",
    );
  }
  const channelEgress: ChannelEgressOptions | undefined = managedEgressEnabled
    ? {
        gatewayName: "openclaw-channel-egress",
        gatewayNamespace: namespace,
        envoyNamespace,
        serviceName: "openclaw-channel-egress",
        listenerPortStart: 10001,
        listenerPortEnd: 10062,
        occListenerPort: 10000,
        inspectionPort: 19004,
        excludedCidrs: exclusions,
        ...(upstreamProxies.length === 0 ? {} : { upstreamProxies }),
        ...(proxyTrust === undefined ? {} : { proxyTrust }),
      }
    : undefined;
  if (profile.name === "openclaw" && Object.keys(codex).length > 0) {
    diagnostics.errors.push("codex inputs are only consumed by the codex profile.");
  }
  for (const key of ["codexSeccompProfile"]) {
    if (profile.name === "openclaw" && runtime[key] !== undefined) {
      diagnostics.errors.push(`runtime.${key} is only consumed by the codex profile.`);
    }
  }
  if (!repositoryEnabled && Object.keys(repository).some((key) => key !== "enabled")) {
    diagnostics.errors.push(
      "repository fields other than enabled are only consumed when repository.enabled is true.",
    );
  }
  if (
    codex.managedServiceAccounts !== undefined &&
    Object.keys(managedServiceAccounts).length === 0
  ) {
    diagnostics.errors.push(
      "codex.managedServiceAccounts must include managed Backend inputs when supplied.",
    );
  }
  if ((metrics.scraperNamespaceLabels === undefined) !== (metrics.scraperPodLabels === undefined)) {
    diagnostics.errors.push(
      "controlPlane.metrics requires both scraperNamespaceLabels and scraperPodLabels, or neither.",
    );
  }

  const clusterPort = optionalPositiveInteger(
    controlPlane,
    ["controlPlane", "clusterPort"],
    diagnostics,
    { max: 65535 },
  );

  // Same rule the controller applies to Installation observability.url at startup, including
  // its refusal of any @ before the host (http://@host).
  // A rewritten IPv4 host gets its own sentence; other URL failures stay on the
  // absolute HTTP(S) message from optionalString.
  const rawObservabilityUrl = controlPlane.observabilityUrl;
  const parsedObservability =
    typeof rawObservabilityUrl === "string"
      ? parsedObservabilityUrl(rawObservabilityUrl)
      : undefined;
  const rewrittenObservabilityIpv4 =
    parsedObservability !== undefined &&
    !ipv4HostKept(rawObservabilityUrl as string, parsedObservability);
  // A tab or newline is deleted. A backslash before the query becomes a slash. A backslash
  // in the query does not change the host. Userinfo already has its own message, including
  // when a tab sits in `http:\t//@host`.
  const observabilityQueryAt =
    typeof rawObservabilityUrl === "string" ? rawObservabilityUrl.search(/[?#]/) : -1;
  const observabilityBeforeQuery =
    typeof rawObservabilityUrl === "string" && observabilityQueryAt !== -1
      ? rawObservabilityUrl.slice(0, observabilityQueryAt)
      : rawObservabilityUrl;
  const observabilityHostChars =
    typeof rawObservabilityUrl === "string" &&
    (/[\t\n\r]/.test(rawObservabilityUrl) || (observabilityBeforeQuery as string).includes("\\")) &&
    !writtenUserinfo(rawObservabilityUrl) &&
    !rewrittenObservabilityIpv4;
  const observabilityUrl =
    rewrittenObservabilityIpv4 || observabilityHostChars
      ? undefined
      : optionalString(controlPlane, ["controlPlane", "observabilityUrl"], diagnostics, {
          validate: observabilityDestination,
          description: "an absolute HTTP or HTTPS URL without credentials or a fragment",
        });
  if (rewrittenObservabilityIpv4) {
    diagnostics.errors.push(
      "controlPlane.observabilityUrl IPv4 host must be four decimal octets from 0 to 255 with no leading zeros; other spellings parse as a different address.",
    );
  }
  if (observabilityHostChars) {
    diagnostics.errors.push(
      "controlPlane.observabilityUrl must not contain a tab or newline, or a backslash before the query; the URL parser drops or rewrites them into a different host.",
    );
  }

  const collectorEnabled = asBoolean(
    loggingCollector,
    ["controlPlane", "loggingCollector", "enabled"],
    diagnostics,
    false,
  );
  const collectorExporterValues = collectorExporter(
    loggingCollector,
    collectorEnabled,
    diagnostics,
  );

  const values: ProfileValues = {
    images: {
      controller: controllerImage,
    },
    installation: {
      name: clusterName,
    },
    auth: {
      baseUrl: authBaseUrl,
      ...signIn,
    },
    agentNativeAdmin,
    bootstrap: {
      adminEmail: asString(controlPlane, ["controlPlane", "adminEmail"], diagnostics, {
        validate: administratorEmail,
        description: "a valid administrator email",
      }),
      credentials: {
        secretName: asString(
          controlPlane,
          ["controlPlane", "bootstrapCredentialsSecretName"],
          diagnostics,
          {
            validate: isKubernetesResourceName,
            description: "a precreated Secret name: a DNS subdomain of at most 253 characters",
          },
        ),
      },
    },
    database: {
      cidrs: stringArray(controlPlane, ["controlPlane", "databaseCidrs"], diagnostics, {
        validate: (value) => isIpv4Cidr(value, 32),
        description: "an IPv4 /32 CIDR",
      }),
      ...(Object.keys(databaseCa).length === 0
        ? {}
        : {
            caSecretName: asString(
              databaseCa,
              ["controlPlane", "databaseCa", "secretName"],
              diagnostics,
              resourceNameRule,
            ),
            caKey:
              optionalString(
                databaseCa,
                ["controlPlane", "databaseCa", "key"],
                diagnostics,
                secretKeyRule,
              ) ?? "ca.pem",
            caMountPath:
              optionalString(
                databaseCa,
                ["controlPlane", "databaseCa", "mountPath"],
                diagnostics,
              ) ?? "/etc/openclaw/database-ca",
          }),
    },
    api: {
      clients: clientSelectors(controlPlane, diagnostics),
      ...(controlPlane.trustedProxy === undefined
        ? {}
        : { trustedProxy: renderTrustedProxy(trustedProxy, diagnostics) }),
    },
    cluster: {
      cidrs: stringArray(controlPlane, ["controlPlane", "clusterCidrs"], diagnostics, {
        validate: (value) => isIpv4Cidr(value, 32),
        description: "an IPv4 /32 CIDR",
      }),
      ...(clusterPort === undefined ? {} : { port: clusterPort }),
    },
    controlPlane: {
      ...(controlPlane.nodeSelector === undefined
        ? {}
        : {
            nodeSelector: nodeSelector(controlPlane, ["controlPlane", "nodeSelector"], diagnostics),
          }),
    },
    dns: {
      namespace: asString(dns, ["controlPlane", "dns", "namespace"], diagnostics, namespaceRule),
      podLabels: peerSelector(dns, ["controlPlane", "dns", "podLabels"], diagnostics),
    },
    gatewayRouting: {
      enabled: true,
      gatewayClassName: asString(
        controlPlane,
        ["controlPlane", "gatewayClassName"],
        diagnostics,
        resourceNameRule,
      ),
      private: {
        apiKeySecretName: asString(
          controlPlane,
          ["controlPlane", "gatewayApiKeySecretName"],
          diagnostics,
          resourceNameRule,
        ),
      },
      envoyNamespace,
    },
    metrics: {
      enabled: true,
      ...(metrics.scraperNamespaceLabels === undefined
        ? {}
        : {
            scraperNamespaceLabels: peerSelector(
              metrics,
              ["controlPlane", "metrics", "scraperNamespaceLabels"],
              diagnostics,
            ),
          }),
      ...(metrics.scraperPodLabels === undefined
        ? {}
        : {
            scraperPodLabels: peerSelector(
              metrics,
              ["controlPlane", "metrics", "scraperPodLabels"],
              diagnostics,
            ),
          }),
    },
    logging: {
      collector: {
        enabled: collectorEnabled,
        ...(collectorExporterValues === undefined ? {} : { exporter: collectorExporterValues }),
      },
    },
    repositoryCredentials: {
      enabled: repositoryEnabled,
    },
    ...(channelEgress === undefined
      ? { channelEgress: { enabled: false } }
      : {
          channelEgress: {
            ...channelEgress,
            enabled: true,
            gatewayClassName: asString(
              controlPlane,
              ["controlPlane", "gatewayClassName"],
              diagnostics,
            ),
          },
        }),
  };

  const installation: RenderedInstallation = {
    occ: { cluster: clusterName },
    ...(observabilityUrl === undefined ? {} : { observability: { url: observabilityUrl } }),
    backend: [],
    presets: {
      includeDefaults: asBoolean(presets, ["presets", "includeDefaults"], diagnostics, true),
      ...(presets.files === undefined
        ? {}
        : { files: stringArray(presets, ["presets", "files"], diagnostics, { nonempty: false }) }),
    },
    drivers: {
      plugin: profile.installation.drivers.plugin,
      configuration: {
        id: "config-kubernetes",
        configuration: {
          authentication: { mode: "inCluster" },
        },
      },
      iam: {
        id: "native-iam",
        configuration: {},
      },
      compute: {
        id: "compute-kubernetes",
        configuration: {
          authentication: { mode: "inCluster" },
          images: {
            gateway: runtimeImage,
            agent: runtimeImage,
            requireImmutableDigest: true,
          },
          resources: {
            // Tenant runtimes may burst to four cores; 100m requests keep the
            // scheduling reservation unchanged. Memory requests cover measured
            // use between turns, so the scheduler places Agents by what they
            // actually hold; limits cover measured peaks.
            // Since the OpenClaw pin of #2982, an embedded Gateway holds 2.3-2.4 GiB
            // between turns and peaks at 2.5-2.8 GiB on its first turn, when
            // OpenClaw starts most of its worker threads (finding 2700); a
            // dedicated Codex Gateway serving native admin chat was OOM-killed
            // at 2Gi on its first coding turn.
            gateway: {
              requests: { cpu: "100m", memory: "2560Mi" },
              limits: { cpu: "4", memory: "4Gi" },
            },
            // A Codex Harness held 0.45-0.57 GiB between turns and peaked at
            // 1 GiB running a test suite and 1.9 GiB running tsc; lint, tsc and
            // tests together were OOM-killed at 2Gi, and the same turn reached a
            // 4Gi limit (memory.peak 4096 MiB, about 3.2 GiB anonymous) and
            // survived only by page-cache reclaim; the limit reserves no node
            // memory, so raising it leaves scheduling unchanged.
            agent: {
              requests: { cpu: "100m", memory: "768Mi" },
              limits: { cpu: "4", memory: "6Gi" },
            },
            namespace: {
              quota: { pods: "20" },
              containerDefaults: {
                requests: { cpu: "100m", memory: "128Mi" },
                limits: { cpu: "4", memory: "2Gi" },
              },
            },
          },
          network: {
            dns: {
              namespace: values.dns.namespace,
              podLabels: values.dns.podLabels,
            },
            gatewayPort: 8080,
            gatewayTrustedProxyCidrs: sourceCidrs(
              controlPlane,
              "gatewayTrustedProxyCidrs",
              diagnostics,
            ),
            pluginStatusProxySourceCidrs: sourceCidrs(
              controlPlane,
              "pluginStatusProxySourceCidrs",
              diagnostics,
              { warnWide: true },
            ),
          },
          servicePrincipalCredentials: {
            mode: "projectedServiceAccountToken",
            audience: "openclaw-enterprise",
            expirationSeconds: 900,
          },
          runtime: {
            gatewayStorageClassName: asString(
              runtime,
              ["runtime", "gatewayStorageClassName"],
              diagnostics,
              resourceNameRule,
            ),
            nodeSelector: nodeSelector(runtime, ["runtime", "nodeSelector"], diagnostics),
            gatewayNodeSelector: nodeSelector(
              runtime,
              ["runtime", "gatewayNodeSelector"],
              diagnostics,
            ),
            transportSecretPrefix: asString(
              runtime,
              ["runtime", "transportSecretPrefix"],
              diagnostics,
              {
                validate: (value) =>
                  value.length + 13 <= 253 && dnsSubdomain.test(`${value}-${"a".repeat(12)}`),
                description:
                  "a prefix producing a DNS-safe Secret name of at most 253 characters with its 12-character suffix",
              },
            ),
            ...(runtime.modelProvider === undefined
              ? {}
              : { modelProvider: sharedModelProvider(runtime, diagnostics) }),
            ...(profile.name === "codex"
              ? {
                  codexSeccompProfile: asString(
                    runtime,
                    ["runtime", "codexSeccompProfile"],
                    diagnostics,
                    {
                      validate: isCodexSeccompProfile,
                      description:
                        "a relative localhost profile path without traversal or unconfined mode",
                    },
                  ),
                }
              : {}),
            ...(channelEgress === undefined ? {} : { channelEgress }),
          },
        },
      },
      secret: {
        id: "secret-kubernetes",
        configuration: {
          authentication: { mode: "inCluster" },
        },
      },
      token_service: { id: "occ", configuration: {} },
    },
  };

  if (profile.name === "codex") {
    if (Object.keys(managedServiceAccounts).length > 0) {
      const serviceAccountDriverId = "chatgpt-service-accounts";
      values.backend = {
        chatgpt: {
          enabled: true,
          secretName: asString(
            managedServiceAccounts,
            ["codex", "managedServiceAccounts", "adminSecretName"],
            diagnostics,
            resourceNameRule,
          ),
          key:
            optionalString(
              managedServiceAccounts,
              ["codex", "managedServiceAccounts", "adminSecretKey"],
              diagnostics,
              secretKeyRule,
            ) ?? "admin-key",
        },
      };
      installation.backend.push({
        id: "chatgpt-primary",
        type: "chatgpt",
        configuration: {
          workspaceId: asString(
            managedServiceAccounts,
            ["codex", "managedServiceAccounts", "workspaceId"],
            diagnostics,
            {
              pattern: chatGptWorkspaceId,
              description:
                "a UUID the controller accepts for a ChatGPT workspace (version 1-8, variant 8, 9, a, or b)",
            },
          ),
          apiKeyPath: "/etc/openclaw/chatgpt/admin-key",
          credentialTtlSeconds:
            optionalPositiveInteger(
              managedServiceAccounts,
              ["codex", "managedServiceAccounts", "credentialTtlSeconds"],
              diagnostics,
              // packages/occ validateBackendDefinitions refuses a larger lifetime.
              { max: 2_592_000 },
            ) ?? 2_592_000,
        },
        drivers: {
          service_account: serviceAccountDriverId,
        },
      });
      installation.drivers.service_account = {
        id: serviceAccountDriverId,
        configuration: {},
      };
    }
  }

  if (repositoryEnabled) {
    if (repository.authority !== "prepared-git") {
      diagnostics.errors.push(
        "repository.authority must explicitly select prepared-git. The GitHub App signing gateway is retired; stop admissions and drain accepted work on its original owner before switching to worker Token Service custody. Do not transfer keys or replay uncertain work.",
      );
    }
    const credentials = {
      enabled: true,
      authority: "prepared-git",
      preparedCustodySecretName: asString(
        repository,
        ["repository", "preparedCustodySecretName"],
        diagnostics,
        resourceNameRule,
      ),
      image: asString(repository, ["repository", "image"], diagnostics, {
        validate: pullableImageReference,
        description: "an immutable image reference with a SHA-256 digest",
      }),
      // Installation startup checks a GitHub Backend ID with isBackendId, then bounds it to
      // 200 UTF-16 code units for repository bindings; the chart checks both.
      backendId: asString(repository, ["repository", "backendId"], diagnostics, {
        validate: (value) => isBackendId(value) && value.length <= 200,
        description: `a Backend ID: ${NAME_RULE}, and at most 200 UTF-16 code units`,
      }),
      registryConfigMapName: asString(
        repository,
        ["repository", "registryConfigMapName"],
        diagnostics,
        resourceNameRule,
      ),
      serviceConfigSecretName: asString(
        repository,
        ["repository", "serviceConfigSecretName"],
        diagnostics,
        resourceNameRule,
      ),
      appKeySecretName: asString(
        repository,
        ["repository", "appKeySecretName"],
        diagnostics,
        resourceNameRule,
      ),
      tlsSecretName: asString(
        repository,
        ["repository", "tlsSecretName"],
        diagnostics,
        resourceNameRule,
      ),
      publicCaSecretName: asString(
        repository,
        ["repository", "publicCaSecretName"],
        diagnostics,
        resourceNameRule,
      ),
      serviceName: optionalString(repository, ["repository", "serviceName"], diagnostics, {
        validate: (value) => value.length <= 63 && dns1035Label.test(value),
        description: "a Kubernetes Service DNS-1035 label of at most 63 characters",
      }),
    } satisfies RepositoryValues;
    values.repositoryCredentials = credentials;
    installation.backend.push(preparedRepositoryBackend({ backendId: credentials.backendId }));
    installation.repository = preparedRepositoryInstallation({ sessionDurationSeconds: 86_400 });
    installation.drivers.compute.configuration.network.repositoryCredentials = {
      namespace,
      podLabels: {
        "app.kubernetes.io/name": "openclaw-enterprise",
        "app.kubernetes.io/instance": releaseName,
        "app.kubernetes.io/component": "worker",
      },
      port: 8443,
    };
  }

  if (asBoolean(publicGithubRead, ["publicGithubRead", "enabled"], diagnostics)) {
    if (profile.name !== "codex") {
      diagnostics.errors.push("publicGithubRead requires the codex profile.");
    }
    const clusterIP = asString(publicGithubRead, ["publicGithubRead", "clusterIP"], diagnostics, {
      validate: (value) => isIP(value) === 4,
      description: "the reserved IPv4 Service ClusterIP",
    });
    const upstreamCidrs = stringArray(
      publicGithubRead,
      ["publicGithubRead", "upstreamCidrs"],
      diagnostics,
      { validate: isIpv4Cidr, description: "an approved IPv4 CIDR for api.github.com" },
    );
    values.publicGithubRead = { enabled: true, clusterIP, upstreamCidrs };
    installation.drivers.compute.configuration.network.publicGithubRead = {
      namespace,
      address: clusterIP,
      podLabels: {
        "app.kubernetes.io/name": "openclaw-enterprise",
        "app.kubernetes.io/instance": releaseName,
        "app.kubernetes.io/component": "public-github-read",
      },
    };
    diagnostics.prerequisites.push(
      "Reserve the public GitHub reader ClusterIP until every AgentRevision that allows it has retired; enforce both NetworkPolicies.",
    );
    diagnostics.nextSteps.push(
      "Select public reads in a dedicated Codex Agent Configuration or Preset: enable plugins.entries.codex.config.appServer.networkProxy and allow its exact Service IP " +
        clusterIP +
        " in domains, then deploy the Agent.",
    );
  } else if (Object.keys(publicGithubRead).some((key) => key !== "enabled")) {
    diagnostics.errors.push(
      "publicGithubRead fields are only consumed when publicGithubRead.enabled is true.",
    );
  }

  dedicatedSecrets(values, releaseName, namespace, diagnostics);
  validateDatabaseCaMount(values, diagnostics);

  diagnostics.prerequisites.push(
    "Default ReadWriteOnce storage class available for dedicated Codex workspace claims.",
    "Envoy Gateway and cert-manager ready, their CRDs and Gateway API CRDs Established, and the configured GatewayClass Accepted before Helm installation; the chart does not install these prerequisites.",
    "Configured gatewayApiKeySecretName Secret created with key occ in the control-plane namespace before Helm installation; private routing is enabled by default.",
  );
  diagnostics.prerequisites.push(
    "HTTPS Console and Agent DNS hosts configured under a shared non-public DNS suffix.",
  );
  if (agentNativeAdmin.enabled) {
    diagnostics.prerequisites.push("Wildcard DNS and TLS configured for the native admin domain.");
  }
  if (externalSignIn) {
    diagnostics.prerequisites.push(
      "External sign-in Secrets created, and controlPlane.recoveryUserId read from a verified password administrator's session, before the first helm upgrade that renders them.",
    );
    if (signIn.passwordSignIn === "recovery-only") {
      diagnostics.prerequisites.push(
        "Attach a Google or OIDC identity to each manually managed ordinary account before the helm upgrade that renders passwordSignIn: recovery-only; otherwise, that account cannot sign in until an administrator attaches one. For SCIM provisioning, verify the recovery administrator's password sign-in after that upgrade, then enable SCIM and provision ordinary users.",
      );
    }
  }
  if (profile.name === "codex") {
    diagnostics.prerequisites.push(
      "Configured Codex seccomp profile installed and verified on every node selected by runtime.nodeSelector.",
      "Register a Credential Source in the Agent Namespace. Hosted discovery needs a supported account Source. Select a static Source for direct model delivery.",
    );
    if (Object.keys(managedServiceAccounts).length === 0) {
      diagnostics.warnings.push(
        "Managed ChatGPT service-account issuance is not configured. You can enroll an existing Codex PAT as a static Credential Source.",
      );
    } else {
      diagnostics.prerequisites.push(
        "ChatGPT service-account app connections configured outside OCE before Agents select a managed ServiceAccount as their codex_pat source.",
      );
      diagnostics.warnings.push(
        "Managed ChatGPT service-account issuance is wired but remains unverified until a live admin credential flow is qualified.",
      );
    }
  }
  if (managedEgressEnabled) {
    diagnostics.prerequisites.push(
      "Enable Envoy Gateway EnvoyPatchPolicy support and qualify the dedicated channel egress fleet before activating channels.",
    );
    diagnostics.nextSteps.push(
      `Channel Gateways receive their assigned Envoy listener; OCC uses openclaw-channel-egress.${envoyNamespace}.svc:10000.`,
    );
  }
  if (repositoryEnabled) {
    diagnostics.warnings.push(
      "Repository support is optional. Active repository sessions are not restored after broker loss. Sessions lost without confirmed disposal remain unresolved and can fail affected revisions; a new authorized revision does not settle old cleanup obligations.",
    );
    diagnostics.nextSteps.push(
      "After the first bootstrap creates Namespace IDs, create the repository registry ConfigMap and then rerender/apply the repository-enabled inputs.",
    );
  }

  if (parsed.stockBox !== undefined) {
    configureStockBox(parsed.stockBox, values, installation, releaseName, namespace, diagnostics);
  } else {
    diagnostics.nextSteps.push(
      `Create or update the ${namespace}/occ-installation-startup Secret from installation.yaml.`,
      `Precreate the ${namespace}/${values.bootstrap.credentials.secretName} Secret with admin-password and admin-service-key before installing Helm.`,
      `Run helm upgrade --install ${releaseName} deploy/helm/openclaw-enterprise --namespace ${namespace} --values values.yaml.`,
      "Verify authenticated OCC access with the retained service key after initialization.",
    );
  }

  const backendIds = new Set();
  for (const backend of installation.backend) {
    if (backendIds.has(backend.id)) {
      diagnostics.errors.push(
        `Generated Backend IDs must be unique; repository.backendId ${JSON.stringify(backend.id)} is already used by another configured Backend.`,
      );
    }
    backendIds.add(backend.id);
  }

  // Helm merges these values over the chart default `dns.podLabels` (`k8s-app: kube-dns`), and
  // the DNS egress rule needs every merged label. A null deletes the default for a selector
  // without it. `installation` keeps the exact selector, as Compute does not merge.
  const dnsPodLabels = values.dns.podLabels;
  return {
    values: {
      ...values,
      dns: {
        ...values.dns,
        podLabels: { ...dnsPodLabels, ...("k8s-app" in dnsPodLabels ? {} : { "k8s-app": null }) },
      },
    },
    installation,
  };
}

async function writePreflight(
  outDir: string,
  profile: string,
  diagnostics: Diagnostics,
  output: Partial<OutputFiles> = {},
) {
  const preflight = {
    ok: diagnostics.errors.length === 0,
    profile,
    errors: diagnostics.errors,
    warnings: diagnostics.warnings,
    prerequisites: diagnostics.prerequisites,
    nextSteps: diagnostics.nextSteps,
    outputs: output,
  };
  await writeFile(resolve(outDir, "preflight.json"), `${JSON.stringify(preflight, null, 2)}\n`);
  return preflight;
}

function sameProfileFile(input: string, output: string) {
  try {
    const inputFile = statSync(input, { bigint: true });
    const outputFile = statSync(output, { bigint: true });
    return inputFile.dev === outputFile.dev && inputFile.ino === outputFile.ino;
  } catch {
    // Normal cleanup and input loading own missing, inaccessible, or looping paths.
    return false;
  }
}

// Renders one profile in-process: writes the same files as the CLI and returns its
// preflight summary. `args` takes the CLI's parsed shape: { profile, input, outDir }.
// It never writes to stdout or stderr or exits; a refusal without a preflight rejects.
export async function renderInstallationProfile(args: RenderArguments) {
  if (!allowedProfiles.has(args.profile!)) {
    fail("--profile must be one of: openclaw, codex, stock-box.");
  }
  if (args.input === undefined) {
    fail("--input is required.");
  }
  if (args.outDir === undefined) {
    fail("--out-dir is required.");
  }
  const outDir = resolve(args.outDir);
  await mkdir(outDir, { recursive: true });
  const output = {
    values: resolve(outDir, "values.yaml"),
    installation: resolve(outDir, "installation.yaml"),
    preflight: resolve(outDir, "preflight.json"),
  };
  // Check file identity before cleanup, including symlink and case-insensitive aliases.
  if (Object.values(output).some((path) => sameProfileFile(resolve(args.input!), path))) {
    fail(
      "--input must not name a generated output file; choose another input name or output directory.",
    );
  }
  // A failed rerender must not expose artifacts or a success report from a prior run.
  await Promise.all(Object.values(output).map((path) => rm(path, { force: true })));
  const diagnostics: Diagnostics = { errors: [], warnings: [], prerequisites: [], nextSteps: [] };
  const [profile, rawInput] = await Promise.all([
    readProfile(args.profile!),
    readJson(resolve(args.input), "input"),
  ]);
  const parsed = buildInput(rawInput, diagnostics, profile.name);
  const { values, installation } = buildRendered(profile, parsed, diagnostics);
  if (parsed.stockBox && parsed.sandboxNetworkPolicyDefaults !== undefined) {
    // Load the shared parser only for an explicit selection. Other renders need no workspace packages.
    const { ConfigurationValidationError, parseSandboxNetworkPolicyDefaults } =
      await import("../packages/contracts/src/index.ts");
    try {
      const defaults = parseSandboxNetworkPolicyDefaults(parsed.sandboxNetworkPolicyDefaults);
      if (defaults?.length && !parsed.stockBox.github) {
        diagnostics.errors.push("github-public-git requires stockBox.github.");
      }
      if (defaults !== undefined) {
        installation.sandboxNetworkPolicyDefaults = defaults;
      }
    } catch (error) {
      if (!(error instanceof ConfigurationValidationError)) {
        throw error;
      }
      const { path, message } = error.error.details[0];
      diagnostics.errors.push(`${path}: ${message}`);
    }
  }

  if (diagnostics.errors.length === 0) {
    const installationYaml = renderYaml(installation);
    values.controlPlane = {
      ...(values.controlPlane ?? {}),
      installationChecksum: sha256Hex(installationYaml),
    };
    // Render both before writing either, so a render error leaves neither file behind.
    const valuesYaml = renderYaml(values);
    await Promise.all([
      writeFile(output.values, valuesYaml),
      writeFile(output.installation, installationYaml),
    ]);
  }
  return writePreflight(
    outDir,
    profile.name,
    diagnostics,
    diagnostics.errors.length === 0 ? output : { preflight: output.preflight },
  );
}

async function runInstallationProfileCli() {
  try {
    const preflight = await renderInstallationProfile(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(preflight, null, 2)}\n`);
    if (!preflight.ok) {
      process.exit(1);
    }
  } catch (error) {
    if (!(error instanceof RenderRefusal)) {
      throw error;
    }
    process.stderr.write(`render-installation-profile: ${error.message}\n`);
    process.exit(1);
  }
}

if (import.meta.main) {
  await runInstallationProfileCli();
}
