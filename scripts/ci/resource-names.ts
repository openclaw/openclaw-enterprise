import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";

// Advisory runs each configuration on a dedicated VM. Refuse a foreign
// runner's paths before opening a journal or writing a result.
export function advisoryOwner(lane: string, state: string | undefined, results?: string) {
  const owner = process.env.OCC_CI_ADVISORY_OWNER;
  if (!owner) {
    return undefined;
  }
  const temp = process.env.RUNNER_TEMP;
  assert.ok(temp && isAbsolute(temp), "Advisory requires an absolute runner directory");
  assert.match(lane, /^[a-z0-9-]+$/);
  assert.equal(state, join(temp, "state", `${lane}.json`), "Advisory state path mismatch");
  if (results !== undefined) {
    assert.equal(results, join(temp, "results", `${lane}.json`), "Advisory results path mismatch");
  }
  return owner;
}

export function randomSuffix() {
  return randomUUID().replaceAll("-", "").slice(0, 12);
}

export function slug(value: string, separator = "-") {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator)
    .replace(new RegExp(`${separator}+`, "g"), separator)
    .replace(new RegExp(`^${separator}|${separator}$`, "g"), "");
}

export function ownedName(
  prefix: string,
  label: string,
  {
    maxLength = 63,
    separator = "-",
    fallbackLabel = "resource",
  }: { maxLength?: number; separator?: string; fallbackLabel?: string } = {},
) {
  const suffix = randomSuffix();
  const normalizedPrefix = slug(prefix, separator);
  const normalizedLabel = slug(label, separator) || fallbackLabel;
  const fixedLength = normalizedPrefix.length + suffix.length + 2;
  const labelLength = Math.max(1, maxLength - fixedLength);
  return [normalizedPrefix, normalizedLabel.slice(0, labelLength), suffix].join(separator);
}
