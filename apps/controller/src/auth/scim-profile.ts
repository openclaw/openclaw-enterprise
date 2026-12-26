import { isDeepStrictEqual } from "node:util";
import type { ScimProfile, ScimUserRecord } from "@openclaw-enterprise/occ";
import { findField, hasControlOrSurrogate, scimParser, type Fields } from "./scim-parser.ts";

export const enterprise = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const legacyCore = "urn:scim:schemas:core:2.0";
const legacyEnterprise = "urn:scim:schemas:extension:enterprise:2.0";
const extensions = [enterprise, legacyEnterprise];
const parser = scimParser("User", legacyCore, extensions);
const { invalid, object, text, booleanValue, canonical, fields } = parser;
export const coreUser = parser.core;
export const scalarFields = [
  "displayName",
  "nickName",
  "title",
  "userType",
  "preferredLanguage",
  "locale",
  "timezone",
  "profileUrl",
];
export const nameFields = [
  "formatted",
  "familyName",
  "givenName",
  "middleName",
  "honorificPrefix",
  "honorificSuffix",
];
export const enterpriseFields = [
  "employeeNumber",
  "costCenter",
  "organization",
  "division",
  "department",
  "manager",
];
const managerFields = ["value", "$ref", "displayName"];
const directoryManagerFields = [...managerFields, "email", "managerId"];
const commonFields = ["type", "primary", "display"];
export const collectionFields: Record<string, readonly string[]> = {
  emails: ["value", ...commonFields],
  phoneNumbers: ["value", ...commonFields],
  photos: ["value", ...commonFields],
  addresses: [
    "formatted",
    "streetAddress",
    "locality",
    "region",
    "postalCode",
    "country",
    ...commonFields,
  ],
  roles: ["value", ...commonFields],
};
const writeFields = [
  "externalId",
  "userName",
  "active",
  "name",
  ...scalarFields,
  ...Object.keys(collectionFields),
  ...extensions,
  "employeeNumber",
  "department",
  "manager",
];
function complex(input: unknown, allowed: readonly string[]): Fields {
  const attributes = fields(input, allowed);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null) {
      continue;
    }
    if (key === "manager") {
      attributes[key] =
        typeof value === "string"
          ? { value: text(value, 512, true) }
          : complex(value, managerFields);
    } else {
      attributes[key] = key === "primary" ? booleanValue(value) : text(value, 1024, true);
    }
  }
  return attributes;
}
function collection(key: string, inputValue: unknown): Fields[] {
  if (!Array.isArray(inputValue) || inputValue.length > 64) {
    return invalid();
  }
  const entries = inputValue.map((entry) => complex(entry, collectionFields[key]!));
  if (entries.filter((entry) => entry.primary === true).length > 1) {
    invalid();
  }
  if (
    key === "emails" &&
    entries.some(
      (entry) =>
        typeof entry.value !== "string" ||
        (entry.value !== "" &&
          (entry.value.trim().length > 254 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(entry.value.trim()))),
    )
  ) {
    invalid();
  }
  return entries;
}
export function scimInput(input: unknown, current?: ScimUserRecord): ScimProfile {
  const body = fields(input, [...writeFields, "schemas", "id", "meta", "groups", "password"], true);
  const schemaIds = [
    ...new Set(parser.schemas(body.schemas).map((id) => (id === legacyCore ? coreUser : id))),
  ];
  const profile: ScimProfile = {
    schemas: schemaIds,
    userName: text(body.userName, 255),
    active:
      body.active === undefined ? (current?.profile.active ?? true) : booleanValue(body.active),
  };
  for (const [attribute, attributeValue] of Object.entries(body)) {
    if (["schemas", "id", "meta", "groups", "password", "userName", "active"].includes(attribute)) {
      continue;
    }
    if (attribute === "externalId") {
      if (attributeValue != null && attributeValue !== "") {
        profile.externalId = text(attributeValue, 255);
      }
      continue;
    }
    if (attributeValue === null) {
      profile[attribute] = null;
    } else if (extensions.includes(attribute)) {
      profile[attribute] = complex(attributeValue, enterpriseFields);
      if (!schemaIds.includes(attribute)) {
        schemaIds.push(attribute);
      }
    } else if (attribute === "name") {
      profile[attribute] = complex(attributeValue, nameFields);
    } else if (Object.hasOwn(collectionFields, attribute)) {
      profile[attribute] = collection(attribute, attributeValue);
    } else if (attribute === "manager") {
      profile[attribute] =
        typeof attributeValue === "string"
          ? { value: text(attributeValue, 512, true) }
          : complex(attributeValue, directoryManagerFields);
    } else if (
      /^custom/i.test(attribute) &&
      ((typeof attributeValue === "number" && Number.isFinite(attributeValue)) ||
        typeof attributeValue === "boolean")
    ) {
      profile[attribute] = attributeValue;
    } else {
      profile[attribute] = text(attributeValue, 1024, true);
    }
  }
  if (Buffer.byteLength(JSON.stringify(profile)) > 65536) {
    invalid();
  }
  return profile;
}

