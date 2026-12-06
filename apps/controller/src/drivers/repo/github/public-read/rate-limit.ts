/**
 * GitHub throttles with 429, or with 403 and an exhausted quota, a Retry-After header or a
 * rate-limit message. Returns the wait: the later of the retry and reset times, or a minute
 * when GitHub gives neither, at most a day. A 200 that spends the quota reports its wait
 * without being throttled. Pure: the anonymous reader and the token issuer share it.
 */
export function gitHubRateLimit(
  status: number,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  body: Buffer,
  now: number,
): { readonly throttled: boolean; readonly waitMs: number } | undefined {
  const exhausted = headers["x-ratelimit-remaining"] === "0";
  const throttled =
    status === 429 ||
    (status === 403 &&
      (exhausted ||
        Boolean(headers["retry-after"]) ||
        /rate limit|abuse detection/i.test(body.subarray(0, 4096).toString())));
  if (!throttled && !(status === 200 && exhausted)) {
    return undefined;
  }
  const reset = exhausted ? Math.max(1, Number(headers["x-ratelimit-reset"]) - now / 1000) : 0;
  const seconds = Math.max(Number(headers["retry-after"]) || 0, reset || 0) || 60;
  return { throttled, waitMs: Math.min(86400, Math.max(1, seconds)) * 1000 };
}
