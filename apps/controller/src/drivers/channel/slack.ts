import type {
  ChannelCredentialReader,
  ChannelDirectoryLookupInput,
  ChannelDirectoryResult,
  ChannelDriver,
  ErrorDetail,
  JSONSchema,
  NetworkDestinationRule,
} from "@openclaw-enterprise/contracts";
import {
  ChannelCredentialError,
  ChannelDirectoryError,
  slackAccountTargets,
  wholeEnvironmentReferenceName,
} from "@openclaw-enterprise/occ";
import { asRecord, deepFreeze } from "@openclaw-enterprise/utils";

import {
  boundedText,
  fetchProviderJson,
  httpsDestinations,
  requireRoute,
  type ChannelRequest,
} from "./transport.ts";

const SLACK_API = "https://slack.com/api/";
// The API and Socket Mode hosts, and the hosts that serve files to the bot: `files.slack.com`
// and the `slack-edge.com` and `slack-files.com` hosts it redirects a download to.
const SLACK_HOSTS = ["slack.com", "slack-edge.com", "slack-msgs.com", "slack-files.com"];
const PAGE_SIZE = 100;
const SEARCH_PAGES = 3;
const INFO_BATCH_SIZE = 5;
const SLACK_APP_TOKEN = /^xapp-/;
const SLACK_BOT_TOKEN = /^xoxb-/;

type SlackRecord = Record<string, unknown>;
type SlackMethod =
  "auth.test" | "users.list" | "conversations.list" | "users.info" | "conversations.info";
// One credential check or lookup: its route, bot token and caller signal.
type SlackSession = {
  readonly request: ChannelRequest;
  readonly token: string;
  readonly signal?: AbortSignal | undefined;
};

const SLACK_DIRECTORY_CONTEXT_SCHEMA: JSONSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  properties: {},
});

function candidate(value: unknown, kind: "users" | "channels") {
  const entry = asRecord(value);
  if (!entry || entry.deleted === true || entry.is_archived === true) {
    return undefined;
  }
  const id = boundedText(entry.id, 32);
  if (!id || !(kind === "users" ? /^[UW][A-Z0-9]+$/ : /^[CG][A-Z0-9]+$/).test(id)) {
    return undefined;
  }
  const profile = asRecord(entry.profile);
  const name = boundedText(entry.name) ?? id;
  const displayName =
    kind === "users"
      ? (boundedText(profile?.display_name) ?? boundedText(profile?.real_name))
      : undefined;
  return { id, name, ...(displayName === undefined ? {} : { displayName }) };
}

function matchesQuery(
  value: { readonly id: string; readonly name: string; readonly displayName?: string },
  query: string,
  source: unknown,
): boolean {
  const entry = asRecord(source);
  const profile = asRecord(entry?.profile);
  return (
    query.length === 0 ||
    [
      value.id,
      value.name,
      value.displayName ?? "",
      boundedText(entry?.real_name) ?? "",
      boundedText(profile?.real_name) ?? "",
    ].some((part) => part.toLocaleLowerCase().includes(query))
  );
}

/** A bundled Channel Driver for bounded Slack admission and read-only discovery. */
export class SlackChannelDriver implements ChannelDriver {
  readonly capability = "channel" as const;
  readonly id = "slack-channel";
  readonly implementation = "occ/slack-channel";

  /** `drivers.channel[].configuration` for `slack-channel` has no settings. */
  static readonly configurationSchema: JSONSchema = deepFreeze({
    type: "object",
    additionalProperties: false,
    properties: {},
  });

  static validateConfiguration(): readonly ErrorDetail[] {
    return [];
  }

  /** Slack lookups need only the bot token, so `context` accepts no fields. */
  directoryContextSchema(): JSONSchema {
    return SLACK_DIRECTORY_CONTEXT_SCHEMA;
  }

  // Without a request function the Driver refuses provider work.
  private readonly request: ChannelRequest | undefined;

  constructor(request?: ChannelRequest) {
    this.request = request;
  }

  enableRouting(): readonly NetworkDestinationRule[] {
    return httpsDestinations(SLACK_HOSTS, ["exact", "subdomains"]);
  }

