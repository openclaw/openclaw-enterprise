import { isDeepStrictEqual } from "node:util";
import type { KubernetesObject } from "@kubernetes/client-node";
import { asRecord, isNonEmptyString, sha256Hex } from "@openclaw-enterprise/utils";

const DEFAULT_MAX_APPLIED_MANIFESTS = 4_096;

// Built-in apps/v1 Deployment has a server-enforced status subresource: status
// transitions advance metadata.resourceVersion while any spec mutation increments
// metadata.generation.
const STATUS_SUBRESOURCE_GENERATION_KINDS = new Set(["Deployment"]);

interface AppliedManifestReceipt {
  readonly plane: string;
  readonly kind: string;
  readonly namespace: string | undefined;
  readonly name: string;
  readonly digest: string;
  readonly uid: string;
  readonly resourceVersion: string;
  readonly generation?: number;
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly ownerReferences: readonly unknown[];
  readonly finalizers: readonly string[];
  readonly managedFields?: readonly unknown[];
}

interface AppliedManifestTarget {
  readonly plane: string;
  readonly apiVersion: string | undefined;
  readonly kind: string;
  readonly namespace: string | undefined;
  readonly name: string;
}

// Non-pointer Go fields in Kubernetes API types tagged `omitempty` whose zero value kube-apiserver
// omits from responses. Pointer booleans (e.g. allowPrivilegeEscalation,
// automountServiceAccountToken) are serialized explicitly when false and are never listed here.
const GO_OMITEMPTY_FALSE_KEYS = new Set(["readOnly"]);
const GO_OMITEMPTY_EMPTY_STRING_KEYS = new Set(["group", "path", "value"]);

// Map keys whose string entries hold Kubernetes resource quantities (e.g. "1000m" vs "1",
// "1Gi" vs "1024Mi") that kube-apiserver may canonicalize on apply responses.
const RESOURCE_QUANTITY_MAP_KEYS = new Set([
  "limits",
  "requests",
  "hard",
  "default",
  "defaultRequest",
  "max",
  "min",
]);

const QUANTITY_DECIMAL_EXPONENTS: Readonly<Record<string, number>> = {
  n: -9,
  u: -6,
  m: -3,
  "": 0,
  k: 3,
  M: 6,
  G: 9,
  T: 12,
  P: 15,
  E: 18,
};
const QUANTITY_BINARY_SHIFTS: Readonly<Record<string, bigint>> = {
  Ki: 10n,
  Mi: 20n,
  Gi: 30n,
  Ti: 40n,
  Pi: 50n,
  Ei: 60n,
};
const QUANTITY_PATTERN =
  /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?(Ki|Mi|Gi|Ti|Pi|Ei|[numkMGTPE])?$/;

/**
 * Parse a Kubernetes resource.Quantity string into an exact nano-unit bigint (value * 10^9) so
 * canonicalized representations (e.g. "1000m" vs "1", "1Gi" vs "1024Mi") compare equal while
 * distinct quantities (e.g. "1000m" vs "2") fail closed.
 */
function parseKubernetesQuantity(raw: string): bigint | undefined {
  const match = QUANTITY_PATTERN.exec(raw);
  if (match === null) {
    return undefined;
  }
  const [, sign, intPart, fracPartA, fracPartB, expPart, suffix = ""] = match;
  const fracPart = fracPartA ?? fracPartB ?? "";
  const digits = `${intPart ?? ""}${fracPart}`;
  if (digits.length === 0) {
    return undefined;
  }
  const binaryShift = QUANTITY_BINARY_SHIFTS[suffix];
  const decimalSuffixExp = QUANTITY_DECIMAL_EXPONENTS[suffix];
  if (binaryShift === undefined && decimalSuffixExp === undefined) {
    return undefined;
  }
  const exponent = (expPart === undefined ? 0 : Number.parseInt(expPart, 10)) - fracPart.length;
  if (!Number.isSafeInteger(exponent)) {
    return undefined;
  }
  const totalDecimalExp = exponent + (decimalSuffixExp ?? 0) + 9;
  if (totalDecimalExp < -30 || totalDecimalExp > 30) {
    return undefined;
  }
  let value = BigInt(digits);
  if (binaryShift !== undefined) {
    value <<= binaryShift;
  }
  if (totalDecimalExp >= 0) {
    value *= 10n ** BigInt(totalDecimalExp);
  } else {
    const divisor = 10n ** BigInt(-totalDecimalExp);
    if (value % divisor !== 0n) {
      return undefined;
    }
    value /= divisor;
  }
  if (sign === "-") {
    value = -value;
  }
  // Sanity check that zero values match regardless of sign/scale.
  return value === 0n ? 0n : value;
}

