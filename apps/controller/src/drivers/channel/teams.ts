import {
  requireConfiguration,
  type ChannelCredentialReader,
  type ChannelDirectoryLookupInput,
  type ChannelDirectoryResult,
  type ChannelDriver,
  type ErrorDetail,
  type JSONSchema,
  type NetworkDestinationRule,
  type OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import {
  ChannelCredentialError,
  ChannelDirectoryError,
  ConfigurationHarnessError,
  configurationSettingMessage,
  secretInputReference,
} from "@openclaw-enterprise/occ";
import { asRecord, deepFreeze, GUID_PATTERN, isGuid } from "@openclaw-enterprise/utils";
import { match } from "ts-pattern";

import {
  boundedText,
  fetchProviderJson,
  httpsDestinations,
  requireRoute,
  type ChannelRequest,
} from "./transport.ts";

const GRAPH = "https://graph.microsoft.com";
const BOT_CONNECTOR = "https://api.botframework.com";
const DIRECTORY_HOSTS = ["login.microsoftonline.com", "graph.microsoft.com"];
const BOT_HOSTS = ["login.botframework.com", "api.botframework.com", "smba.trafficmanager.net"];
const STORAGE_HOST =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:sharepoint(?:-df)?\.com|1drv\.com|onedrive\.com|blob\.core\.windows\.net)$/;
// The native resolver splits Team/channel pairs on "/" and message suffixes on ";".
const CHANNEL = /^19:[^\s,/$;@]{1,170}@thread\.(?:tacv2|skype)$/i;
const GROUP_CHAT = /^19:[^\s,/$;@]{1,170}@thread\.v2$/i;
const MAX_PAGES = 3;
// The native plugin's handler on the Gateway's main HTTP port.
const CALLBACK_PATH = "/api/messages";
// Settings that make the native plugin authenticate without the app password that OCC checks.
const FEDERATED_SETTINGS = ["certificatePath", "useManagedIdentity", "managedIdentityClientId"];

/** Teams lookups need the bot's app and tenant and the Entra group UUID of one Team. */
const TEAMS_DIRECTORY_CONTEXT_SCHEMA: JSONSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["appId", "tenantId", "teamId"],
  properties: {
    appId: { type: "string", pattern: GUID_PATTERN },
    tenantId: { type: "string", pattern: GUID_PATTERN },
    teamId: { type: "string", pattern: GUID_PATTERN },
  },
});

function conversationId(value: string): string {
  return value.replace(/^(?:(?:ms)?teams:)?(?:conversation:)?/i, "");
}

function isChannelKey(key: string): boolean {
  return key === "*" || CHANNEL.test(conversationId(key));
}

// A name can resolve to a different object when the Gateway restarts. Check the
// IDs before Graph resolution and keep the saved policy exactly as submitted.
function isSenderId(value: unknown, group: boolean): boolean {
  if (typeof value !== "string") {
    return false;
  }
  if (value === "*" || isGuid(value.replace(/^(?:(?:ms)?teams:)?(?:user:)?/i, ""))) {
    return true;
  }
  if (!group) {
    return false;
  }
  const id = conversationId(value).replace(/;messageid=\d+$/i, "");
  return CHANNEL.test(id) || GROUP_CHAT.test(id);
}

function hasLiteralTeamAndChannelIds(value: unknown): boolean {
  const teams = asRecord(value);
  if (!teams) {
    return false;
  }
  return Object.entries(teams).every(([key, entry]) => {
    const team = asRecord(entry);
    if (!team || (!isGuid(key) && !isChannelKey(key))) {
      return false;
    }
    if (team.channels === undefined) {
      return true;
    }
    const channels = asRecord(team.channels);
    return channels !== undefined && Object.keys(channels).every(isChannelKey);
  });
}

function publicServiceUrl(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) {
    return false;
  }
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === BOT_HOSTS[2] && url.port === "";
}

/** The Microsoft hosts that OCC credential checks and directory lookups reach. */
export function teamsDirectoryDestinations(): readonly NetworkDestinationRule[] {
  return httpsDestinations(DIRECTORY_HOSTS, ["exact"]);
}

// Graph refuses a token with 401 and a Team without the app's RSC consent with 403.
function microsoftError(status: number): ChannelDirectoryError {
  return new ChannelDirectoryError(
    match(status)
      .returnType<ChannelDirectoryError["reason"]>()
      .with(401, () => "credentials_rejected")
      .with(403, () => "missing_scope")
      .otherwise(() => "unavailable"),
  );
}

