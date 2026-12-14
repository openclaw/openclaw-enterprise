import { createHash } from "node:crypto";

export function isoTimestamp(value) {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export function remember(map, key, value, limit) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    map.delete(map.keys().next().value);
  }
  map.set(key, value);
}

export function stableId(kind, ...parts) {
  const digest = createHash("sha256")
    .update(JSON.stringify([kind, ...parts]))
    .digest("hex");
  const variant = ((Number.parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
