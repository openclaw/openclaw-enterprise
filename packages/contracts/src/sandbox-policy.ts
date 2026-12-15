import { validHostPattern, hostPatternCovered, isLabelGlob } from "./host-pattern.ts";
import type { SandboxDeploymentNetworkGrant } from "./sandbox-deployment-network.ts";
import { types } from "node:util";
import { isIPv4 } from "node:net";
import { asRecord, immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import type { SandboxDriver, SandboxNetworkPolicyScope } from "./drivers/sandbox/index.ts";
import {
  admitRepositoryNetworkPolicy,
  RepositoryNetworkPolicyAdmissionError,
} from "./repository-network-policy.ts";
import type {
  RepositoryNetworkGrant,
  RepositoryNetworkPolicy,
} from "./repository-network-policy.ts";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { ConfigurationValidationError, requireConfiguration } from "./configuration-definition.ts";
import type { ErrorDetail } from "./api/common.ts";
import type { DeploymentRequestMatch } from "./credential-deployment.ts";
import type { OpenClawConfigurationDocument } from "./index.ts";

export type SandboxNetworkPolicyDefault = "github-public-git";

/** Match every process in one Agent's sandbox. */
export const ANY_EXECUTABLE = "/**";

const defaultsPath = "/sandboxNetworkPolicyDefaults";

// Keep omission distinct from an explicit empty selection. Only the selected
// Sandbox Driver knows which recommendations it can apply.
export function parseSandboxNetworkPolicyDefaults(
  value: unknown,
): readonly SandboxNetworkPolicyDefault[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ConfigurationValidationError([
      {
        path: defaultsPath,
        code: "INVALID_TYPE",
        message: "Expected a list of Sandbox network policy defaults.",
      },
    ]);
  }
  const names: SandboxNetworkPolicyDefault[] = [];
  for (const [index, name] of value.entries()) {
    const path = `${defaultsPath}/${index}`;
    if (typeof name !== "string") {
      throw new ConfigurationValidationError([
        { path, code: "INVALID_TYPE", message: "Expected a default name." },
      ]);
    }
    if (name !== "github-public-git") {
      throw new ConfigurationValidationError([
        {
          path,
          code: "INVALID_VALUE",
          message: "Unknown Sandbox network policy default. Supported name: github-public-git.",
        },
      ]);
    }
    if (names.includes(name)) {
      throw new ConfigurationValidationError([
        {
          path,
          code: "INVALID_VALUE",
          message: `Duplicate Sandbox network policy default ${name}.`,
        },
      ]);
    }
    names.push(name);
  }
  return Object.freeze(names);
}

export function requireNoSandboxNetworkPolicyDefaults(
  defaults: readonly SandboxNetworkPolicyDefault[] | undefined,
): void {
  if (defaults?.length) {
    throw new ConfigurationValidationError([
      {
        path: `${defaultsPath}/0`,
        code: "INVALID_VALUE",
        message: `${defaults[0]} is not supported by the selected Sandbox Driver.`,
      },
    ]);
  }
}

const executable = Type.String({
  title: "Executable path",
  description:
    "Absolute executable path or pattern. Use /** for all processes in the Agent's sandbox.",
  minLength: 2,
  maxLength: 512,
  pattern: "^/[^\\s\\x00-\\x1f\\x7f]+$",
});

const networkEndpoint = Type.Object(
  {
    host: Type.String({ minLength: 1, writeOnly: true }),
    ports: Type.Immutable(
      Type.Array(Type.Integer({ minimum: 1, maximum: 65535 }), { minItems: 1 }),
    ),
    protocol: Type.Optional(Type.String()),
    tls: Type.Optional(Type.Enum(["skip", "terminate"])),
    enforcement: Type.Optional(Type.Enum(["enforce", "audit"])),
    access: Type.Optional(Type.Enum(["read_only", "read_write", "full"])),
  },
  { additionalProperties: false },
);
export type SandboxNetworkEndpoint = Readonly<Type.Static<typeof networkEndpoint>>;

const networkBinaries = Type.Immutable(
  Type.Array(Type.Object({ path: executable }, { additionalProperties: false }), { minItems: 1 }),
);

