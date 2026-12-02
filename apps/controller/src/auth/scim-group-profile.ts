import {
  ScimError,
  scimGroupMemberLimit,
  type ScimGroupFilter,
  type ScimGroupInput,
  type ScimGroupProfile,
  type ScimGroupRecord,
} from "@openclaw-enterprise/occ";
import { message } from "./scim-profile.ts";

export const coreGroup = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const legacyEntraGroup =
  "http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group";
export const entraGroup = "urn:ietf:params:scim:schemas:extension:Microsoft:Entra:2.0:Group";
export const groupRequestBytes = 1024 * 1024;

const groupFields = ["schemas", "id", "externalId", "displayName", "members", "meta", entraGroup];
const extensionFields = ["mailEnabled", "mailNickname", "securityEnabled"];
const memberFields = ["value", "$ref", "type", "display"];
type Fields = Record<string, unknown>;

export interface ScimGroupProjection {
  attributes?: string[];
  excludedAttributes: string[];
}

function invalid(type = "invalidValue"): never {
  throw new ScimError(400, "Invalid SCIM Group representation.", type);
}

function object(value: unknown): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return invalid("invalidSyntax");
  }
  return value as Fields;
}

function text(value: unknown, max = 1024, empty = false): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    (!empty && !value.trim()) ||
    [...value].some(
      (character) => character < " " || character === "\u007f" || /\p{Cs}/u.test(character),
    )
  ) {
    return invalid();
  }
  return value;
}

function fields(value: unknown, allowed: readonly string[]): Fields {
  const entries = Object.entries(object(value));
  if (entries.length > 64) {
    return invalid();
  }
  const result: Fields = Object.create(null);
  for (const [key, entry] of entries) {
    const canonical = allowed.find((name) => name.toLowerCase() === key.toLowerCase());
    if (canonical === undefined) {
      return invalid("invalidPath");
    }
    if (Object.hasOwn(result, canonical)) {
      return invalid("invalidSyntax");
    }
    result[canonical] = entry;
  }
  return result;
}

function schemaIds(value: unknown): string[] {
  if (value === undefined) {
    return [coreGroup];
  }
  if (
    !Array.isArray(value) ||
    value.length > 3 ||
    !value.some((entry) => entry === coreGroup || entry === legacyEntraGroup) ||
    value.some((entry) => ![coreGroup, legacyEntraGroup, entraGroup].includes(entry)) ||
    new Set(value).size !== value.length
  ) {
    return invalid("invalidSyntax");
  }
  return [coreGroup, ...value.filter((entry): entry is string => entry !== coreGroup)];
}