function equivalentKubernetesQuantity(desired: string, applied: string): boolean {
  const expected = parseKubernetesQuantity(desired);
  if (expected === undefined) {
    return false;
  }
  const actual = parseKubernetesQuantity(applied);
  return actual !== undefined && expected === actual;
}

function canonicalValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalValue(item));
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) {
      sorted[key] = canonicalValue(entry);
    }
  }
  return sorted;
}

function canonicalObjectDigest(value: unknown): string {
  return sha256Hex(JSON.stringify(canonicalValue(value)), 64);
}

function stringMapCopy(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return Object.freeze({});
  }
  const record = asRecord(value);
  if (record === undefined) {
    return undefined;
  }
  const copy: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "string") {
      return undefined;
    }
    copy[key] = entry;
  }
  return Object.freeze(copy);
}

function exactStringMap(observed: unknown, expected: Readonly<Record<string, string>>): boolean {
  const actual = stringMapCopy(observed);
  if (actual === undefined) {
    return false;
  }
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) {
    return false;
  }
  return expectedKeys.every((key) => actual[key] === expected[key]);
}

function cloneOwnerReferences(value: unknown): readonly unknown[] | undefined {
  if (value === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  if (value.length === 0) {
    return Object.freeze([]);
  }
  return Object.freeze(JSON.parse(JSON.stringify(value)) as unknown[]);
}

function cloneStringList(value: unknown): readonly string[] | undefined {
  if (value === undefined) {
    return Object.freeze([]);
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  if (value.length === 0) {
    return Object.freeze([]);
  }
  return Object.freeze([...(value as string[])]);
}

function nonStatusApplyManagedFields(
  value: unknown,
  fieldManager: string,
): readonly unknown[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries: unknown[] = [];
  for (const raw of value) {
    const entry = asRecord(raw);
    if (
      entry === undefined ||
      entry.manager !== fieldManager ||
      entry.operation !== "Apply" ||
      (entry.subresource !== undefined && entry.subresource !== "")
    ) {
      continue;
    }
    entries.push(
      canonicalValue({
        apiVersion: entry.apiVersion,
        fieldsType: entry.fieldsType,
        fieldsV1: entry.fieldsV1,
      }),
    );
  }
  if (entries.length === 0) {
    return undefined;
  }
  entries.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return Object.freeze(entries);
}

/**
 * Confirm the persisted SSA response preserves desired scalar values (rejecting mutating
 * admission rewrites or stripped boolean security settings), has no extra co-owned list items
 * (such as a Service port retained by another field manager under force: false), and preserves
 * every desired list structure, while tolerating Kubernetes server-defaulted object fields and
 * numerically equivalent resource quantity canonicalization.
 */
function appliedManifestMatchesDesired(
  desired: unknown,
  applied: unknown,
  allowQuantityCanonicalization = false,
  propertyKey?: string,
): boolean {
  if (desired === null || typeof desired !== "object") {
    if (desired === applied) {
      return true;
    }
    if (
      applied === undefined &&
      propertyKey !== undefined &&
      ((desired === false && GO_OMITEMPTY_FALSE_KEYS.has(propertyKey)) ||
        (desired === "" && GO_OMITEMPTY_EMPTY_STRING_KEYS.has(propertyKey)))
    ) {
      return true;
    }
    if (
      allowQuantityCanonicalization &&
      typeof desired === "string" &&
      typeof applied === "string"
    ) {
      return equivalentKubernetesQuantity(desired, applied);
    }
    return false;
  }
  if (Array.isArray(desired)) {
    if (desired.length === 0) {
      return (
        applied === undefined ||
        applied === null ||
        (Array.isArray(applied) && applied.length === 0)
      );
    }
    return (
      Array.isArray(applied) &&
      applied.length === desired.length &&
      desired.every((item, index) => appliedManifestMatchesDesired(item, applied[index]))
    );
  }
  const actual = asRecord(applied);
  if (actual === undefined) {
    return Object.values(desired as Record<string, unknown>).every((value) => value === undefined);
  }
  for (const [key, value] of Object.entries(desired as Record<string, unknown>)) {
    if (value === undefined) {
      continue;
    }
    // @kubernetes/client-node deserializes JavaScript reserved words (such as `from` on
    // V1NetworkPolicyIngressRule and `default` on V1LimitRangeItem) with a leading underscore.
    const observedValue = Object.prototype.hasOwnProperty.call(actual, key)
      ? actual[key]
      : actual[`_${key}`];
    if (
      !appliedManifestMatchesDesired(
        value,
        observedValue,
        allowQuantityCanonicalization || RESOURCE_QUANTITY_MAP_KEYS.has(key),
        key,
      )
    ) {
      return false;
    }
  }
  return true;
}

function formatKey(target: AppliedManifestTarget): string {
  return JSON.stringify([
    target.plane,
    target.apiVersion,
    target.kind,
    target.namespace,
    target.name,
  ]);
}

/**
 * Bounded process cache of successful Kubernetes Server-Side Apply receipts.
 * Reuse still requires a fresh, ownership-checked GET and either an identical UID and
 * resourceVersion or, for status-bearing kinds, identical UID, generation, labels,
 * annotations, ownerReferences, finalizers, and controller non-status apply managedFields.
 * No manifest bodies are retained.
 */
export class AppliedManifests {
  private readonly entries = new Map<string, AppliedManifestReceipt>();
  private readonly fieldManager: string;
  private readonly maxEntries: number;

  constructor(fieldManager: string, maxEntries = DEFAULT_MAX_APPLIED_MANIFESTS) {
    this.fieldManager = fieldManager;
    this.maxEntries = maxEntries;
  }

  async apply<Manifest extends KubernetesObject>(
    plane: string,
    desired: Manifest,
    observed: KubernetesObject | undefined,
    write: () => Promise<unknown>,
  ): Promise<void> {
    const namespace = desired.kind === "Namespace" ? undefined : desired.metadata?.namespace;
    const key = formatKey({
      plane,
      apiVersion: desired.apiVersion,
      kind: desired.kind ?? "",
      namespace,
      name: desired.metadata?.name ?? "",
    });
    // Retain a digest, never the manifest's credential-bearing environment or data.
    const digest = canonicalObjectDigest(desired);
    const previous = this.entries.get(key);
    if (
      previous !== undefined &&
      this.receiptMatches(desired.kind ?? "", previous, digest, observed)
    ) {
      // Refresh LRU recency.
      this.entries.delete(key);
      this.entries.set(key, previous);
      return;
    }

    // An uncertain write must not leave an earlier success eligible for reuse.
    this.entries.delete(key);
    const applied = asRecord(await write());
    const metadata = asRecord(applied?.metadata);
    const appliedNamespace = applied?.kind === "Namespace" ? undefined : metadata?.namespace;
    if (
      applied?.apiVersion !== desired.apiVersion ||
      applied?.kind !== desired.kind ||
      metadata?.name !== desired.metadata?.name ||
      appliedNamespace !== namespace ||
      !isNonEmptyString(metadata?.uid) ||
      !isNonEmptyString(metadata?.resourceVersion) ||
      metadata.deletionTimestamp !== undefined ||
      !appliedManifestMatchesDesired(desired, applied)
    ) {
      return;
    }

    const labels = stringMapCopy(metadata.labels);
    const annotations = stringMapCopy(metadata.annotations);
    const ownerReferences = cloneOwnerReferences(metadata.ownerReferences);
    const finalizers = cloneStringList(metadata.finalizers);
    if (
      labels === undefined ||
      annotations === undefined ||
      ownerReferences === undefined ||
      finalizers === undefined
    ) {
      return;
    }
    const managedFields = nonStatusApplyManagedFields(metadata.managedFields, this.fieldManager);

    this.entries.set(key, {
      plane,
      kind: desired.kind ?? "",
      namespace: desired.kind === "Namespace" ? desired.metadata?.name : namespace,
      name: desired.metadata?.name ?? "",
      digest,
      uid: metadata.uid,
      resourceVersion: metadata.resourceVersion,
      ...(typeof metadata.generation === "number" ? { generation: metadata.generation } : {}),
      labels,
      annotations,
      ownerReferences,
      finalizers,
      ...(managedFields === undefined ? {} : { managedFields }),
    });
    while (this.entries.size > this.maxEntries) {
      // Eviction only costs another apply; it never removes an ownership or drift check.
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.entries.delete(oldest);
    }
  }

  delete(target: Omit<AppliedManifestTarget, "apiVersion">): void {
    const targetNamespace = target.kind === "Namespace" ? target.name : target.namespace;
    for (const [key, receipt] of this.entries) {
      if (
        receipt.plane === target.plane &&
        receipt.kind === target.kind &&
        receipt.namespace === targetNamespace &&
        receipt.name === target.name
      ) {
        this.entries.delete(key);
      }
    }
  }

  deleteNamespace(plane: string, namespace: string): void {
    for (const [key, receipt] of this.entries) {
      if (receipt.plane === plane && receipt.namespace === namespace) {
        this.entries.delete(key);
      }
    }
  }

  private receiptMatches(
    kind: string,
    previous: AppliedManifestReceipt,
    digest: string,
    observed: KubernetesObject | undefined,
  ): boolean {
    if (previous.digest !== digest) {
      return false;
    }
    const metadata = asRecord(asRecord(observed)?.metadata);
    if (
      metadata === undefined ||
      metadata.deletionTimestamp !== undefined ||
      typeof metadata.uid !== "string" ||
      metadata.uid !== previous.uid
    ) {
      return false;
    }
    const resourceVersion = metadata.resourceVersion;
    if (typeof resourceVersion === "string" && resourceVersion === previous.resourceVersion) {
      return true;
    }
    if (
      !STATUS_SUBRESOURCE_GENERATION_KINDS.has(kind) ||
      typeof previous.generation !== "number" ||
      metadata.generation !== previous.generation ||
      previous.managedFields === undefined
    ) {
      return false;
    }
    const observedOwnerReferences = cloneOwnerReferences(metadata.ownerReferences);
    const observedFinalizers = cloneStringList(metadata.finalizers);
    const observedManagedFields = nonStatusApplyManagedFields(
      metadata.managedFields,
      this.fieldManager,
    );
    return (
      observedOwnerReferences !== undefined &&
      observedFinalizers !== undefined &&
      observedManagedFields !== undefined &&
      exactStringMap(metadata.labels, previous.labels) &&
      exactStringMap(metadata.annotations, previous.annotations) &&
      isDeepStrictEqual(observedOwnerReferences, previous.ownerReferences) &&
      isDeepStrictEqual(observedFinalizers, previous.finalizers) &&
      isDeepStrictEqual(observedManagedFields, previous.managedFields)
    );
  }
}