// The OAuth token endpoint refuses an unknown app, tenant or password with 400.
function oauthError(status: number): ChannelDirectoryError {
  return status === 400
    ? new ChannelDirectoryError("credentials_rejected")
    : microsoftError(status);
}

// Graph answers 404 for a Team ID that names no Team.
function primaryChannelError(status: number): ChannelDirectoryError {
  return status === 404
    ? new ChannelDirectoryError("invalid_request", [
        { path: "/context/teamId", code: "INVALID_VALUE" },
      ])
    : microsoftError(status);
}

/** `drivers.channel[].configuration` for `teams-channel`. */
export interface TeamsChannelConfiguration {
  /** Exact storage and redirect hosts that Teams Gateways may reach for attachment downloads. */
  readonly fileHosts?: readonly string[];
}

/** Teams bot credential validation, egress destinations, and Team-scoped directory lookup. */
export class TeamsChannelDriver implements ChannelDriver {
  readonly capability = "channel" as const;
  readonly id = "teams-channel";
  readonly implementation = "occ/teams-channel";

  static readonly configurationSchema: JSONSchema = deepFreeze({
    type: "object",
    additionalProperties: false,
    properties: {
      fileHosts: {
        type: "array",
        maxItems: 32,
        uniqueItems: true,
        items: { type: "string", maxLength: 253, pattern: STORAGE_HOST.source },
      },
    },
  });

  static validateConfiguration(): readonly ErrorDetail[] {
    return [];
  }

  directoryContextSchema(): JSONSchema {
    return TEAMS_DIRECTORY_CONTEXT_SCHEMA;
  }

  // Without a request function the Driver refuses provider work.
  private readonly request: ChannelRequest | undefined;
  private readonly fileHosts: readonly string[];

  constructor(configuration: Readonly<Record<string, unknown>>, request?: ChannelRequest) {
    this.fileHosts = Object.freeze([
      ...(requireConfiguration<TeamsChannelConfiguration>(TeamsChannelDriver, configuration)
        .fileHosts ?? []),
    ]);
    this.request = request;
  }

  enableRouting(): readonly NetworkDestinationRule[] {
    return httpsDestinations([...DIRECTORY_HOSTS, ...BOT_HOSTS, ...this.fileHosts], ["exact"]);
  }

  /**
   * The Teams callback: one bot on the channel's own settings, on the main port's handler path,
   * authenticated with the app password on Microsoft's public cloud. Refuses every setting that
   * would move the handler or change how it authenticates.
   */
  publicCallbackPath(configuration: Readonly<OpenClawConfigurationDocument>): `/${string}` {
    const teams = asRecord(asRecord(configuration.channels)?.msteams);
    const refuse = (setting: string, requirement: string) =>
      new ConfigurationHarnessError(configurationSettingMessage(setting, requirement));
    // The native runtime merges `accounts.default` over the channel's settings and serves any
    // other account at its own callback path.
    for (const key of ["accounts", "defaultAccount"]) {
      if (teams?.[key] !== undefined) {
        throw refuse(
          `channels.msteams.${key}`,
          "must not be set: OCE serves one Teams bot, configured on channels.msteams",
        );
      }
    }
    const webhook = asRecord(teams?.webhook);
    if (
      teams?.webhook !== undefined &&
      (webhook === undefined || (webhook.path !== undefined && webhook.path !== CALLBACK_PATH))
    ) {
      throw refuse("channels.msteams.webhook.path", `must be ${CALLBACK_PATH}`);
    }
    if (teams?.legacyWebhook !== undefined && teams.legacyWebhook !== false) {
      throw refuse("channels.msteams.legacyWebhook", "must be false");
    }
    if (teams?.cloud !== undefined && teams.cloud !== "Public") {
      throw refuse("channels.msteams.cloud", "must be Public");
    }
    // Without this setting the native plugin reads MSTEAMS_AUTH_TYPE from the Gateway's
    // environment, where a bound credential can select an authentication that OCC does not check.
    if (teams?.authType !== "secret") {
      throw refuse("channels.msteams.authType", "must be secret");
    }
    for (const key of FEDERATED_SETTINGS) {
      if (teams?.[key] !== undefined && teams[key] !== false) {
        throw refuse(`channels.msteams.${key}`, "must not be set: OCE checks the app password");
      }
    }
    // A service URL selects the Bot Connector of another cloud.
    if (teams?.serviceUrl !== undefined && !publicServiceUrl(teams.serviceUrl)) {
      throw refuse("channels.msteams.serviceUrl", `must be on ${BOT_HOSTS[2]}`);
    }
    // This Driver verifies and looks up with the IDs as written; a `${VAR}` cannot reach Microsoft.
    for (const key of ["appId", "tenantId"]) {
      if (teams?.[key] !== undefined && !isGuid(teams[key])) {
        throw refuse(`channels.msteams.${key}`, "must be a literal GUID");
      }
    }
    for (const setting of ["allowFrom", "groupAllowFrom"]) {
      const ids = teams?.[setting];
      const group = setting === "groupAllowFrom";
      if (ids !== undefined && (!Array.isArray(ids) || !ids.every((id) => isSenderId(id, group)))) {
        throw refuse(
          `channels.msteams.${setting}`,
          group
            ? "must use literal Entra object IDs, group conversation IDs or *"
            : "must use literal Entra object IDs or *",
        );
      }
    }
    if (teams?.teams !== undefined && !hasLiteralTeamAndChannelIds(teams.teams)) {
      throw refuse("channels.msteams.teams", "must use literal IDs");
    }
    return CALLBACK_PATH;
  }

