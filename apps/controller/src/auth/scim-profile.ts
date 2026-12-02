import { ScimError, type ScimProfile, type ScimUserRecord } from "@openclaw-enterprise/occ";

export const coreUser = "urn:ietf:params:scim:schemas:core:2.0:User";
export const message = "urn:ietf:params:scim:api:messages:2.0:";
export const schemaPrefix = "urn:ietf:params:scim:schemas:core:2.0:";
export const enterprise = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const legacyCore = "urn:scim:schemas:core:2.0";
const legacyEnterprise = "urn:scim:schemas:extension:enterprise:2.0";
const extensions = [enterprise, legacyEnterprise];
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
type Fields = Record<string, unknown>;
function invalid(type = "invalidValue"): never {
  throw new ScimError(400, "Invalid SCIM User representation.", type);
}
function object(inputValue: unknown): Fields {
  if (!inputValue || typeof inputValue !== "object" || Array.isArray(inputValue)) {
    return invalid("invalidSyntax");
  }
  return inputValue as Fields;
}
function stringValue(inputValue: unknown, max = 1024, empty = false): string {
  if (
    typeof inputValue !== "string" ||
    inputValue.length > max ||
    (!empty && !inputValue.trim()) ||
    hasControlOrSurrogate(inputValue) ||
    inputValue.includes("\u007f")
  ) {
    return invalid();
  }
  return inputValue;
}
function hasControlOrSurrogate(value: string): boolean {
  for (const character of value) {
    if (character < " " || /\p{Cs}/u.test(character)) {
      return true;
    }
  }
  return false;
}
function booleanValue(inputValue: unknown): boolean {
  if (typeof inputValue === "boolean") {
    return inputValue;
  }
  if (typeof inputValue === "string" && /^(true|false)$/i.test(inputValue)) {
    return inputValue.toLowerCase() === "true";
  }
  return invalid();
}
function canonical(key: string, allowed: readonly string[], custom = false): string {
  const name = allowed.find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  if (name) {
    return name;
  }
  if (custom && /^custom[a-z0-9_]{1,56}$/i.test(key)) {
    return key;
  }
  return invalid("invalidPath");
}
function fields(input: unknown, allowed: readonly string[], custom = false): Fields {
  const entries = Object.entries(object(input));
  if (entries.length > 64) {
    invalid();
  }
  const output: Fields = Object.create(null);
  for (const [key, value] of entries) {
    const name = canonical(key, allowed, custom);
    if (Object.hasOwn(output, name)) {
      invalid("invalidSyntax");
    }
    output[name] = value;
  }
  return output;
}
function complex(input: unknown, allowed: readonly string[]): Fields {
  const attributes = fields(input, allowed);
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null) {
      continue;
    }
    if (key === "manager") {
      attributes[key] =
        typeof value === "string"
          ? { value: stringValue(value, 512, true) }
          : complex(value, managerFields);
    } else {
      attributes[key] = key === "primary" ? booleanValue(value) : stringValue(value, 1024, true);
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
function schemas(value: unknown): string[] {
  if (value === undefined) {
    return [coreUser];
  }
  if (
    !Array.isArray(value) ||
    value.length > 3 ||
    !value.some((schemaId) => schemaId === coreUser || schemaId === legacyCore) ||
    value.some(
      (schemaId) =>
        schemaId !== coreUser && schemaId !== legacyCore && !extensions.includes(schemaId),
    ) ||
    new Set(value).size !== value.length
  ) {
    invalid("invalidSyntax");
  }
  return [...new Set(value.map((id) => (id === legacyCore ? coreUser : id)))];
}
export function scimInput(input: unknown, current?: ScimUserRecord): ScimProfile {
  const body = fields(input, [...writeFields, "schemas", "id", "meta", "groups", "password"], true);
  const schemaIds = schemas(body.schemas);
  const profile: ScimProfile = {
    schemas: schemaIds,
    userName: stringValue(body.userName, 255),
    active:
      body.active === undefined ? (current?.profile.active ?? true) : booleanValue(body.active),
  };
  for (const [attribute, attributeValue] of Object.entries(body)) {
    if (["schemas", "id", "meta", "groups", "password", "userName", "active"].includes(attribute)) {
      continue;
    }
    if (attribute === "externalId") {
      if (attributeValue != null && attributeValue !== "") {
        profile.externalId = stringValue(attributeValue, 255);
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
          ? { value: stringValue(attributeValue, 512, true) }
          : complex(attributeValue, directoryManagerFields);
    } else if (
      /^custom/i.test(attribute) &&
      ((typeof attributeValue === "number" && Number.isFinite(attributeValue)) ||
        typeof attributeValue === "boolean")
    ) {
      profile[attribute] = attributeValue;
    } else {
      profile[attribute] = stringValue(attributeValue, 1024, true);
    }
  }
  if (Buffer.byteLength(JSON.stringify(profile)) > 65536) {
    invalid();
  }
  return profile;
}

function splitPath(path: string) {
  const prefix = [coreUser, legacyCore, ...extensions].find((candidate) =>
    [":", "."].some((separator) =>
      path.toLowerCase().startsWith(candidate.toLowerCase() + separator),
    ),
  );
  return {
    extension: prefix && extensions.includes(prefix) ? prefix : undefined,
    path: prefix ? path.slice(prefix.length + 1) : path,
  };
}
function edit(draft: Fields, operation: string, inputPath: string, value: unknown) {
  const { extension, path } = splitPath(inputPath);
  const match =
    /^([A-Za-z]\w*)(?:\[(type|value)\s+eq\s+"([^"\\]{0,512})"(?:\s+and\s+primary\s+eq\s+(true|false))?\])?(?:\.([\w$]+))?$/i.exec(
      path,
    );
  if (!match) {
    invalid("invalidPath");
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
        invalid("noTarget");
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
    invalid("invalidPath");
  }
  if (subAttribute) {
    let allowed: readonly string[] | undefined;
    if (key === "name") {
      allowed = nameFields;
    } else if (key === "manager") {
      allowed = extensionSchema ? managerFields : directoryManagerFields;
    }
    if (!allowed) {
      invalid("invalidPath");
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
  const body = fields(input, ["schemas", "Operations"]);
  if (
    !Array.isArray(body.schemas) ||
    body.schemas.length !== 1 ||
    body.schemas[0] !== message + "PatchOp" ||
    !Array.isArray(body.Operations) ||
    !body.Operations.length ||
    body.Operations.length > 100
  ) {
    invalid("invalidSyntax");
  }
  const draft: Fields = { ...structuredClone(current.profile), externalId: current.externalId };
  for (const item of body.Operations) {
    const operationFields = fields(item, ["op", "path", "value"]);
    const operation = stringValue(operationFields.op, 8).toLowerCase();
    if (
      !["add", "replace", "remove"].includes(operation) ||
      (operation !== "remove" && operationFields.value === undefined)
    ) {
      invalid("invalidSyntax");
    }
    if (operationFields.path === undefined) {
      if (operation === "remove") {
        invalid("noTarget");
      }
      for (const [attribute, inputValue] of Object.entries(object(operationFields.value))) {
        edit(draft, operation, attribute, inputValue);
      }
    } else {
      edit(draft, operation, stringValue(operationFields.path), operationFields.value);
    }
  }
  return scimInput(draft, current);
}
export function scimPage(query: unknown) {
  const parameters = fields(query, ["startIndex", "count", "filter"]);
  function pageNumber(inputValue: unknown, fallback: number, min: number) {
    if (inputValue === undefined) {
      return fallback;
    }
    if (typeof inputValue !== "string" || !/^[-]?\d{1,15}$/.test(inputValue)) {
      invalid();
    }
    return Math.max(min, Number(inputValue));
  }
  const start = pageNumber(parameters.startIndex, 1, 1);
  const count = Math.min(200, pageNumber(parameters.count, 100, 0));
  if (parameters.filter === undefined) {
    return { start, count };
  }
  const expression = stringValue(parameters.filter, 2048);
  const parts: string[] = [];
  let quoted = false;
  let escaped = false;
  let inSelector = false;
  let startOffset = 0;
  for (let offset = 0; offset < expression.length; offset++) {
    const character = expression[offset];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) {
      continue;
    }
    if (character === "[") {
      inSelector = true;
    }
    if (character === "]") {
      inSelector = false;
    }
    const separator =
      !inSelector && /\s/.test(character!) && /^\s+and\s+/i.exec(expression.slice(offset));
    if (separator) {
      parts.push(expression.slice(startOffset, offset));
      offset += separator[0].length - 1;
      startOffset = offset + 1;
      if (parts.length >= 8) {
        invalid("invalidFilter");
      }
    }
  }
  parts.push(expression.slice(startOffset));
  return { start, count, filter: parts.map(parseEquality) };
}

function parseEquality(expression: string) {
  const email =
    /^\s*emails?(?:\[type\s+eq\s+"([^"\\]{1,64})"\])?\.value\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(
      expression,
    );
  const attributeMatch =
    /^\s*(id|externalId|userName|active)\s+eq\s+("(?:[^"\\]|\\.)*"|true|false)\s*$/i.exec(
      expression,
    );
  if (!email && !attributeMatch) {
    invalid("invalidFilter");
  }
  let value: unknown;
  try {
    value = JSON.parse((email ?? attributeMatch)![2]!);
  } catch {
    invalid("invalidFilter");
  }
  const attribute = email
    ? ("email" as const)
    : (["id", "externalId", "userName", "active"] as const).find(
        (attribute) => attribute.toLowerCase() === attributeMatch![1]!.toLowerCase(),
      )!;
  if (attribute === "active" ? typeof value !== "boolean" : typeof value !== "string") {
    invalid("invalidFilter");
  }
  if (typeof value === "string" && hasControlOrSurrogate(value)) {
    invalid("invalidFilter");
  }
  return { attribute, value: String(value), ...(email?.[1] ? { emailType: email[1] } : {}) };
}
