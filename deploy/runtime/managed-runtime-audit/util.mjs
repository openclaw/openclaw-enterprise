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