  async validateCredentials(
    values: Readonly<Record<string, unknown>>,
    withSecret: ChannelCredentialReader,
  ): Promise<void> {
    const teams = asRecord(asRecord(values.channels)?.msteams);
    if (teams === undefined || teams.enabled === false) {
      return;
    }
    const request = requireRoute(this.request);
    const field = "/channels/msteams/appPassword";
    const ref = secretInputReference(teams.appPassword, values.secrets);
    if (ref === undefined || !("variable" in ref)) {
      throw new ChannelCredentialError("binding_required", field);
    }
    // The native plugin needs both IDs, and only literal GUIDs can reach Microsoft.
    const appId = teams.appId;
    const tenantId = teams.tenantId;
    if (!isGuid(appId)) {
      throw new ChannelCredentialError("credentials_rejected", "/channels/msteams/appId");
    }
    if (!isGuid(tenantId)) {
      throw new ChannelCredentialError("credentials_rejected", "/channels/msteams/tenantId");
    }
    await withSecret(ref.variable, field, async (password) => {
      try {
        // Use the messaging scope. Directory consent is optional for a messaging-only bot.
        await accessToken(request, tenantId, appId, password.trim(), BOT_CONNECTOR);
      } catch (error) {
        throw new ChannelCredentialError(
          error instanceof ChannelDirectoryError && error.reason === "credentials_rejected"
            ? "credentials_rejected"
            : "unavailable",
          field,
        );
      }
    });
  }

