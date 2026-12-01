import type { ChannelDirectoryResult } from "@openclaw-enterprise/contracts";
import { fixtureError, fixtureResponse } from "./preview-rules.mts";

interface DirectoryEvidence {
  kind: "users" | "channels";
  query: string;
  cursor: string | null;
  ids: string[] | null;
}

// Source IDs belong to the preview map. Optional owner IDs retain their wire forms.
// eslint-disable-next-line no-control-regex -- directory IDs must exclude ASCII control characters.
const idControls = /[\u0000-\u001f\u007f]/;
const contextKey = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const ownerId = /^(?:agt|cfg)_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const commonFields = ["provider", "context", "kind", "sourceId", "agentId", "configurationId"];
const lookupFields = [...commonFields, "query", "cursor"];
const hydrationFields = [...commonFields, "ids"];
// Each Channel Driver declares its lookup context: Teams needs exactly these UUIDs, Slack none.
const teamsContextFields = ["appId", "tenantId", "teamId"];
const uuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// The request schema admits up to 8 named nonsecret strings; the provider's Driver decides which.
function isContext(context: unknown): context is Record<string, string> {
  return (
    typeof context === "object" &&
    context !== null &&
    !Array.isArray(context) &&
    Object.keys(context).length <= 8 &&
    Object.entries(context).every(
      ([key, value]) =>
        contextKey.test(key) &&
        typeof value === "string" &&
        value.length >= 1 &&
        [...value].length <= 200 &&
        !idControls.test(value),
    )
  );
}

// The API answers a context the provider's Driver refuses with field paths and codes only:
// missing fields, then malformed ones, then one entry for any undeclared keys, which it never echoes.
function refusedContext(provider: string | undefined, context: Record<string, string> = {}) {
  const allowed = provider === "msteams" ? teamsContextFields : [];
  return [
    ...allowed
      .filter((key) => context[key] === undefined)
      .map((key) => ({ path: `/context/${key}`, code: "REQUIRED" })),
    ...allowed
      .filter((key) => context[key] !== undefined && !uuid.test(context[key]))
      .map((key) => ({ path: `/context/${key}`, code: "INVALID_FORMAT" })),
    ...(Object.keys(context).some((key) => !allowed.includes(key))
      ? [{ path: "/context", code: "UNKNOWN_FIELD" }]
      : []),
  ];
}

function isLookupBody(body: unknown): body is {
  provider?: string;
  context?: Record<string, string>;
  kind: "users" | "channels";
  sourceId: string;
  agentId?: string;
  configurationId?: string;
  ids?: string[];
  query?: string;
  cursor?: string;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return false;
  }
  if (
    // The API treats an omitted provider as Slack; the preview serves Slack and Teams.
    ("provider" in body && body.provider !== "slack" && body.provider !== "msteams") ||
    !("kind" in body) ||
    (body.kind !== "users" && body.kind !== "channels") ||
    !("sourceId" in body) ||
    typeof body.sourceId !== "string" ||
    !body.sourceId ||
    [...body.sourceId].length > 200 ||
    body.sourceId.includes("\0") ||
    ("context" in body && !isContext(body.context)) ||
    ("agentId" in body && "configurationId" in body)
  ) {
    return false;
  }
  if (
    "agentId" in body &&
    (typeof body.agentId !== "string" ||
      !body.agentId.startsWith("agt_") ||
      !ownerId.test(body.agentId))
  ) {
    return false;
  }
  if (
    "configurationId" in body &&
    (typeof body.configurationId !== "string" ||
      !body.configurationId.startsWith("cfg_") ||
      !ownerId.test(body.configurationId))
  ) {
    return false;
  }
  if ("ids" in body) {
    return (
      Object.keys(body).every((key) => hydrationFields.includes(key)) &&
      Array.isArray(body.ids) &&
      body.ids.length >= 1 &&
      body.ids.length <= 20 &&
      body.ids.every(
        (id: unknown) =>
          typeof id === "string" && id.length >= 1 && [...id].length <= 200 && !idControls.test(id),
      ) &&
      new Set(body.ids).size === body.ids.length
    );
  }
  return (
    Object.keys(body).every((key) => lookupFields.includes(key)) &&
    (!("query" in body) ||
      (typeof body.query === "string" &&
        [...body.query].length <= 200 &&
        !body.query.includes("\0"))) &&
    (!("cursor" in body) ||
      (typeof body.cursor === "string" &&
        body.cursor.length >= 1 &&
        [...body.cursor].length <= 2048 &&
        !body.cursor.includes("\0")))
  );
}