/** Installation defaults. Each Driver must reject options that it cannot enforce. */
export const SandboxNetworkPoliciesSchema = Type.Array(
  Type.Object(
    {
      name: Type.String({ pattern: "\\S" }),
      binaries: Type.Optional(networkBinaries),
      endpoints: Type.Immutable(Type.Array(networkEndpoint)),
    },
    { additionalProperties: false },
  ),
);
export type SandboxNetworkPolicyRule = Readonly<
  Type.Static<typeof SandboxNetworkPoliciesSchema.items>
>;

function normalizedExecutable(binary: string): boolean {
  return binary
    .split("/")
    .every((part, index) => index === 0 || (part !== "" && part !== "." && part !== ".."));
}

/** Comparing two unchecked records must never give a missing or retired selector authority. */
export function hasExecutableSelector(rule: Pick<SandboxNetworkGrant, "binary">): boolean {
  return (
    !("subject" in rule) && Check(executable, rule.binary) && normalizedExecutable(rule.binary)
  );
}

/** Frozen Driver defaults must already contain at least one explicit selector. */
export function isSandboxNetworkPolicyBinaries(
  binaries: unknown,
): binaries is NonNullable<SandboxNetworkPolicyRule["binaries"]> {
  return (
    Check(networkBinaries, binaries) && binaries.every(({ path }) => normalizedExecutable(path))
  );
}

export function sandboxNetworkPolicyBinaries(rule: SandboxNetworkPolicyRule) {
  const { binaries = [{ path: ANY_EXECUTABLE }] } = rule;
  if (!isSandboxNetworkPolicyBinaries(binaries)) {
    throw new Error("Network policies require normalized absolute executable paths or patterns.");
  }
  return binaries;
}

const maxRangesPerGrant = 16;

export const SandboxNetworkGrantSchema = Type.Object(
  {
    id: Type.String({ title: "Rule ID", pattern: "^[a-z][a-z0-9-]{0,47}$" }),
    binary: executable,
    host: Type.String({
      title: "Destination hostname",
      description:
        "Exact IPv4 address, DNS hostname or DNS pattern supported by the selected Sandbox Driver.",
      minLength: 1,
      maxLength: 253,
      pattern: "^[a-z0-9*.-]+$",
    }),
    ports: Type.Array(
      Type.Object(
        {
          from: Type.Integer({ title: "Start port", minimum: 1, maximum: 65535 }),
          to: Type.Integer({ title: "End port", minimum: 1, maximum: 65535 }),
        },
        { additionalProperties: false },
      ),
      { title: "Port ranges", minItems: 1, maxItems: maxRangesPerGrant },
    ),
  },
  { additionalProperties: false },
);

const grantList = {
  title: "Network rules",
  maxItems: 16_384,
};
export const MAX_SANDBOX_POLICY_PORT_RANGES = grantList.maxItems * maxRangesPerGrant;
export const SandboxNetworkGrantsSchema = Type.Array(SandboxNetworkGrantSchema, grantList);
export type SandboxNetworkGrant = Type.Static<typeof SandboxNetworkGrantSchema>;

/** An exact addition's ports that only a DNS wildcard in the ceiling authorized. */
export interface PublicOnlyAddition {
  readonly id: string;
  readonly ports: readonly Readonly<SandboxNetworkGrant["ports"][number]>[];
}

/** Only Agent input permits omission. Ceilings and snapshots always have an explicit selector. */
export const SandboxNetworkAdditionsSchema = Type.Array(
  Type.Object(
    { ...SandboxNetworkGrantSchema.properties, binary: Type.Optional(executable) },
    { additionalProperties: false },
  ),
  grantList,
);

/** The Driver owns the nonsecret defaults and the native protocol settings. */
export interface SandboxPolicySnapshot {
  readonly deploymentGrants?: readonly SandboxDeploymentNetworkGrant[];
  readonly driverId: string;
  readonly implementation: string;
  readonly version: number;
  readonly defaults: Readonly<OpenClawConfigurationDocument>;
  readonly additions: readonly SandboxNetworkGrant[];
  readonly publicOnlyAdditions?: readonly PublicOnlyAddition[];
  readonly repositoryNetworkPolicy?: RepositoryNetworkPolicy;
}

