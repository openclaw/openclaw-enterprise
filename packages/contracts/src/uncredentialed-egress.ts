import { isIP } from "node:net";

import { immutableCopy, numericLastLabel } from "@openclaw-enterprise/utils";

import type { CredentialInjectionPolicy, DeploymentRequestMatch } from "./credential-deployment.ts";
import {
  hostCovered,
  intersectPorts,
  pathCovered,
  validateMatches,
} from "./deployment-request-match.ts";
import { validRequestPath } from "./request-path.ts";
import { validDnsHost } from "./sandbox-policy.ts";

export type UncredentialedEgressClientRole = "github-cli";

export interface UncredentialedEgressDestination {
  readonly host: string;
  readonly port: number;
}

export interface UncredentialedEgressHttpPolicy {
  readonly type: "http";
  readonly methods: readonly ("GET" | "HEAD")[];
  readonly path: string;
}

export interface UncredentialedEgressBundle {
  readonly id: string;
  readonly purpose: string;
  readonly clientRole: UncredentialedEgressClientRole;
  readonly requestPolicy: UncredentialedEgressHttpPolicy;
  readonly destinations: readonly UncredentialedEgressDestination[];
}

export type UncredentialedEgressTarget =
  | { readonly binary: string; readonly subject?: never }
  | { readonly subject: "agent"; readonly binary?: never };

const BUNDLE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const CLIENT_ROLES = new Set<UncredentialedEgressClientRole>(["github-cli"]);

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
const HTTP_METHODS = new Set<UncredentialedEgressHttpPolicy["methods"][number]>(["GET", "HEAD"]);
const BUNDLE_KEYS = new Set(["id", "purpose", "clientRole", "requestPolicy", "destinations"]);
const REQUEST_POLICY_KEYS = new Set(["type", "methods", "path"]);
const DESTINATION_KEYS = new Set(["host", "port"]);
const MAX_DESTINATIONS = 256;

function isExactRecord(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length === allowedKeys.size && keys.every((key) => allowedKeys.has(key));
}

function isValidExactDnsHost(host: unknown): host is string {
  return (
    typeof host === "string" &&
    host.length >= 1 &&
    host.length <= 253 &&
    host === host.toLowerCase() &&
    !host.includes("*") &&
    validDnsHost(host) &&
    isIP(host) === 0 &&
    !numericLastLabel(host)
  );
}

/** Validate a sandbox-agnostic uncredentialed HTTP egress bundle contract. */
export function validateUncredentialedEgressBundle(
  value: unknown,
): asserts value is UncredentialedEgressBundle {
  if (!isExactRecord(value, BUNDLE_KEYS)) {
    throw new Error("Uncredentialed egress bundle must be an object with exact contract fields.");
  }
  if (typeof value.id !== "string" || !BUNDLE_ID_PATTERN.test(value.id)) {
    throw new Error("Uncredentialed egress bundle id must be a lowercase slug.");
  }
  if (
    typeof value.purpose !== "string" ||
    value.purpose.length === 0 ||
    value.purpose.length > 128 ||
    value.purpose.trim() !== value.purpose ||
    hasControlChar(value.purpose)
  ) {
    throw new Error("Uncredentialed egress bundle purpose must be a nonempty string.");
  }
  if (
    typeof value.clientRole !== "string" ||
    !CLIENT_ROLES.has(value.clientRole as UncredentialedEgressClientRole)
  ) {
    throw new Error("Uncredentialed egress bundle clientRole is unsupported.");
  }
  const requestPolicy = value.requestPolicy;
  if (!isExactRecord(requestPolicy, REQUEST_POLICY_KEYS)) {
    throw new Error(
      "Uncredentialed egress bundle requestPolicy must specify type, methods, and path.",
    );
  }
  if (requestPolicy.type !== "http") {
    throw new Error("Uncredentialed egress bundle requestPolicy.type must be http.");
  }
  if (
    !Array.isArray(requestPolicy.methods) ||
    requestPolicy.methods.length === 0 ||
    requestPolicy.methods.some(
      (method) =>
        typeof method !== "string" ||
        !HTTP_METHODS.has(method as UncredentialedEgressHttpPolicy["methods"][number]),
    ) ||
    new Set(requestPolicy.methods).size !== requestPolicy.methods.length
  ) {
    throw new Error(
      "Uncredentialed egress bundle methods must be a nonempty unique subset of GET and HEAD.",
    );
  }
  if (!validRequestPath(requestPolicy.path, true)) {
    throw new Error("Uncredentialed egress bundle path must be a canonical HTTP request path.");
  }
  const destinations = value.destinations;
  if (
    !Array.isArray(destinations) ||
    destinations.length === 0 ||
    destinations.length > MAX_DESTINATIONS
  ) {
    throw new Error("Uncredentialed egress bundle destinations must contain 1 to 256 entries.");
  }
  const seenHosts = new Set<string>();
  for (const destination of destinations) {
    if (!isExactRecord(destination, DESTINATION_KEYS)) {
      throw new Error("Each uncredentialed egress destination must specify host and port.");
    }
    if (!isValidExactDnsHost(destination.host)) {
      throw new Error(
        "Each uncredentialed egress destination host must be a lowercased exact DNS hostname.",
      );
    }
    if (seenHosts.has(destination.host)) {
      throw new Error("Uncredentialed egress destination hosts must be unique.");
    }
    seenHosts.add(destination.host);
    if (
      typeof destination.port !== "number" ||
      !Number.isInteger(destination.port) ||
      destination.port !== 443
    ) {
      throw new Error("Uncredentialed egress destinations must use port 443 in v1.");
    }
  }
}

