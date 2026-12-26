import { isIPv4 } from "node:net";
import { numericLastLabel } from "@openclaw-enterprise/utils";

/** Structural hostname pattern checks. The selected Driver must qualify native syntax. */
export function validHostPattern(host: string): boolean {
  return (
    host.length <= 253 &&
    (!numericLastLabel(host) || isIPv4(host)) &&
    host.split(".").every((label) => /^[a-z0-9*](?:[a-z0-9*-]{0,61}[a-z0-9*])?$/.test(label))
  );
}

/** DNS-label globs with at most one star per label have an unambiguous prefix and suffix. */
export function isLabelGlob(host: string): boolean {
  return validHostPattern(host) && host.split(".").every((label) => label.split("*").length <= 2);
}

function labelCovered(value: string, limit: string): boolean {
  if (value === limit) {
    return true;
  }
  if (!limit.includes("*")) {
    return false;
  }
  const [prefix, suffix] = limit.split("*") as [string, string];
  if (!value.includes("*")) {
    return (
      value.length >= prefix.length + suffix.length &&
      value.startsWith(prefix) &&
      value.endsWith(suffix)
    );
  }
  const [valuePrefix, valueSuffix] = value.split("*") as [string, string];
  return valuePrefix.startsWith(prefix) && valueSuffix.endsWith(suffix);
}

/** Prove containment without sampling; unknown syntax cannot establish authority. */
export function hostPatternCovered(host: string, ceiling: string): boolean {
  if (isIPv4(host) || isIPv4(ceiling)) {
    return host === ceiling;
  }
  if (!isLabelGlob(host) || !isLabelGlob(ceiling)) {
    return false;
  }
  const labels = host.split(".");
  const limits = ceiling.split(".");
  return (
    labels.length === limits.length &&
    labels.every((label, index) => labelCovered(label, limits[index]!))
  );
}

/** Unknown syntax may overlap. False positives refuse access rather than expose credentials. */
export function hostPatternsMayOverlap(left: string, right: string): boolean {
  if (!isLabelGlob(left) || !isLabelGlob(right)) {
    return true;
  }
  if (isIPv4(left) || isIPv4(right)) {
    return left === right;
  }
  const a = left.split(".");
  const b = right.split(".");
  return (
    a.length === b.length &&
    a.every((label, index) => {
      const other = b[index]!;
      if (!label.includes("*") || !other.includes("*")) {
        return labelCovered(label, other) || labelCovered(other, label);
      }
      const [prefix, suffix] = label.split("*") as [string, string];
      const [otherPrefix, otherSuffix] = other.split("*") as [string, string];
      return (
        (prefix.startsWith(otherPrefix) || otherPrefix.startsWith(prefix)) &&
        (suffix.endsWith(otherSuffix) || otherSuffix.endsWith(suffix))
      );
    })
  );
}