// The persisted implementation identifies the shared networkPolicies format.
// Other Drivers own their opaque defaults, including any similarly named fields.
const namedNetworkPolicyFormats = new Map([
  ["openshell", { distinguishesExecutable: true }],
  ["strands-box", { distinguishesExecutable: false }],
]);

export function validSandboxPolicySelectors(snapshot: SandboxPolicySnapshot): boolean {
  const defaults = asRecord(snapshot?.defaults);
  if (!defaults || !isNonEmptyString(snapshot.implementation)) {
    return false;
  }
  const format = namedNetworkPolicyFormats.get(snapshot.implementation);
  if (!format) {
    return true;
  }
  const supports = (binary: string) => format.distinguishesExecutable || binary === ANY_EXECUTABLE;
  if (
    snapshot.additions.some((grant) => !supports(grant.binary)) ||
    snapshot.deploymentGrants?.some((grant) => !supports(grant.binary))
  ) {
    return false;
  }
  return Object.entries(defaults).every(([name, value]) => {
    const rule = asRecord(value);
    return (
      rule?.name === name &&
      !("subject" in rule) &&
      !("binary" in rule) &&
      isSandboxNetworkPolicyBinaries(rule.binaries) &&
      rule.binaries.every(({ path }) => supports(path)) &&
      Array.isArray(rule.endpoints) &&
      rule.endpoints.every((entry) => {
        const endpoint = asRecord(entry);
        return (
          endpoint !== undefined &&
          !("subject" in endpoint) &&
          !("binary" in endpoint) &&
          !("binaries" in endpoint)
        );
      })
    );
  });
}

function isIntrinsicPrototype(
  prototype: object,
  intrinsic: ObjectConstructor | ArrayConstructor,
): boolean {
  if (prototype === intrinsic.prototype) {
    return true;
  }
  if (types.isProxy(prototype)) {
    return false;
  }

  // A different realm has its own built-ins. Check the constructor without invoking accessors.
  const constructor: unknown = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return (
    typeof constructor === "function" &&
    Function.prototype.toString.call(constructor) === Function.prototype.toString.call(intrinsic) &&
    Object.getOwnPropertyDescriptor(constructor, "prototype")?.value === prototype
  );
}

function isPolicyJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object" || types.isProxy(value) || ancestors.has(value)) {
    return false;
  }

  const isArray = Array.isArray(value);
  const prototype = Reflect.getPrototypeOf(value);
  if (
    (prototype === null ? isArray : !isIntrinsicPrototype(prototype, isArray ? Array : Object)) ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return false;
  }
  const properties = Object.entries(Object.getOwnPropertyDescriptors(value)).filter(
    ([key]) => !isArray || key !== "length",
  );
  if (
    isArray &&
    (properties.length !== value.length || properties.some(([key], index) => key !== String(index)))
  ) {
    return false;
  }

  ancestors.add(value);
  const valid = properties.every(
    ([, descriptor]) =>
      descriptor.enumerable &&
      "value" in descriptor &&
      isPolicyJsonValue(descriptor.value, ancestors),
  );
  ancestors.delete(value);
  return valid;
}