  async validateCredentials(
    values: Readonly<Record<string, unknown>>,
    withSecret: ChannelCredentialReader,
  ): Promise<void> {
    const slack = asRecord(asRecord(values.channels)?.slack);
    if (slack === undefined || slack.enabled === false) {
      return;
    }
    const request = requireRoute(this.request);
    // OpenClaw still starts an implicit "default" account from the top-level bot and app
    // tokens when named accounts exist, unless one of them is named "default".
    const targets = slackAccountTargets(slack).map(({ account, config }) => ({
      config,
      path:
        account === undefined
          ? "/channels/slack"
          : `/channels/slack/accounts/${account.replaceAll("~", "~0").replaceAll("/", "~1")}`,
    }));
    for (const { config, path } of targets) {
      if (config.enabled === false) {
        continue;
      }
      for (const role of ["appToken", "botToken"] as const) {
        if (role === "appToken" && config.mode === "http") {
          continue;
        }
        const field = `${path}/${role}`;
        // OpenClaw reads a token that is exactly one `${NAME}` as the env SecretRef to NAME, and
        // Configuration save accepts that form (finding 2511). Any other string stays refused.
        const token = config[role];
        const whole = typeof token === "string" ? wholeEnvironmentReferenceName(token) : undefined;
        const ref: Record<string, unknown> | undefined =
          whole === undefined ? asRecord(token) : { source: "env", id: whole };
        if (
          ref?.source !== "env" ||
          (ref.provider !== undefined && ref.provider !== "default") ||
          typeof ref.id !== "string" ||
          !/^[A-Za-z_][A-Za-z0-9_]{0,252}$/.test(ref.id)
        ) {
          throw new ChannelCredentialError("binding_required", field);
        }
        await withSecret(ref.id, field, async (value) => {
          if (!(role === "appToken" ? SLACK_APP_TOKEN : SLACK_BOT_TOKEN).test(value)) {
            throw new ChannelCredentialError("role_mismatch", field);
          }
          // There is no app-token auth.test equivalent. Do not open a Socket Mode consumer.
          if (role === "appToken") {
            return;
          }
          try {
            const identity = await this.call({ request, token: value }, "auth.test");
            if (typeof identity.bot_id !== "string" || !/^B[A-Z0-9]+$/.test(identity.bot_id)) {
              throw new ChannelCredentialError("credentials_rejected", field);
            }
            const validIdentity =
              identity.is_enterprise_install === true
                ? typeof identity.enterprise_id === "string" &&
                  /^E[A-Z0-9]+$/.test(identity.enterprise_id)
                : typeof identity.team_id === "string" && /^T[A-Z0-9]+$/.test(identity.team_id);
            if (!validIdentity) {
              throw new ChannelCredentialError("unavailable", field);
            }
          } catch (error) {
            if (error instanceof ChannelCredentialError) {
              throw error;
            }
            throw new ChannelCredentialError(
              error instanceof ChannelDirectoryError &&
                ["credentials_rejected", "missing_scope"].includes(error.reason)
                ? "credentials_rejected"
                : "unavailable",
              field,
            );
          }
        });
      }
    }
  }

  private async call(
    session: SlackSession,
    method: SlackMethod,
    parameters = new URLSearchParams(),
    usesCallerCursor = false,
  ): Promise<SlackRecord> {
    const url = new URL(method, SLACK_API);
    url.search = parameters.toString();
    const body = await fetchProviderJson(
      session.request,
      url,
      {
        method: method === "auth.test" ? "POST" : "GET",
        headers: { authorization: `Bearer ${session.token}` },
      },
      session.signal,
    );
    if (typeof body.ok !== "boolean") {
      throw new ChannelDirectoryError("invalid_response");
    }
    if (!body.ok) {
      if (
        (method === "users.info" &&
          (body.error === "user_not_found" || body.error === "user_not_visible")) ||
        (method === "conversations.info" && body.error === "channel_not_found") ||
        ((method === "users.info" || method === "conversations.info") &&
          (body.error === "no_permission" || body.error === "access_denied"))
      ) {
        return body;
      }
      if (
        body.error === "missing_scope" ||
        body.error === "not_allowed_token_type" ||
        (method === "conversations.list" && body.error === "invalid_types")
      ) {
        throw new ChannelDirectoryError("missing_scope");
      }
      if (
        body.error === "invalid_auth" ||
        body.error === "not_authed" ||
        body.error === "account_inactive" ||
        body.error === "token_expired" ||
        body.error === "token_revoked"
      ) {
        throw new ChannelDirectoryError("credentials_rejected");
      }
      if (body.error === "ratelimited") {
        throw new ChannelDirectoryError("rate_limited");
      }
      if (body.error === "invalid_cursor" && usesCallerCursor) {
        throw new ChannelDirectoryError("invalid_request", [
          { path: "/cursor", code: "INVALID_VALUE" },
        ]);
      }
      throw new ChannelDirectoryError("unavailable");
    }
    return body;
  }