function edit(draft: Fields, operation: string, inputPath: string, value: unknown) {
  const { extension, path } = parser.splitPath(inputPath);
  const match =
    /^([A-Za-z]\w*)(?:\[(type|value)\s+eq\s+"([^"\\]{0,512})"(?:\s+and\s+primary\s+eq\s+(true|false))?\])?(?:\.([\w$]+))?$/i.exec(
      path,
    );
  if (!match) {
    return invalid("invalidPath");
  }
  const [, attributeName, selectorField, expected, primary, subAttribute] = match;
  const extensionSchema =
    extension ??
    (attributeName!.toLowerCase() === "manager" && selectorField ? enterprise : undefined);
  const parent = extensionSchema ? object(draft[extensionSchema] ?? {}) : draft;
  const key = canonical(
    attributeName!,
    extensionSchema
      ? enterpriseFields
      : [...writeFields, "groups", "password", "id", "meta", "schemas"],
    !extensionSchema,
  );
  if (extensionSchema) {
    draft[extensionSchema] = parent;
  }
  if (key === "id" || key === "schemas" || key === "meta") {
    invalid("mutability");
  }
  if (key === "groups" || key === "password") {
    return;
  }
  if (
    selectorField?.toLowerCase() === "value" &&
    key === "manager" &&
    operation === "remove" &&
    !subAttribute
  ) {
    if (parent.manager != null && object(parent.manager).value === expected) {
      delete parent.manager;
    }
    return;
  }
  if ((selectorField || subAttribute) && Object.hasOwn(collectionFields, key)) {
    const allowed = collectionFields[key]!;
    const field = subAttribute ? canonical(subAttribute, allowed) : undefined;
    const items = parent[key] == null ? [] : collection(key, parent[key]);
    const matches = (item: Fields) =>
      (!selectorField ||
        String(item[selectorField.toLowerCase()] ?? "").toLowerCase() ===
          expected?.toLowerCase()) &&
      (primary === undefined || (item.primary ?? false) === booleanValue(primary));
    if (!items.some(matches)) {
      if (operation === "remove") {
        return;
      }
      if (!selectorField) {
        return invalid("noTarget");
      }
      items.push({
        [selectorField.toLowerCase()]: expected,
        ...(primary === undefined ? {} : { primary: booleanValue(primary) }),
      });
    }
    parent[key] = items.flatMap((item) => {
      if (!matches(item)) {
        return [item];
      }
      if (!field) {
        return operation === "remove" ? [] : [object(value)];
      }
      if (operation === "remove") {
        delete item[field];
      } else {
        item[field] = value;
      }
      return [item];
    });
    return;
  }
  if (selectorField) {
    return invalid("invalidPath");
  }
  if (subAttribute) {
    let allowed: readonly string[] | undefined;
    if (key === "name") {
      allowed = nameFields;
    } else if (key === "manager") {
      allowed = extensionSchema ? managerFields : directoryManagerFields;
    }
    if (!allowed) {
      return invalid("invalidPath");
    }
    const field = canonical(subAttribute, allowed);
    const attributes = object(parent[key] ?? {});
    if (operation === "remove") {
      delete attributes[field];
    } else {
      attributes[field] = value;
    }
    parent[key] = attributes;
    return;
  }
  if (operation === "remove") {
    if (key === "active" || key === "userName") {
      invalid("mutability");
    }
    delete parent[key];
  } else if (operation === "add" && Object.hasOwn(collectionFields, key) && Array.isArray(value)) {
    parent[key] = [...(Array.isArray(parent[key]) ? parent[key] : []), ...value];
  } else if (operation === "add" && key === "name") {
    parent[key] = { ...object(parent[key] ?? {}), ...object(value) };
  } else {
    parent[key] = value;
  }
}

export function scimPatch(input: unknown, current: ScimUserRecord): ScimProfile {
  const stored = { ...current.profile };
  if (current.externalId !== null) {
    stored.externalId = current.externalId;
  }
  const draft: Fields = structuredClone(stored);
  for (const { operation, path, value } of parser.patch(input)) {
    edit(draft, operation, path, value);
  }
  // Defaults and the extra byte in "false" can push a stored profile past input limits.
  if (isDeepStrictEqual({ ...draft, active: stored.active }, stored)) {
    return { ...stored, active: booleanValue(draft.active) };
  }
  return scimInput(draft, current);
}
export function scimPage(query: unknown) {
  const parameters = fields(query, ["startIndex", "count", "filter"]);
  return { ...parser.page(parameters), ...parser.filter(parameters.filter, parseEquality) };
}

function parseEquality(expression: string) {
  const email =
    /^\s*emails?(?:\[type\s+eq\s+"([^"\\]{1,64})"\])?\.value\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(
      expression,
    );
  const match =
    email ??
    /^\s*(id|externalId|userName|active)\s+eq\s+("(?:[^"\\]|\\.)*"|true|false)\s*$/i.exec(
      expression,
    );
  if (!match) {
    return invalid("invalidFilter");
  }
  const value = parser.json(match[2]!);
  const attribute = email
    ? ("email" as const)
    : findField(match[1]!, ["id", "externalId", "userName", "active"])!;
  if (attribute === "active" ? typeof value !== "boolean" : typeof value !== "string") {
    invalid("invalidFilter");
  }
  if (typeof value === "string" && hasControlOrSurrogate(value)) {
    invalid("invalidFilter");
  }
  return { attribute, value: String(value), ...(email?.[1] ? { emailType: email[1] } : {}) };
}