/** Enrich a base snapshot during revision admission, before any provisioning effects. */
export function admitSandboxRepositoryNetworkPolicy(
  snapshot: SandboxPolicySnapshot,
  value: unknown,
  ceiling: unknown,
  driver: Pick<SandboxDriver, "id" | "implementation" | "admitRepositoryNetworkPolicy"> | undefined,
  scope?: SandboxNetworkPolicyScope,
): SandboxPolicySnapshot {
  const network = immutableCopy(snapshot);
  if (Object.hasOwn(network, "repositoryNetworkPolicy")) {
    throw new RepositoryNetworkPolicyAdmissionError(
      "INVALID_VALUE",
      "/repositoryNetworkPolicy",
      "Use a base network snapshot without a repository network policy.",
    );
  }
  const policy = admitRepositoryNetworkPolicy(value, ceiling);
  if (policy === undefined) {
    return network;
  }
  let message = "The Sandbox Driver must return an effective repository network policy document.";
  try {
    const admit = driver?.admitRepositoryNetworkPolicy;
    if (
      driver === undefined ||
      typeof admit !== "function" ||
      driver.id !== network.driverId ||
      driver.implementation !== network.implementation
    ) {
      message = "Select a Sandbox Driver that supports repository network policy.";
    } else {
      const result: SandboxPolicySnapshot["defaults"] = Reflect.apply(admit, driver, [
        policy,
        network,
        network.publicOnlyAdditions
          ? { ...scope, publicOnlyAdditions: network.publicOnlyAdditions }
          : scope,
      ]);
      if (types.isPromise(result)) {
        // Observe rejected native Promises across realms without reading the Driver's then method.
        void Promise.prototype.then.call(result, undefined, () => undefined);
      } else if (
        result !== null &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        isPolicyJsonValue(result)
      ) {
        const defaults = immutableCopy(result);
        // Cloning can restore a native type whose prototype the Driver replaced.
        if (isPolicyJsonValue(defaults)) {
          return Object.freeze({ ...network, defaults, repositoryNetworkPolicy: policy });
        }
      }
    }
  } catch {
    // The admission error below omits Driver diagnostics.
  }
  throw new RepositoryNetworkPolicyAdmissionError(
    "UNSUPPORTED_POLICY",
    "/repositoryNetworkPolicy",
    message,
  );
}

export interface SandboxPolicyApplication {
  readonly id: string;
  readonly revisionId: string;
  readonly policyVersion: number;
  readonly snapshot: SandboxPolicySnapshot;
  readonly state: "pending" | "applied" | "failed";
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly expectedProviderVersion?: string;
  readonly providerVersion?: string;
  readonly reason?: string;
}

export interface SandboxPolicy {
  readonly id: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly version: number;
  readonly additions: readonly SandboxNetworkGrant[];
  readonly repositoryNetworkPolicy?: readonly RepositoryNetworkGrant[];
  readonly application?: SandboxPolicyApplication;
  readonly applied?: {
    readonly revisionId: string;
    readonly policyVersion: number;
    readonly providerVersion: string;
    readonly appliedAt: string;
  };
}

export interface SandboxPolicyObservation {
  readonly resourceVersion: string;
  readonly policyVersion: string;
  readonly state: "pending" | "applied" | "failed";
  /** True only when the provider's complete desired policy equals the admitted snapshot. */
  readonly matches: boolean;
}

export interface SandboxPolicyRecommendation {
  readonly id: string;
  readonly status: "pending" | "approved" | "rejected";
  readonly grant: SandboxNetworkGrant;
  readonly rationale?: string;
  readonly observations?: number;
}

export interface SandboxPolicyRecommendations {
  /** Advisory snapshot version; aggregate counts may change without advancing it. */
  readonly providerVersion?: string;
  readonly recommendations: readonly SandboxPolicyRecommendation[];
  readonly truncated: boolean;
}

/** Validate all destinations in each grant; sampling a wildcard or range cannot prove containment. */
export function validateSandboxNetworkGrants(
  value: unknown,
  inputPath = "/additions",
): asserts value is readonly SandboxNetworkGrant[] {
  try {
    requireConfiguration(storedNetworkPolicy, { additions: value });
  } catch (error) {
    if (!(error instanceof ConfigurationValidationError) || inputPath === "/additions") {
      throw error;
    }
    // The owning caller supplies its grant-array pointer; the shared Agent definition
    // still validates additions, but its wrapper is not part of that caller's input.
    throw new ConfigurationValidationError(
      error.error.details.map((detail) => ({
        ...detail,
        path: `${inputPath}${detail.path.slice("/additions".length)}`,
      })) as [ErrorDetail, ...ErrorDetail[]],
    );
  }
}

const NetworkPolicyConfigurationSchema = Type.Object(
  { additions: SandboxNetworkAdditionsSchema },
  { additionalProperties: false },
);