function extension(value: unknown): Fields {
  const result = fields(value, extensionFields);
  for (const [key, entry] of Object.entries(result)) {
    if (entry === null) {
      continue;
    }
    if (key === "mailNickname") {
      result[key] = text(entry, 1024, true);
    } else if (typeof entry === "boolean") {
      result[key] = entry;
    } else if (typeof entry === "string" && /^(true|false)$/i.test(entry)) {
      result[key] = entry.toLowerCase() === "true";
    } else {
      return invalid();
    }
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
    if (type !== undefined && type !== "user") {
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

export function scimGroupInput(
  input: unknown,
  baseUrls: readonly string[],
  current?: ScimGroupRecord,
): ScimGroupInput {
  const body = fields(input, groupFields);
  if (body.id !== undefined) {
    const id = text(body.id, 200);
    if (current !== undefined && id !== current.id) {
      return invalid("mutability");
    }
  }
  const schemas = schemaIds(body.schemas);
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

function groupPath(value: string): { extension?: string; path: string } {
  const schema = [coreGroup, legacyEntraGroup, entraGroup].find((candidate) =>
    [":", "."].some((separator) =>
      value.toLowerCase().startsWith(candidate.toLowerCase() + separator),
    ),
  );
  return {
    ...(schema === entraGroup ? { extension: entraGroup } : {}),
    path: schema === undefined ? value : value.slice(schema.length + 1),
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
): void {
  const parsed = groupPath(inputPath);
  if (parsed.extension !== undefined) {
    const key = extensionFields.find((field) => field.toLowerCase() === parsed.path.toLowerCase());
    if (key === undefined) {
      return invalid("invalidPath");
    }
    const parent = draft[entraGroup] == null ? {} : object(draft[entraGroup]);
    if (operation === "remove") {
      delete parent[key];
    } else {
      parent[key] = value;
    }
    draft[entraGroup] = parent;
    return;
  }
  const filtered = /^members\[value\s+eq\s+("(?:[^"\\]|\\.)*")\]$/i.exec(parsed.path);
  if (filtered !== null) {
    if (operation !== "remove") {
      return invalid("invalidPath");
    }
    let selected: unknown;
    try {
      selected = JSON.parse(filtered[1]!);
    } catch {
      return invalid("invalidPath");
    }
    const id = text(selected, 200);
    draft.members = memberValues(draft.members, baseUrls)
      .filter((member) => member !== id)
      .map((member) => ({ value: member }));
    return;
  }
  const key = groupFields.find((field) => field.toLowerCase() === parsed.path.toLowerCase());
  if (key === undefined) {
    return invalid("invalidPath");
  }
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
    return;
  }
  if (operation === "remove") {
    delete draft[key];
  } else if (operation === "add" && key === entraGroup) {
    draft[key] = { ...object(draft[key] ?? {}), ...object(value) };
  } else {
    draft[key] = value;
  }
}

export function scimGroupPatch(
  input: unknown,
  current: ScimGroupRecord,
  baseUrls: readonly string[],
): ScimGroupInput {
  const body = fields(input, ["schemas", "Operations"]);
  if (
    !Array.isArray(body.schemas) ||
    body.schemas.length !== 1 ||
    body.schemas[0] !== message + "PatchOp" ||
    !Array.isArray(body.Operations) ||
    body.Operations.length === 0 ||
    body.Operations.length > 100
  ) {
    return invalid("invalidSyntax");
  }
  const draft: Fields = {
    ...structuredClone(current.profile),
    externalId: current.externalId,
    members: structuredClone(current.members),
  };
  const addedMembers = new Set<string>();
  for (const entry of body.Operations) {
    const item = fields(entry, ["op", "path", "value"]);
    const operation = text(item.op, 8).toLowerCase();
    if (
      !["add", "replace", "remove"].includes(operation) ||
      (operation !== "remove" && item.value === undefined)
    ) {
      return invalid("invalidSyntax");
    }
    if (item.path === undefined) {
      if (operation === "remove") {
        return invalid("noTarget");
      }
      for (const [path, value] of Object.entries(fields(item.value, groupFields))) {
        edit(draft, operation, path, value, current, baseUrls, true, addedMembers);
      }
    } else {
      edit(draft, operation, text(item.path), item.value, current, baseUrls, false, addedMembers);
    }
  }
  return { ...scimGroupInput(draft, baseUrls, current), addedMembers: [...addedMembers] };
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
        const direct = groupFields.find(
          (field) => field.toLowerCase() === input.trim().toLowerCase(),
        );
        if (direct !== undefined) {
          return direct;
        }
        const parsed = groupPath(input.trim());
        if (parsed.extension !== undefined) {
          const field = extensionFields.find(
            (name) => name.toLowerCase() === parsed.path.toLowerCase(),
          );
          return field === undefined ? invalid("invalidPath") : entraGroup + ":" + field;
        }
        const [name, subAttribute, extra] = parsed.path.split(".");
        const field = groupFields.find(
          (candidate) => candidate.toLowerCase() === name?.toLowerCase(),
        );
        if (field === undefined || extra !== undefined) {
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
        const sub = allowed.find(
          (candidate) => candidate.toLowerCase() === subAttribute.toLowerCase(),
        );
        return sub === undefined ? invalid("invalidPath") : field + "." + sub;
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
  let value: unknown;
  try {
    value = JSON.parse(match[2]!);
  } catch {
    return invalid("invalidFilter");
  }
  const attribute = ["id", "externalId", "displayName"].find(
    (candidate) => candidate.toLowerCase() === match[1]!.toLowerCase(),
  );
  return {
    attribute: (attribute ?? "member") as ScimGroupFilter["attribute"],
    value: text(value, 1024, true),
  };
}

function filters(value: unknown): ScimGroupFilter[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const expression = text(value, 2048);
  const parts: string[] = [];
  let quoted = false;
  let escaped = false;
  let start = 0;
  for (let offset = 0; offset < expression.length; offset++) {
    const character = expression[offset]!;
    if (escaped) {
      escaped = false;
    } else if (quoted && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && /\s/.test(character)) {
      const separator = /^\s+and\s+/i.exec(expression.slice(offset));
      if (separator !== null) {
        parts.push(expression.slice(start, offset));
        offset += separator[0].length - 1;
        start = offset + 1;
        if (parts.length >= 8) {
          return invalid("invalidFilter");
        }
      }
    }
  }
  parts.push(expression.slice(start));
  return parts.map(equality);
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
  function pageNumber(value: unknown, fallback: number, minimum: number): number {
    if (value === undefined) {
      return fallback;
    }
    if (typeof value !== "string" || !/^-?\d{1,15}$/.test(value)) {
      return invalid();
    }
    return Math.max(minimum, Number(value));
  }
  const filter = filters(parameters.filter);
  return {
    start: pageNumber(parameters.startIndex, 1, 1),
    count: Math.min(200, pageNumber(parameters.count, 100, 0)),
    ...(filter === undefined ? {} : { filter }),
    projection: projection(parameters),
  };
}
