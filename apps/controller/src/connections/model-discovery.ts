import * as dnsPromises from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
  ModelDiscoveryError,
  type DiscoveredModel,
  type ModelCatalogReader,
} from "@openclaw-enterprise/occ";
import {
  asRecord,
  isNonEmptyString,
  isPositiveSafeInteger,
  readCappedBody,
} from "@openclaw-enterprise/utils";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 10_000;
const MAX_PAGES = 10;

const blockedDiscoveryV4 = new BlockList();
const blockedDiscoveryV6 = new BlockList();
for (const cidr of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
]) {
  const [address, prefix] = cidr.split("/");
  blockedDiscoveryV4.addSubnet(address!, Number(prefix), "ipv4");
}
blockedDiscoveryV6.addAddress("::1", "ipv6");
blockedDiscoveryV6.addAddress("::", "ipv6");
blockedDiscoveryV6.addSubnet("fe80::", 10, "ipv6");
blockedDiscoveryV6.addSubnet("fc00::", 7, "ipv6");
blockedDiscoveryV6.addSubnet("ff00::", 8, "ipv6");
blockedDiscoveryV6.addSubnet("2001:db8::", 32, "ipv6");

/** Resolves a caller-supplied model-list host. Tests replace `resolve` with fixture addresses. */
export const modelListLookup = {
  async resolve(hostname: string): Promise<readonly string[]> {
    const rows = await dnsPromises.lookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => row.address);
  },
};

function blockedDiscoveryAddress(address: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(address);
  if (mapped?.[1] !== undefined) {
    return blockedDiscoveryAddress(mapped[1]);
  }
  const family = isIP(address);
  if (family === 4) {
    return blockedDiscoveryV4.check(address, "ipv4");
  }
  if (family === 6) {
    return blockedDiscoveryV6.check(address, "ipv6");
  }
  return true;
}

/** A caller-chosen model list URL must resolve only to public addresses before the controller fetches it. */
async function requirePublicModelListDestination(baseUrl: string): Promise<void> {
  const endpoint = new URL(baseUrl);
  const host = endpoint.hostname.replace(/^\[|\]$/gu, "");
  let addresses: string[];
  if (isIP(host) !== 0) {
    addresses = [host];
  } else {
    try {
      addresses = [...(await modelListLookup.resolve(host))];
    } catch {
      throw new ModelDiscoveryError("invalid_request");
    }
  }
  if (addresses.length === 0 || addresses.some((address) => blockedDiscoveryAddress(address))) {
    throw new ModelDiscoveryError("invalid_request");
  }
}

async function readDiscoveryResponse(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new ModelDiscoveryError("credentials_rejected");
    }
    throw new ModelDiscoveryError(response.status === 429 ? "rate_limited" : "unavailable");
  }
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new ModelDiscoveryError("invalid_response");
  }
  const contents = await readCappedBody(response.body, MAX_RESPONSE_BYTES);
  if (contents === undefined) {
    throw new ModelDiscoveryError("invalid_response");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new ModelDiscoveryError("invalid_response");
  }
  const page = asRecord(decoded);
  if (page === undefined) {
    throw new ModelDiscoveryError("invalid_response");
  }
  return page;
}

