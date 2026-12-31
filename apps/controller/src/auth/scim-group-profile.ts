import {
  scimGroupMemberLimit,
  type ScimGroupFilter,
  type ScimGroupInput,
  type ScimGroupProfile,
  type ScimGroupRecord,
} from "@openclaw-enterprise/occ";
import { findField, scimParser, type Fields } from "./scim-parser.ts";

export const legacyEntraGroup =
  "http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group";
export const entraGroup = "urn:ietf:params:scim:schemas:extension:Microsoft:Entra:2.0:Group";
export const groupRequestBytes = 1024 * 1024;

const parser = scimParser("Group", legacyEntraGroup, [entraGroup]);
const { invalid, object, text, fields, canonical } = parser;
export const coreGroup = parser.core;
const groupFields = ["schemas", "id", "externalId", "displayName", "members", "meta", entraGroup];
const extensionFields = ["mailEnabled", "mailNickname", "securityEnabled"];
const memberFields = ["value", "$ref", "type", "display"];

export interface ScimGroupProjection {
  attributes?: string[];
  excludedAttributes: string[];
}

function extension(value: unknown): Fields {
  const result = fields(value, extensionFields);
  for (const [key, entry] of Object.entries(result)) {
    if (entry === null) {
      continue;
    }
    result[key] = key === "mailNickname" ? text(entry, 1024, true) : parser.booleanValue(entry);
  }
  return result;
}

function memberValues(value: unknown, baseUrls: readonly string[]): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    return invalid();
  }
  const members = new Set<string>();
  for (const entry of value) {
    const member = fields(entry, memberFields);
    const id = text(member.value, 200);
    const type = member.type == null ? undefined : text(member.type, 16).toLowerCase();
    if (type === "group") {
      continue;
    }
    // Ping sends "value" for direct users. Keep the same User reference and directory checks.
    if (type !== undefined && type !== "user" && type !== "value") {
      return invalid();
    }
    if (member.display != null) {
      text(member.display, 1024, true);
    }
    if (member.$ref != null) {
      const ref = text(member.$ref, 2048);
      if (
        type === undefined &&
        baseUrls.some((base) => ref === base + "/Groups/" + encodeURIComponent(id))
      ) {
        continue;
      }
      const suffix = "/Users/" + encodeURIComponent(id);
      if (!baseUrls.some((base) => ref === base + suffix)) {
        return invalid();
      }
    }
    members.add(id);
    if (members.size > scimGroupMemberLimit) {
      return invalid();
    }
  }
  return [...members];
}

export function scimGroupInput(input: unknown, baseUrls: readonly string[]): ScimGroupInput {
  return groupInput(fields(input, groupFields), baseUrls);
}

export function scimGroupPut(
  input: unknown,
  current: ScimGroupRecord,
  baseUrls: readonly string[],
) {
  const body = fields(input, groupFields);
  const next = groupInput(body, baseUrls, current);
  return {
    next,
    suppliedExternalId: next.externalId,
    removalWithoutId: !Object.hasOwn(body, "externalId") && Array.isArray(body.members),
  };
}

function groupInput(
  body: Fields,
  baseUrls: readonly string[],
  current?: ScimGroupRecord,
): ScimGroupInput {
  if (body.id !== undefined) {
    const id = text(body.id, 200);
    if (current !== undefined && id !== current.id) {
      return invalid("mutability");
    }
  }
  const schemas = [coreGroup, ...parser.schemas(body.schemas).filter((id) => id !== coreGroup)];
  const displayName = text(body.displayName).trim();
  if ([...displayName].length > 200) {
    return invalid();
  }
  const profile: ScimGroupProfile = {
    schemas,
    displayName,
  };
  if (body[entraGroup] !== undefined) {
    profile[entraGroup] = body[entraGroup] === null ? null : extension(body[entraGroup]);
    if (!schemas.includes(entraGroup)) {
      schemas.push(entraGroup);
    }
  }
  const externalId = body.externalId == null ? undefined : text(body.externalId, 255);
  if (Buffer.byteLength(JSON.stringify({ ...profile, externalId })) > 65536) {
    return invalid();
  }
  return {
    ...(externalId === undefined ? {} : { externalId }),
    profile,
    members: memberValues(body.members, baseUrls),
  };
}