export const SandboxNetworkPolicyConfiguration = Object.freeze({
  scope: "agent" as const,
  key: "sandbox-network-policy",
  configurationSchema: { ...NetworkPolicyConfigurationSchema },
  validateConfiguration({
    additions,
  }: Readonly<Type.Static<typeof NetworkPolicyConfigurationSchema>>): readonly ErrorDetail[] {
    const details: ErrorDetail[] = [];
    const ids = new Set<string>();
    additions.forEach((grant, index) => {
      const path = `/additions/${index}`;
      if (ids.has(grant.id)) {
        details.push({
          path: `${path}/id`,
          code: "INVALID_VALUE",
          message: "Grant IDs must be unique.",
        });
      }
      ids.add(grant.id);
      details.push(...networkMatchDetails({ binary: ANY_EXECUTABLE, ...grant }, path));
    });
    return details;
  },
});

const storedNetworkPolicy = {
  configurationSchema: {
    ...Type.Object({ additions: SandboxNetworkGrantsSchema }, { additionalProperties: false }),
  },
  validateConfiguration: SandboxNetworkPolicyConfiguration.validateConfiguration,
};

/** Join adjacent or overlapping inclusive ranges without mutating the caller's grants. */
export function mergedPortRanges(ports: PublicOnlyAddition["ports"]): SandboxNetworkGrant["ports"] {
  const result: SandboxNetworkGrant["ports"] = [];
  for (const { from, to } of [...ports].sort((a, b) => a.from - b.from)) {
    const previous = result.at(-1);
    if (previous && from <= previous.to + 1) {
      previous.to = Math.max(previous.to, to);
    } else {
      result.push({ from, to });
    }
  }
  return result;
}

/** Snapshot a validated ceiling once; each lookup visits only its exact and single-label hosts. */
export function createSandboxNetworkGrantChecker(
  ceiling: readonly Pick<SandboxNetworkGrant, "binary" | "host" | "ports">[],
): (grant: Pick<SandboxNetworkGrant, "binary" | "host" | "ports">) => boolean {
  const binaries = new Map<
    string,
    Map<string, Pick<SandboxNetworkGrant, "binary" | "host" | "ports">>
  >();
  for (const grant of ceiling) {
    if (!hasExecutableSelector(grant)) {
      return () => false;
    }
    let hosts = binaries.get(grant.binary);
    if (hosts === undefined) {
      hosts = new Map();
      binaries.set(grant.binary, hosts);
    }
    let entry = hosts.get(grant.host);
    if (entry === undefined) {
      entry = { binary: grant.binary, host: grant.host, ports: [] };
      hosts.set(grant.host, entry);
    }
    entry.ports.push(...grant.ports);
  }
  let cacheIntervalLimit = 0;
  // Combine duplicate and adjacent ranges once, including grants with different rule IDs.
  for (const hosts of binaries.values()) {
    for (const entry of hosts.values()) {
      entry.ports = mergedPortRanges(entry.ports);
      cacheIntervalLimit += entry.ports.length;
    }
  }
  const patternBinaries = new Set(
    [...binaries]
      .filter(([, hosts]) =>
        [...hosts.keys()].some((host) => host.includes("*") && !/^\*\.[^*]+$/.test(host)),
      )
      .map(([binary]) => binary),
  );
  const coverage = new Map<string, readonly { from: number; to: number }[]>();
  let cachedIntervals = 0;
  return (grant) => {
    if (
      !hasExecutableSelector(grant) ||
      !isLabelGlob(grant.host) ||
      grant.ports.length === 0 ||
      grant.ports.some(({ from, to }) => from > to)
    ) {
      return false;
    }
    const hosts = binaries.get(grant.binary);
    const exact = hosts?.get(grant.host);
    if (patternBinaries.has(grant.binary)) {
      const ports = [...(hosts?.values() ?? [])]
        .filter((entry) => hostPatternCovered(grant.host, entry.host))
        .flatMap((entry) => entry.ports)
        .sort((a, b) => a.from - b.from);
      return grant.ports.every(({ from, to }) => {
        let next = from;
        for (const range of ports) {
          if (range.from > next) {
            break;
          }
          next = Math.max(next, range.to + 1);
          if (next > to) {
            return true;
          }
        }
        return false;
      });
    }
    const dot = grant.host.indexOf(".");
    const wildcard =
      dot > 0 && !isIPv4(grant.host) ? hosts?.get(`*${grant.host.slice(dot)}`) : undefined;
    if (exact === undefined && wildcard === undefined) {
      return false;
    }
    // Cache only ceiling-owned keys; arbitrary submitted hostnames cannot grow this index.
    const key = JSON.stringify([grant.binary, exact?.host ?? wildcard!.host]);
    let ranges = coverage.get(key);
    if (exact === undefined || wildcard === undefined) {
      // Share the immutable snapshot when no exact/wildcard union is needed.
      ranges = (exact ?? wildcard)!.ports;
    }
    if (ranges === undefined) {
      // Compile a missing union; it contains at most all ceiling intervals.
      ranges = mergedPortRanges([...(exact?.ports ?? []), ...(wildcard?.ports ?? [])]);
      // Bound total retained intervals, not just keys: many exact hosts can share
      // a large wildcard set. Evict oldest unions before retaining another copy.
      while (cachedIntervals + ranges.length > cacheIntervalLimit) {
        const [oldestKey, oldestRanges] = coverage.entries().next().value!;
        coverage.delete(oldestKey);
        cachedIntervals -= oldestRanges.length;
      }
      coverage.set(key, ranges);
      cachedIntervals += ranges.length;
    }
    return grant.ports.every(({ from, to }) => {
      // Find the last interval starting at or before the requested range.
      let low = 0;
      let high = ranges.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (ranges[middle]!.from <= from) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }
      return low > 0 && ranges[low - 1]!.to >= to;
    });
  };
}

