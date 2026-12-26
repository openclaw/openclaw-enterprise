import type {
  AuthorizedScimContext,
  PostgresScimGroups,
  ScimGroupRecord,
} from "@openclaw-enterprise/occ";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  coreGroup,
  entraGroup,
  groupRequestBytes,
  includesGroupMembers,
  scimGroupDeleteId,
  scimGroupInput,
  scimGroupPage,
  scimGroupPatch,
  scimGroupPut,
  scimGroupRead,
  type ScimGroupProjection,
} from "./scim-group-profile.ts";
import { schemaPrefix } from "./scim-parser.ts";
import { attr, identifiers, listResponse } from "./scim-response.ts";

interface ScimGroupRouteService {
  groups: PostgresScimGroups;
  baseUrl: string;
  memberBaseUrls: readonly string[];
  authorized<T>(
    request: FastifyRequest,
    work: (context: AuthorizedScimContext) => Promise<T>,
  ): Promise<T>;
}

export function scimGroupDiscovery(baseUrl: string, displayNameCaseExact: boolean) {
  const schema = {
    schemas: [schemaPrefix + "Schema"],
    id: coreGroup,
    name: "Group",
    description: "Directory-owned Group of directly provisioned human users",
    attributes: [
      ...identifiers,
      attr("displayName", "string", {
        required: true,
        uniqueness: "server",
        caseExact: displayNameCaseExact,
      }),
      attr("members", "complex", {
        multiValued: true,
        subAttributes: [
          attr("value", "string", { caseExact: true, mutability: "immutable" }),
          attr("$ref", "reference", {
            caseExact: true,
            mutability: "immutable",
            referenceTypes: ["User"],
          }),
          attr("type", "string", { mutability: "immutable", canonicalValues: ["User"] }),
          attr("display", "string", { mutability: "readOnly" }),
        ],
      }),
    ],
    meta: {
      resourceType: "Schema",
      location: baseUrl + "/Schemas/" + encodeURIComponent(coreGroup),
    },
  };
  const extensionSchema = {
    schemas: [schemaPrefix + "Schema"],
    id: entraGroup,
    name: "MicrosoftEntraGroup",
    description: "Descriptive Microsoft Entra Group metadata",
    attributes: [
      attr("mailEnabled", "boolean"),
      attr("mailNickname"),
      attr("securityEnabled", "boolean"),
    ],
    meta: {
      resourceType: "Schema",
      location: baseUrl + "/Schemas/" + encodeURIComponent(entraGroup),
    },
  };
  const resource = {
    schemas: [schemaPrefix + "ResourceType"],
    id: "Group",
    name: "Group",
    description: "Directory-owned Group",
    endpoint: "/Groups",
    schema: coreGroup,
    schemaExtensions: [{ schema: entraGroup, required: false }],
    meta: { resourceType: "ResourceType", location: baseUrl + "/ResourceTypes/Group" },
  };
  return { schema, extensionSchema, resource };
}

function projectedComplex(key: string, value: unknown, selection: ScimGroupProjection): unknown {
  const separator = key === entraGroup ? ":" : ".";
  const prefix = key + separator;
  const included = selection.attributes;
  const all = included === undefined || included.includes(key);
  const requested = new Set(
    included?.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length)),
  );
  const excluded = new Set(
    selection.excludedAttributes
      .filter((path) => path.startsWith(prefix))
      .map((path) => path.slice(prefix.length)),
  );
  const project = (entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    return Object.fromEntries(
      Object.entries(entry).filter(
        ([field]) => (all || requested.has(field)) && !excluded.has(field),
      ),
    );
  };
  return Array.isArray(value)
    ? value.map(project).filter((entry) => Object.keys(entry as Record<string, unknown>).length > 0)
    : project(value);
}

function view(
  record: ScimGroupRecord,
  baseUrl: string,
  selection: ScimGroupProjection = { excludedAttributes: [] },
): Record<string, unknown> {
  const full: Record<string, unknown> = {
    ...record.profile,
    id: record.id,
    ...(record.externalId === null ? {} : { externalId: record.externalId }),
    members: record.members.map((member) => ({
      ...member,
      $ref: baseUrl + "/Users/" + encodeURIComponent(member.value),
      type: "User",
    })),
    meta: {
      resourceType: "Group",
      created: new Date(record.created).toISOString(),
      lastModified: new Date(record.modified).toISOString(),
      location: baseUrl + "/Groups/" + encodeURIComponent(record.id),
    },
  };
  const result: Record<string, unknown> = { schemas: record.profile.schemas, id: record.id };
  for (const [key, value] of Object.entries(full)) {
    if (key === "schemas" || key === "id" || selection.excludedAttributes.includes(key)) {
      continue;
    }
    const prefix = key + (key === entraGroup ? ":" : ".");
    if (
      selection.attributes !== undefined &&
      !selection.attributes.some((path) => path === key || path.startsWith(prefix))
    ) {
      continue;
    }
    result[key] = ["members", "meta", entraGroup].includes(key)
      ? projectedComplex(key, value, selection)
      : value;
  }
  return result;
}

export function scimGroupHandlers(service: ScimGroupRouteService) {
  const { groups, baseUrl } = service;
  // A name or target-ID lookup must not supply the pin for a later write.
  function readView(record: ScimGroupRecord, selection: ScimGroupProjection, externalId?: string) {
    const hideId = groups.isPinned(record.profile.displayName) && externalId !== record.externalId;
    return view(hideId ? { ...record, externalId: null } : record, baseUrl, selection);
  }
  const list = async (request: FastifyRequest) => {
    const page = scimGroupPage(request.query);
    const result = await service.authorized(request, (context) =>
      groups.list(
        context,
        page.start,
        page.count,
        page.filter,
        includesGroupMembers(page.projection),
      ),
    );
    const externalId = page.filter?.find((term) => term.attribute === "externalId")?.value;
    const resources = result.records.map((record) => readView(record, page.projection, externalId));
    return listResponse(resources, result.total, page.start);
  };
  const create = async (request: FastifyRequest, reply: FastifyReply) => {
    const input = scimGroupInput(request.body, service.memberBaseUrls);
    const record = await service.authorized(request, (context) => groups.create(context, input));
    const resource = view(record, baseUrl);
    return reply
      .code(201)
      .header("Location", baseUrl + "/Groups/" + encodeURIComponent(record.id))
      .send(resource);
  };
  const read = async (request: FastifyRequest<{ Params: { id: string } }>) => {
    const selection = scimGroupRead(request.query);
    const record = await service.authorized(request, (context) =>
      groups.get(context, request.params.id, includesGroupMembers(selection)),
    );
    return readView(record, selection);
  };
  const change = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const record = await service.authorized(request, (context) => {
      const header = request.headers["x-occ-scim-external-id"];
      if (request.method === "DELETE") {
        return groups.change(context, request.params.id, {
          delete: () => ({
            suppliedExternalId: scimGroupDeleteId(header),
            removalWithoutId: header === undefined && request.body === undefined,
          }),
        });
      }
      const parse = request.method === "PATCH" ? scimGroupPatch : scimGroupPut;
      return groups.change(context, request.params.id, {
        update(current) {
          const change = parse(request.body, current, service.memberBaseUrls);
          return { ...change, removalWithoutId: header === undefined && change.removalWithoutId };
        },
      });
    });
    if (record === null) {
      return reply.code(204).send();
    }
    return reply
      .header("Location", baseUrl + "/Groups/" + encodeURIComponent(record.id))
      .send(view(record, baseUrl));
  };
  return { list, create, read, change, limits: { bodyLimit: groupRequestBytes } };
}