function edit(
  draft: Fields,
  operation: string,
  inputPath: string,
  value: unknown,
  current: ScimGroupRecord,
  baseUrls: readonly string[],
  pathless: boolean,
  addedMembers: Set<string>,
): string | undefined {
  const parsed = parser.splitPath(inputPath);
  if (parsed.extension !== undefined) {
    const key = canonical(parsed.path, extensionFields);
    const parent = draft[entraGroup] == null ? {} : object(draft[entraGroup]);
    if (operation === "remove") {
      delete parent[key];
    } else {
      parent[key] = value;
    }
    draft[entraGroup] = parent;
    return entraGroup;
  }
  const filtered = /^members\[value\s+eq\s+("(?:[^"\\]|\\.)*")\]$/i.exec(parsed.path);
  if (filtered !== null) {
    if (operation !== "remove") {
      return invalid("invalidPath");
    }
    const id = text(parser.json(filtered[1]!, "invalidPath"), 200);
    draft.members = memberValues(draft.members, baseUrls)
      .filter((member) => member !== id)
      .map((member) => ({ value: member }));
    return "members";
  }
  const key = canonical(parsed.path, groupFields);
  if (key === "id") {
    if (operation === "remove" || value !== current.id) {
      return invalid("mutability");
    }
    return;
  }
  if (key === "meta") {
    if (!pathless || operation === "remove") {
      return invalid("mutability");
    }
    return;
  }
  if (key === "schemas" && (!pathless || operation === "remove")) {
    return invalid("mutability");
  }
  if (key === "displayName" && operation === "remove") {
    return invalid("mutability");
  }
  if (key === "members") {
    const existing = memberValues(draft.members, baseUrls);
    const supplied = memberValues(value, baseUrls);
    if (operation !== "remove") {
      for (const id of supplied) {
        addedMembers.add(id);
      }
    }
    let next: string[];
    if (operation === "add") {
      next = [...new Set([...existing, ...supplied])];
    } else if (operation === "replace") {
      next = supplied;
    } else if (value === undefined || value === null) {
      next = [];
    } else {
      const removed = new Set(supplied);
      next = existing.filter((member) => !removed.has(member));
    }
    if (next.length > scimGroupMemberLimit) {
      return invalid();
    }
    draft.members = next.map((member) => ({ value: member }));
    return "members";
  }
  if (operation === "remove") {
    delete draft[key];
  } else if (operation === "add" && key === entraGroup) {
    draft[key] = { ...object(draft[key] ?? {}), ...object(value) };
  } else {
    draft[key] = value;
  }
  return key;
}

export function scimGroupPatch(
  input: unknown,
  current: ScimGroupRecord,
  baseUrls: readonly string[],
) {
  const draft: Fields = {
    ...structuredClone(current.profile),
    externalId: current.externalId,
    members: structuredClone(current.members),
  };
  const addedMembers = new Set<string>();
  const suppliedIds = new Set<unknown>();
  let removalOnly = true;
  for (const { operation, path, value, pathless } of parser.patch(input, groupFields)) {
    const key = edit(draft, operation, path, value, current, baseUrls, pathless, addedMembers);
    if (key === "externalId") {
      suppliedIds.add(draft.externalId);
    } else if (key === "members") {
      removalOnly &&= operation === "remove" || (operation === "replace" && Array.isArray(value));
    } else if (key === "displayName") {
      // A connector may echo the same name before or alongside its roster update.
      removalOnly &&= operation === "replace" && value === current.profile.displayName;
    } else if (key === entraGroup) {
      removalOnly = false;
    }
  }
  const next = { ...groupInput(draft, baseUrls, current), addedMembers: [...addedMembers] };
  return {
    next,
    // Inherited, removed and conflicting IDs cannot confirm the source.
    suppliedExternalId: suppliedIds.size === 1 ? next.externalId : undefined,
    removalWithoutId: suppliedIds.size === 0 && removalOnly,
  };
}

export function scimGroupDeleteId(header: unknown): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  // Node joins repeated headers with commas. A literal comma in an ID is encoded as %2C.
  if (typeof header !== "string" || header.includes(",")) {
    return invalid();
  }
  let id: string;
  try {
    id = decodeURIComponent(header);
  } catch {
    return invalid();
  }
  return text(id, 255);
}

function projectionPaths(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const paths = text(value, 2048).split(",");
  if (paths.length > 64) {
    return invalid();
  }
  return [
    ...new Set(
      paths.map((input) => {
        const direct = findField(input.trim(), groupFields);
        if (direct !== undefined) {
          return direct;
        }
        const parsed = parser.splitPath(input.trim());
        if (parsed.extension !== undefined) {
          return entraGroup + ":" + canonical(parsed.path, extensionFields);
        }
        const [name, subAttribute, extra] = parsed.path.split(".");
        const field = canonical(name!, groupFields);
        if (extra !== undefined) {
          return invalid("invalidPath");
        }
        if (subAttribute === undefined) {
          return field;
        }
        const allowed =
          field === "members"
            ? memberFields
            : field === "meta"
              ? ["resourceType", "created", "lastModified", "location"]
              : [];
        return field + "." + canonical(subAttribute, allowed);
      }),
    ),
  ];
}

function projection(parameters: Fields): ScimGroupProjection {
  const attributes = projectionPaths(parameters.attributes);
  return {
    ...(attributes === undefined ? {} : { attributes }),
    excludedAttributes: projectionPaths(parameters.excludedAttributes) ?? [],
  };
}

export function scimGroupRead(query: unknown): ScimGroupProjection {
  return projection(fields(query, ["attributes", "excludedAttributes"]));
}

export function includesGroupMembers(value: ScimGroupProjection): boolean {
  return (
    !value.excludedAttributes.includes("members") &&
    (value.attributes === undefined ||
      value.attributes.some((path) => path === "members" || path.startsWith("members.")))
  );
}

function equality(expression: string): ScimGroupFilter {
  const match =
    /^\s*(id|externalId|displayName|members\.value)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(
      expression,
    );
  if (match === null) {
    return invalid("invalidFilter");
  }
  const value = parser.json(match[2]!);
  return {
    attribute: findField(match[1]!, ["id", "externalId", "displayName"]) ?? "member",
    value: text(value, 1024, true),
  };
}

export function scimGroupPage(query: unknown): {
  start: number;
  count: number;
  filter?: ScimGroupFilter[];
  projection: ScimGroupProjection;
} {
  const parameters = fields(query, [
    "startIndex",
    "count",
    "filter",
    "attributes",
    "excludedAttributes",
  ]);
  const filter = parser.filter(parameters.filter, equality);
  return {
    ...parser.page(parameters),
    ...filter,
    projection: projection(parameters),
  };
}