export function validDnsHost(host: string): boolean {
  return (
    host.length <= 253 &&
    host.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  );
}

export function networkMatchDetails(grant: DeploymentRequestMatch, path: string): ErrorDetail[] {
  const details: ErrorDetail[] = [];
  if (!normalizedExecutable(grant.binary)) {
    details.push({
      path: `${path}/binary`,
      code: "INVALID_VALUE",
      message: "Use a normalized absolute executable path.",
    });
  }
  if (!validHostPattern(grant.host)) {
    details.push({
      path: `${path}/host`,
      code: "INVALID_VALUE",
      message: "Use a valid DNS hostname pattern supported by the selected Sandbox Driver.",
    });
  }
  grant.ports.forEach(({ from, to }, port) => {
    if (from > to) {
      details.push({
        path: `${path}/ports/${port}/to`,
        code: "INVALID_RANGE",
        message: "The end port must be at least the start port.",
      });
    }
  });
  return details;
}

export const SandboxPolicyDecisionSchema = Type.Object(
  {
    decision: Type.Union([Type.Literal("denied"), Type.Literal("allowed")]),
    enforcement: Type.Union([Type.Literal("blocked"), Type.Literal("reported")]),
    binary: Type.Optional(Type.String({ maxLength: 512 })),
    host: Type.Optional(Type.String({ maxLength: 512 })),
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    reason: Type.Optional(Type.String({ maxLength: 512 })),
    rule: Type.Optional(Type.String({ maxLength: 512 })),
    engine: Type.Optional(Type.String({ maxLength: 512 })),
    policyGeneration: Type.Optional(Type.String({ maxLength: 512 })),
  },
  { additionalProperties: false },
);
export type SandboxPolicyDecision = Type.Static<typeof SandboxPolicyDecisionSchema>;

export function validSandboxPolicyDecision(value: unknown): value is SandboxPolicyDecision {
  return Check(SandboxPolicyDecisionSchema, value);
}

/** Installation-owned admission limits. An empty rule list remains initialized state. */
export interface InstallationSandboxNetworkPolicyCeiling {
  readonly installationId: string;
  readonly version: number;
  readonly rules: readonly SandboxNetworkGrant[];
  readonly updatedAt: string;
  readonly updatedBy: string;
}