  async lookupDirectory(
    input: ChannelDirectoryLookupInput,
    signal?: AbortSignal,
  ): Promise<ChannelDirectoryResult> {
    const request = requireRoute(this.request);
    // OCC validated context against `directoryContextSchema()` before this call. Graph answers
    // next links with the lowercase Team ID.
    const { appId = "", tenantId = "" } = input.context ?? {};
    const teamId = (input.context?.teamId ?? "").toLowerCase();
    // The IDs become URL path segments; OCC's schema check is not the only caller's guard.
    if (![appId, tenantId, teamId].every(isGuid)) {
      throw new ChannelDirectoryError("invalid_request");
    }
    const path = `/v1.0/teams/${teamId}/${input.kind === "users" ? "members" : "channels"}`;
    const query = (input.query ?? "").trim().toLocaleLowerCase();
    const scope = JSON.stringify([appId, tenantId, teamId, input.kind, query]);
    let skip: string | undefined;
    let offset = 0;
    if (input.cursor !== undefined) {
      try {
        const cursor = asRecord(
          JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
        );
        if (
          cursor?.scope !== scope ||
          (cursor.skip !== undefined &&
            (typeof cursor.skip !== "string" ||
              cursor.skip.length === 0 ||
              cursor.skip.length > 800)) ||
          !Number.isInteger(cursor.offset) ||
          (cursor.offset as number) < 0 ||
          (cursor.offset as number) > 1000
        ) {
          throw new Error("invalid cursor");
        }
        skip = cursor.skip as string | undefined;
        offset = cursor.offset as number;
      } catch {
        throw new ChannelDirectoryError("invalid_request");
      }
    }
    // The native Teams plugin trims the password, as the deploy check does.
    const token = await accessToken(request, tenantId, appId, input.token.trim(), GRAPH, signal);
    const graph = (url: URL, statusError = microsoftError) =>
      fetchProviderJson(
        request,
        url,
        { headers: { authorization: `Bearer ${token}` } },
        signal,
        statusError,
      );
    // Graph uses the Entra group UUID; native bot routing uses the General channel's ID.
    const primaryUrl = new URL(`/v1.0/teams/${teamId}/primaryChannel`, GRAPH);
    primaryUrl.searchParams.set("$select", "id");
    const primary = await graph(primaryUrl, primaryChannelError);
    const workspaceId = boundedText(primary.id);
    if (!workspaceId || !CHANNEL.test(workspaceId)) {
      throw new ChannelDirectoryError("invalid_response");
    }
    const candidates = new Map<string, ChannelDirectoryResult["candidates"][number]>();
    const ids = input.ids === undefined ? undefined : new Set(input.ids);
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL(path, GRAPH);
      if (input.kind === "users") {
        // Graph rejects an unqualified userId projection on conversationMember.
        url.searchParams.set("$top", "100");
      } else {
        url.searchParams.set("$select", "id,displayName,membershipType");
      }
      if (skip !== undefined) {
        url.searchParams.set("$skiptoken", skip);
      }
      const body = await graph(url);
      if (!Array.isArray(body.value) || body.value.length > (input.kind === "users" ? 100 : 1000)) {
        throw new ChannelDirectoryError("invalid_response");
      }
      if (offset > body.value.length) {
        throw new ChannelDirectoryError("invalid_response");
      }
      for (let position = offset; position < body.value.length; position += 1) {
        const entry = asRecord(body.value[position]);
        const id = boundedText(input.kind === "users" ? entry?.userId : entry?.id);
        const name = boundedText(entry?.displayName);
        if (
          !id ||
          !name ||
          !(input.kind === "users" ? isGuid(id) : CHANNEL.test(id)) ||
          (input.kind === "channels" && entry?.membershipType !== "standard")
        ) {
          continue;
        }
        const email = boundedText(entry?.email);
        if (
          ids
            ? ids.has(id)
            : [id, name, email ?? ""].some((part) => part.toLocaleLowerCase().includes(query))
        ) {
          candidates.set(id, { id, name });
          if (ids === undefined && candidates.size === 100 && position + 1 < body.value.length) {
            const nextCursor = Buffer.from(
              JSON.stringify({ scope, skip, offset: position + 1 }),
            ).toString("base64url");
            return {
              workspaceId,
              candidates: [...candidates.values()],
              complete: false,
              nextCursor,
            };
          }
        }
      }
      skip = undefined;
      offset = 0;
      if (body["@odata.nextLink"] !== undefined) {
        try {
          const next = new URL(body["@odata.nextLink"] as string);
          const value = next.searchParams.get("$skiptoken");
          // Never follow a provider URL: extract a bounded token after checking the scope.
          if (
            next.origin !== GRAPH ||
            next.pathname !== path ||
            next.username ||
            next.password ||
            next.hash ||
            !value ||
            value.length > 800 ||
            [...next.searchParams.keys()].some(
              (key) => !["$skiptoken", "$select", "$top"].includes(key),
            )
          ) {
            throw new Error("invalid next link");
          }
          skip = value;
        } catch {
          throw new ChannelDirectoryError("invalid_response");
        }
      }
      if (skip === undefined || (ids !== undefined && [...ids].every((id) => candidates.has(id)))) {
        return { workspaceId, candidates: [...candidates.values()], complete: true };
      }
      if (ids === undefined && candidates.size > 0) {
        break;
      }
    }
    if (ids !== undefined) {
      // OCC accepts only a complete ID lookup, so hydration is best effort: an ID that the
      // pages read do not contain, such as one outside the Team, stays an exact ID without a name.
      return { workspaceId, candidates: [...candidates.values()], complete: true };
    }
    return {
      workspaceId,
      candidates: [...candidates.values()],
      complete: false,
      nextCursor: Buffer.from(JSON.stringify({ scope, skip, offset: 0 })).toString("base64url"),
    };
  }
}

// Exchange the app password for a token to one Microsoft resource.
async function accessToken(
  request: ChannelRequest,
  tenant: string,
  appId: string,
  password: string,
  resource: string,
  signal?: AbortSignal,
): Promise<string> {
  const auth = await fetchProviderJson(
    request,
    new URL(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`),
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: appId,
        client_secret: password,
        grant_type: "client_credentials",
        scope: `${resource}/.default`,
      }),
    },
    signal,
    oauthError,
  );
  const token = boundedText(auth.access_token, 32_768);
  if (token === undefined) {
    throw new ChannelDirectoryError("invalid_response");
  }
  return token;
}