function validateProjectionTarget(target: unknown): UncredentialedEgressTarget {
  if (target === null || typeof target !== "object" || Array.isArray(target)) {
    throw new Error("Uncredentialed egress projection requires a binary or agent subject target.");
  }
  const keys = Object.keys(target);
  const record = target as Record<string, unknown>;
  if (keys.length === 1 && keys[0] === "subject" && record.subject === "agent") {
    return { subject: "agent" };
  }
  if (
    keys.length === 1 &&
    keys[0] === "binary" &&
    typeof record.binary === "string" &&
    record.binary.length >= 2 &&
    record.binary.length <= 512 &&
    !hasControlChar(record.binary) &&
    /^\/[^\s*?[\]]+$/u.test(record.binary) &&
    !record.binary.endsWith("/") &&
    !record.binary
      .split("/")
      .slice(1)
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    return { binary: record.binary };
  }
  throw new Error(
    "Uncredentialed egress projection target must be a normalized absolute binary path or agent subject.",
  );
}

/** Project a sandbox-agnostic uncredentialed bundle into canonical DeploymentRequestMatch entries. */
export function projectUncredentialedEgressBundle(
  bundle: UncredentialedEgressBundle,
  target: UncredentialedEgressTarget,
): readonly DeploymentRequestMatch[] {
  validateUncredentialedEgressBundle(bundle);
  const subject = validateProjectionTarget(target);
  const projected: DeploymentRequestMatch[] = bundle.destinations.flatMap(({ host, port }) =>
    bundle.requestPolicy.methods.map((method) => ({
      ...subject,
      host,
      ports: [{ from: port, to: port }],
      requestPolicy: {
        type: "http" as const,
        method,
        path: bundle.requestPolicy.path,
      },
    })),
  );
  if (validateMatches(projected, "/uncredentialedEgress").length > 0) {
    throw new Error("Projected uncredentialed egress matches are invalid.");
  }
  return immutableCopy(projected);
}

/**
 * Verify that no uncredentialed request overlaps any credentialed (host, port, path),
 * regardless of HTTP method or executable, preventing credential leakage on redirects.
 */
export function uncredentialedEgressDisjointFromCredentials(
  uncredentialed: readonly DeploymentRequestMatch[],
  injectionPolicies: readonly CredentialInjectionPolicy[],
): boolean {
  const credentialed = injectionPolicies.flatMap((policy) => policy.allowedRequests);
  for (const request of uncredentialed) {
    const requestHost = request.host.toLowerCase();
    const requestPath = request.requestPolicy?.path;
    for (const credential of credentialed) {
      const credentialHost = credential.host.toLowerCase();
      if (!hostCovered(requestHost, credentialHost) && !hostCovered(credentialHost, requestHost)) {
        continue;
      }
      if (intersectPorts(request.ports, credential.ports).length === 0) {
        continue;
      }
      const credentialPath = credential.requestPolicy?.path;
      if (
        requestPath === undefined ||
        credentialPath === undefined ||
        !validRequestPath(requestPath, true) ||
        !validRequestPath(credentialPath, true) ||
        pathCovered(requestPath, credentialPath) ||
        pathCovered(credentialPath, requestPath)
      ) {
        return false;
      }
    }
  }
  return true;
}
