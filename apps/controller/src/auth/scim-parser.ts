import { ScimError } from "@openclaw-enterprise/occ";

export const message = "urn:ietf:params:scim:api:messages:2.0:";
export const schemaPrefix = "urn:ietf:params:scim:schemas:core:2.0:";
export type Fields = Record<string, unknown>;

export function hasControlOrSurrogate(value: string): boolean {
  for (const character of value) {
    if (character < " " || /\p{Cs}/u.test(character)) {
      return true;
    }
  }
  return false;
}

export function findField<T extends string>(key: string, allowed: readonly T[]) {
  const folded = key.toLowerCase();
  return allowed.find((name) => name.toLowerCase() === folded);
}

export function scimParser(
  resource: "User" | "Group",
  legacy: string,
  extensions: readonly string[],
) {
  const core = schemaPrefix + resource;
  const schemaIds = [core, legacy, ...extensions];

  function invalid(type = "invalidValue"): never {
    throw new ScimError(400, "Invalid SCIM " + resource + " representation.", type);
  }

  function object(value: unknown): Fields {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      invalid("invalidSyntax");
    }
    return value as Fields;
  }

  function text(value: unknown, max = 1024, empty = false): string {
    if (
      typeof value !== "string" ||
      value.length > max ||
      (!empty && !value.trim()) ||
      hasControlOrSurrogate(value) ||
      value.includes("\u007f")
    ) {
      invalid();
    }
    return value;
  }

  function booleanValue(value: unknown) {
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string" && /^(true|false)$/i.test(value)) {
      return value.toLowerCase() === "true";
    }
    return invalid();
  }

  function canonical(key: string, allowed: readonly string[], custom = false): string {
    const name = findField(key, allowed);
    if (name !== undefined) {
      return name;
    }
    return custom && /^custom[a-z0-9_]{1,56}$/i.test(key) ? key : invalid("invalidPath");
  }

  function fields(input: unknown, allowed: readonly string[], custom = false): Fields {
    const entries = Object.entries(object(input));
    if (entries.length > 64) {
      invalid();
    }
    const result: Fields = Object.create(null);
    for (const [key, value] of entries) {
      const name = canonical(key, allowed, custom);
      if (Object.hasOwn(result, name)) {
        invalid("invalidSyntax");
      }
      result[name] = value;
    }
    return result;
  }

  function schemas(value: unknown): string[] {
    if (value === undefined) {
      return [core];
    }
    if (
      !Array.isArray(value) ||
      value.length > 3 ||
      !value.some((id) => id === core || id === legacy) ||
      value.some((id) => !schemaIds.includes(id)) ||
      new Set(value).size !== value.length
    ) {
      invalid("invalidSyntax");
    }
    return value;
  }

  function splitPath(path: string) {
    const folded = path.toLowerCase();
    const prefix = schemaIds.find(
      (id) =>
        folded.startsWith(id.toLowerCase() + ":") || folded.startsWith(id.toLowerCase() + "."),
    );
    return {
      extension: prefix && extensions.includes(prefix) ? prefix : undefined,
      path: prefix ? path.slice(prefix.length + 1) : path,
    };
  }

  function* patch(input: unknown, pathlessFields?: readonly string[]) {
    const body = fields(input, ["schemas", "Operations"]);
    if (
      !Array.isArray(body.schemas) ||
      body.schemas.length !== 1 ||
      body.schemas[0] !== message + "PatchOp" ||
      !Array.isArray(body.Operations) ||
      body.Operations.length === 0 ||
      body.Operations.length > 100
    ) {
      invalid("invalidSyntax");
    }
    for (const item of body.Operations) {
      const { op, path, value } = fields(item, ["op", "path", "value"]);
      const operation = text(op, 8).toLowerCase();
      if (
        !["add", "replace", "remove"].includes(operation) ||
        (operation !== "remove" && value === undefined)
      ) {
        invalid("invalidSyntax");
      }
      if (path !== undefined) {
        yield { operation, path: text(path), value, pathless: false };
        continue;
      }
      if (operation === "remove") {
        invalid("noTarget");
      }
      const attributes = pathlessFields ? fields(value, pathlessFields) : object(value);
      for (const [key, entry] of Object.entries(attributes)) {
        yield { operation, path: key, value: entry, pathless: true };
      }
    }
  }

  function pageNumber(value: unknown, fallback: number, min: number) {
    if (value === undefined) {
      return fallback;
    }
    if (typeof value !== "string" || !/^-?\d{1,15}$/.test(value)) {
      invalid();
    }
    return Math.max(min, Number(value));
  }

  function page(parameters: Fields) {
    return {
      start: pageNumber(parameters.startIndex, 1, 1),
      count: Math.min(200, pageNumber(parameters.count, 100, 0)),
    };
  }

  function json(value: string, error = "invalidFilter"): unknown {
    try {
      return JSON.parse(value);
    } catch {
      return invalid(error);
    }
  }

  function filter<T>(value: unknown, equality: (term: string) => T): { filter?: T[] } {
    if (value === undefined) {
      return {};
    }
    const expression = text(value, 2048);
    const parts: string[] = [];
    let quoted = false;
    let inSelector = false;
    let start = 0;
    for (let i = 0; i < expression.length; i++) {
      const char = expression[i]!;
      if (quoted && char === "\\") {
        i++;
      } else if (char === '"') {
        quoted = !quoted;
      } else if (!quoted && resource === "User" && (char === "[" || char === "]")) {
        inSelector = char === "[";
      } else if (!quoted && !inSelector && /\s/.test(char)) {
        const separator = /^\s+and\s+/i.exec(expression.slice(i));
        if (separator) {
          parts.push(expression.slice(start, i));
          if (parts.length >= 8) {
            invalid("invalidFilter");
          }
          i += separator[0].length - 1;
          start = i + 1;
        }
      }
    }
    parts.push(expression.slice(start));
    return { filter: parts.map(equality) };
  }

  return {
    core,
    invalid,
    object,
    text,
    booleanValue,
    canonical,
    fields,
    schemas,
    splitPath,
    patch,
    page,
    json,
    filter,
  };
}