  async lookupDirectory(
    input: ChannelDirectoryLookupInput,
    signal?: AbortSignal,
  ): Promise<ChannelDirectoryResult> {
    const request = requireRoute(this.request);
    if (!SLACK_BOT_TOKEN.test(input.token)) {
      throw new ChannelDirectoryError("credentials_rejected");
    }
    const session = { request, token: input.token, signal };
    const auth = await this.call(session, "auth.test");
    if (!/^B[A-Z0-9]+$/.test(boundedText(auth.bot_id, 32) ?? "")) {
      throw new ChannelDirectoryError("credentials_rejected");
    }
    const workspaceId = boundedText(auth.team_id, 32);
    if (!workspaceId || !/^T[A-Z0-9]+$/.test(workspaceId)) {
      throw new ChannelDirectoryError("invalid_response");
    }
    const workspaceName = boundedText(auth.team);
    if (input.ids !== undefined) {
      const method = input.kind === "users" ? "users.info" : "conversations.info";
      const parameter = input.kind === "users" ? "user" : "channel";
      const candidates: ChannelDirectoryResult["candidates"][number][] = [];
      for (let offset = 0; offset < input.ids.length; offset += INFO_BATCH_SIZE) {
        const batch = await Promise.all(
          input.ids.slice(offset, offset + INFO_BATCH_SIZE).map(async (id) => {
            if (!(input.kind === "users" ? /^[UW][A-Z0-9]+$/ : /^[CG][A-Z0-9]+$/).test(id)) {
              return undefined;
            }
            const reply = await this.call(
              session,
              method,
              new URLSearchParams({ [parameter]: id }),
            );
            return reply.ok
              ? candidate(reply[input.kind === "users" ? "user" : "channel"], input.kind)
              : undefined;
          }),
        );
        for (let index = 0; index < batch.length; index += 1) {
          const found = batch[index];
          if (found !== undefined && found.id === input.ids[offset + index]) {
            candidates.push(found);
          }
        }
      }
      return {
        workspaceId,
        ...(workspaceName === undefined ? {} : { workspaceName }),
        candidates,
        complete: true,
      };
    }
    const query = (input.query ?? "").trim().replace(/^[@#]/, "").toLocaleLowerCase();
    const candidates: ChannelDirectoryResult["candidates"][number][] = [];
    const seen = new Set<string>();
    let cursor = input.cursor ?? "";
    const method = input.kind === "users" ? "users.list" : "conversations.list";
    for (let page = 0; page < (query ? SEARCH_PAGES : 1); page += 1) {
      const parameters = new URLSearchParams({ limit: String(PAGE_SIZE - candidates.length) });
      if (cursor) {
        parameters.set("cursor", cursor);
      }
      parameters.set("team_id", workspaceId);
      if (input.kind === "channels") {
        parameters.set("types", "public_channel,private_channel");
        parameters.set("exclude_archived", "true");
      }
      // Later cursors came from Slack, even if Slack repeated the caller's cursor text.
      const usesCallerCursor = page === 0 && Boolean(cursor);
      const reply = await this.call(session, method, parameters, usesCallerCursor);
      const entries = reply[input.kind === "users" ? "members" : "channels"];
      if (!Array.isArray(entries)) {
        throw new ChannelDirectoryError("invalid_response");
      }
      for (const entry of entries) {
        const found = candidate(entry, input.kind);
        if (found && !seen.has(found.id) && matchesQuery(found, query, entry)) {
          seen.add(found.id);
          candidates.push(found);
        }
      }
      const nextCursor = asRecord(reply.response_metadata)?.next_cursor;
      if (nextCursor != null && typeof nextCursor !== "string") {
        throw new ChannelDirectoryError("invalid_response");
      }
      cursor = nextCursor ?? "";
      if (!cursor || candidates.length >= PAGE_SIZE) {
        break;
      }
    }
    return {
      workspaceId,
      ...(workspaceName === undefined ? {} : { workspaceName }),
      candidates,
      ...(cursor ? { nextCursor: cursor } : {}),
      complete: !cursor,
    };
  }
}
