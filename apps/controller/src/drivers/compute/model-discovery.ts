import type { ComputeDriver } from "@openclaw-enterprise/contracts";
import { ModelDiscoveryError } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString, readCappedBody } from "@openclaw-enterprise/utils";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 10_000;
const MAX_PAGES = 10;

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

/** Only OCC can supply a saved provider URL. Both API formats list models at the same path. */
export const discoverHarnessModels: NonNullable<ComputeDriver["discoverHarnessModels"]> = async (
  input,
) => {
  if ("provider" in input && input.provider !== "openai" && input.provider !== "anthropic") {
    throw new ModelDiscoveryError("unavailable");
  }
  const pat = "authMethod" in input && input.authMethod === "codex_pat";
  if (pat && (input.provider !== "openai" || !input.apiKey.startsWith("at-"))) {
    // Native --with-access-token treats tokens without the at- prefix as identity JWTs.
    throw new ModelDiscoveryError("credentials_rejected");
  }
  try {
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
    const models = new Map<string, { readonly id: string; readonly name: string }>();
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
          models.set(model.id, {
            id: model.id,
            name: isNonEmptyString(model.display_name) ? model.display_name : model.id,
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