export function serveChannelDirectory(
  body: unknown,
  sources: ReadonlyMap<string, unknown>,
  evidence: { directoryResponses: DirectoryEvidence[] },
): Response {
  if (!isLookupBody(body)) {
    return fixtureError(400, "INVALID_REQUEST", "Malformed channel directory preview request.");
  }
  if (!sources.has(body.sourceId)) {
    return fixtureError(
      400,
      "INVALID_REQUEST",
      "The simulated Credential Source is not in this preview.",
    );
  }
  const refused = refusedContext(body.provider, body.context);
  if (refused.length > 0) {
    return fixtureResponse(
      null,
      400,
      "INVALID_REQUEST",
      {},
      "The directory request does not match this channel provider. Check its settings and retry.",
      refused,
    );
  }
  if (body.provider === "msteams") {
    const candidates =
      body.kind === "users"
        ? [
            { id: "44444444-4444-4444-8444-444444444444", name: "Alex Chen" },
            { id: "55555555-5555-4555-8555-555555555555", name: "Sam Rivers" },
          ]
        : [
            { id: "19:demo@thread.tacv2", name: "General" },
            { id: "19:engineering@thread.tacv2", name: "Engineering" },
          ];
    const query = ("query" in body ? (body.query ?? "") : "").toLowerCase();
    return fixtureResponse({
      workspaceId: "19:demo@thread.tacv2",
      candidates: candidates.filter((candidate) =>
        "ids" in body
          ? body.ids.includes(candidate.id)
          : [candidate.id, candidate.name].some((part) => part.toLowerCase().includes(query)),
      ),
      complete: true,
    });
  }
  const ids = "ids" in body ? body.ids : undefined;
  const query = "query" in body ? body.query : undefined;
  const cursor = "cursor" in body ? body.cursor : undefined;
  if (cursor !== undefined && cursor !== "page-2") {
    return fixtureError(400, "INVALID_REQUEST", "The preview cursor is not recognized.");
  }
  const candidates: ChannelDirectoryResult["candidates"] =
    body.kind === "users"
      ? [
          { id: "UDEMO123", name: "alex.chen", displayName: "Alex Chen" },
          { id: "UDEMO124", name: "alex.ops", displayName: "Alex Chen" },
          { id: "WDEMO125", name: "sam.rivers", displayName: "Sam Rivers" },
          { id: "UDEMO126", name: "riley.park", displayName: "Riley Park" },
          { id: "UDEMO127", name: "morgan.lee", displayName: "Morgan Lee" },
          { id: "UDEMO128", name: "jordan.bell", displayName: "Jordan Bell" },
          { id: "UDEMO129", name: "taylor.reed", displayName: "Taylor Reed" },
          { id: "UDEMO130", name: "casey.wong", displayName: "Casey Wong" },
          { id: "UDEMO131", name: "jamie.stone", displayName: "Jamie Stone" },
        ]
      : [
          { id: "CDEMO123", name: "general" },
          { id: "GDEMO124", name: "incident-private" },
          { id: "CDEMO125", name: "platform" },
          { id: "CDEMO126", name: "releases" },
          { id: "CDEMO127", name: "support" },
          { id: "CDEMO128", name: "design" },
          { id: "CDEMO129", name: "engineering" },
          { id: "CDEMO130", name: "product" },
          { id: "CDEMO131", name: "announcements" },
        ];
  const search = (query ?? "").toLowerCase();
  const matches = candidates.filter((candidate) =>
    ids
      ? ids.includes(candidate.id)
      : [candidate.id, candidate.name, candidate.displayName ?? ""].some((value) =>
          value.toLowerCase().includes(search),
        ),
  );
  const offset = cursor === "page-2" ? 7 : 0;
  const nextCursor = !ids && matches.length > offset + 7 ? "page-2" : undefined;
  evidence.directoryResponses.push({
    kind: body.kind,
    query: query ?? "",
    cursor: cursor ?? null,
    ids: ids ?? null,
  });
  const result: ChannelDirectoryResult = {
    workspaceId: "TDEMO123",
    workspaceName: "Demo workspace",
    candidates: ids ? matches : matches.slice(offset, offset + 7),
    ...(nextCursor ? { nextCursor } : {}),
    complete: !nextCursor,
  };
  return fixtureResponse(result);
}