/** OCC supplies either a built-in credential or the approved route and key for a saved provider. */
export const listProviderModels: ModelCatalogReader = async (input) => {
  const pat = "authMethod" in input && input.authMethod === "codex_pat";
  if (pat && (input.provider !== "openai" || !input.apiKey.startsWith("at-"))) {
    // Native --with-access-token treats tokens without the at- prefix as identity JWTs.
    throw new ModelDiscoveryError("credentials_rejected");
  }
  try {
    if ("baseUrl" in input && "provider" in input && input.baseUrl !== undefined) {
      await requirePublicModelListDestination(input.baseUrl);
    }
    const signal = AbortSignal.timeout(10_000);
    const anthropic = "provider" in input && input.provider === "anthropic";
    const nativeBase = anthropic ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1";
    const url = new URL(("baseUrl" in input ? input.baseUrl : nativeBase) + "/models");
    const headers: Record<string, string> = anthropic
      ? { "x-api-key": input.apiKey, "anthropic-version": "2023-06-01" }
      : { Authorization: `Bearer ${input.apiKey}` };
    if (anthropic) {
      url.searchParams.set("limit", "1000");
    }
    if (pat) {
      // Codex 0.156 hydrates the account from whoami; callers never supply account authority.
      const identity = await readDiscoveryResponse(
        await fetch("https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami", {
          headers: { ...headers },
          signal,
          redirect: "error",
        }),
      );
      if (
        !isNonEmptyString(identity.chatgpt_account_id) ||
        /[\s\p{Cc}]/u.test(identity.chatgpt_account_id) ||
        typeof identity.chatgpt_account_is_fedramp !== "boolean"
      ) {
        throw new ModelDiscoveryError("invalid_response");
      }
      headers["ChatGPT-Account-ID"] = identity.chatgpt_account_id;
      if (identity.chatgpt_account_is_fedramp) {
        headers["X-OpenAI-Fedramp"] = "true";
      }
      url.href = "https://chatgpt.com/backend-api/codex/models?client_version=0.156.0";
    }
    const currentDate = new Date().toISOString().slice(0, 10);
    const models = new Map<string, DiscoveredModel>();
    const cursors = new Set<string>();
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
      const page = await readDiscoveryResponse(
        await fetch(url.href, { headers, signal, redirect: "error" }),
      );
      const pageEntries = pat ? page.models : page.data;
      if (!Array.isArray(pageEntries) || pageEntries.length > MAX_MODELS) {
        throw new ModelDiscoveryError("invalid_response");
      }
      let entries: readonly unknown[] = pageEntries;
      if (pat) {
        // The operator catalog command lists visibility "list" and does not read
        // priority. A hidden row, or a listed row without a number, is not an
        // invalid catalog. Numeric priorities still order the picker.
        const listed: Record<string, unknown>[] = [];
        for (const item of entries) {
          const entry = asRecord(item);
          if (entry === undefined) {
            throw new ModelDiscoveryError("invalid_response");
          }
          if (entry.visibility !== "list") {
            continue;
          }
          listed.push(entry);
        }
        if (listed.every((entry) => typeof entry.priority === "number")) {
          listed.sort((left, right) => Number(left.priority) - Number(right.priority));
        }
        entries = listed;
      }
      for (const item of entries) {
        const entry = asRecord(item);
        if (pat && entry?.visibility !== "list") {
          continue;
        }
        const model = pat ? { ...entry, id: entry?.slug } : entry;
        if (!isNonEmptyString(model?.id) || /[\s\p{Cc}]/u.test(model.id)) {
          throw new ModelDiscoveryError("invalid_response");
        }
        if (!pat && !anthropic && typeof model.shutdown_date === "string") {
          const shutdownAt = Date.parse(model.shutdown_date);
          // Only an explicit, valid shutdown date proves expiry; missing/malformed metadata does not.
          if (
            Number.isFinite(shutdownAt) &&
            new Date(shutdownAt).toISOString().slice(0, 10) === model.shutdown_date &&
            model.shutdown_date <= currentDate
          ) {
            continue;
          }
        }
        if (!models.has(model.id)) {
          // Use the serving limit, not the training window or the maximum output length.
          const contextWindow =
            "baseUrl" in input
              ? [
                  model.max_model_len,
                  asRecord(model.meta)?.n_ctx,
                  model.context_window,
                  model.context_length,
                  model.max_context_length,
                ].find(isPositiveSafeInteger)
              : undefined;
          models.set(model.id, {
            id: model.id,
            name: isNonEmptyString(model.display_name) ? model.display_name : model.id,
            ...(contextWindow === undefined ? {} : { contextWindow }),
          });
        }
        if (models.size > MAX_MODELS) {
          throw new ModelDiscoveryError("invalid_response");
        }
      }
      if (!anthropic || page.has_more === false) {
        const choices = [...models.values()];
        return pat
          ? choices
          : choices.sort((left, right) => (left.id < right.id ? -1 : Number(left.id > right.id)));
      }
      // Anthropic's cursor is the last model ID, never an upstream-provided URL.
      if (page.has_more !== true || !isNonEmptyString(page.last_id) || cursors.has(page.last_id)) {
        throw new ModelDiscoveryError("invalid_response");
      }
      cursors.add(page.last_id);
      url.searchParams.set("after_id", page.last_id);
    }
    throw new ModelDiscoveryError("invalid_response");
  } catch (error) {
    // Never return upstream bodies, request headers, or fetch errors containing credentials.
    throw new ModelDiscoveryError(
      error instanceof ModelDiscoveryError ? error.reason : "unavailable",
    );
  }
};
