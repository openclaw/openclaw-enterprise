import { types } from "node:util";
import { immutableCopy } from "@openclaw-enterprise/utils";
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

export const SandboxNetworkGrantSchema = Type.Object(
  {
    id: Type.String({ title: "Rule ID", pattern: "^[a-z][a-z0-9-]{0,47}$" }),
    binary: Type.String({
      title: "Executable path",
      description: "Absolute path of the executable receiving access.",
      minLength: 2,
      maxLength: 512,
      pattern: "^/[^\\s\\x00-\\x1f]+$",
    }),
    host: Type.String({
      title: "Destination hostname",
      description:
        "DNS hostname or permitted single-label wildcard. Grants allow access; omitted destinations stay denied.",
      minLength: 1,
      maxLength: 253,
      pattern: "^(\\*\\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$",
    }),
    ports: Type.Array(
      Type.Object(
        {
          from: Type.Integer({ title: "Start port", minimum: 1, maximum: 65535 }),
          to: Type.Integer({ title: "End port", minimum: 1, maximum: 65535 }),
        },
        { additionalProperties: false },
      ),
      { title: "Port ranges", minItems: 1, maxItems: 16 },
    ),
  },
  { additionalProperties: false },
);

export const SandboxNetworkGrantsSchema = Type.Array(SandboxNetworkGrantSchema, {
  title: "Network rules",
  maxItems: 32,
});
export type SandboxNetworkGrant = Type.Static<typeof SandboxNetworkGrantSchema>;

/** The defaults are an opaque, nonsecret Driver snapshot. OCC never interprets provider syntax. */
export interface SandboxPolicySnapshot {
  readonly driverId: string;
  readonly implementation: string;
  readonly version: number;
  readonly defaults: Readonly<OpenClawConfigurationDocument>;
  readonly additions: readonly SandboxNetworkGrant[];
  readonly repositoryNetworkPolicy?: RepositoryNetworkPolicy;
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
        scope,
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
    requireConfiguration(SandboxNetworkPolicyConfiguration, { additions: value });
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
  { additions: SandboxNetworkGrantsSchema },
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
      details.push(...networkMatchDetails(grant, path));
    });
    return details;
  },
});

export function validDnsHost(host: string): boolean {
  return (
    host.length <= 253 &&
    host.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
  );
}

export function networkMatchDetails(grant: DeploymentRequestMatch, path: string): ErrorDetail[] {
  const details: ErrorDetail[] = [];
  if (
    grant.subject !== "agent" &&
    grant.binary
      .split("/")
      .some((part, i) => i > 0 && (part === "" || part === "." || part === ".."))
  ) {
    details.push({
      path: `${path}/binary`,
      code: "INVALID_VALUE",
      message: "Use a normalized absolute executable path.",
    });
  }
  if (!validDnsHost(grant.host.replace(/^\*\./, ""))) {
    details.push({
      path: `${path}/host`,
      code: "INVALID_VALUE",
      message: "Use a valid DNS host or single-label wildcard.",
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
