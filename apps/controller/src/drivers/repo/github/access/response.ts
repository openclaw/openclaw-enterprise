import type { HeaderFields, ResponsePolicy } from "../../access/backend-contracts.ts";

function rewriteHeaders(status: number, headers: HeaderFields): HeaderFields {
  if (status >= 300 && status < 400) {
    throw new Error("upstream-redirect");
  }
  const output: Record<string, string> = {};
  for (const name of [
    "content-type",
    "cache-control",
    "expires",
    "pragma",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
    "x-ratelimit-used",
    "x-ratelimit-resource",
  ]) {
    const value = headers[name];
    if (value !== undefined && value.length <= 2048 && !/[\r\n]/.test(value)) {
      output[name] = value;
    }
  }
  const retry = headers["retry-after"];
  if (retry !== undefined && /^[0-9]{1,10}$/.test(retry)) {
    output["retry-after"] = retry;
  }
  if (headers.link !== undefined) {
    throw new Error("unsafe-upstream-url");
  }
  return Object.freeze(output);
}

export const gitResponsePolicy: ResponsePolicy = Object.freeze({
  body: "stream",
  rewriteJson: undefined,
  headers: rewriteHeaders,
});
