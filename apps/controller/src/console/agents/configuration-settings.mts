import { button, element, field, jsonNumberProblem, setFieldError } from "../dom.mjs";

// The Settings view of an Agent Configuration, generated from the OpenClaw runtime's JSON Schema
// and UI hints over the same document as the Configuration JSON editor. One row across the top
// picks a section; each setting is one compact row, and nested settings wait behind a chevron. A
// dot marks a section that sets something. The form does not check values against the schema: a
// save sends the document as the JSON editor would.

/** The JSON Schema keywords this form reads. */
interface SchemaNode {
  type?: string | readonly string[];
  title?: string;
  description?: string;
  properties?: Readonly<Record<string, SchemaNode>>;
  additionalProperties?: boolean | SchemaNode;
  required?: readonly string[];
  patternProperties?: Readonly<Record<string, SchemaNode>>;
  items?: SchemaNode;
  anyOf?: readonly SchemaNode[];
  oneOf?: readonly SchemaNode[];
  enum?: readonly unknown[];
  const?: unknown;
  default?: unknown;
  minimum?: number;
  minLength?: number;
  pattern?: string;
  format?: string;
}

/** How the runtime presents one setting; fields this form does not read are ignored. */
interface UiHint {
  advanced?: boolean;
  label?: string;
  help?: string;
  order?: number;
  sensitive?: boolean;
  placeholder?: string;
  docsUrl?: string;
}

/** Hints by dotted path, with `*` for a map entry and `[]` (or `.*`) for a list item. */
type UiHints = Readonly<Record<string, UiHint>>;

/** The answer of `GET /namespaces/{namespaceId}/agents/configuration-schema`. */
interface ConfigurationSchema {
  /** The OpenClaw source commit the schema and hints describe. */
  commit: string;
  schema: SchemaNode;
  uiHints: UiHints;
}

type ConfigurationView = "settings" | "json";

type Path = readonly string[];
type Document = Record<string, unknown>;
type Kind =
  | "enum"
  | "bool"
  | "number"
  | "string"
  | "text"
  | "list"
  | "secret"
  | "group"
  | "map"
  | "objlist"
  | "json";
/** One setting, or one level of settings, of the schema. */
interface Field {
  node: SchemaNode;
  path: Path;
  /** Its UI hints key: the path, with `*` for a map entry and `[]` for a list item. */
  hint: string;
  /** Its full name; a row drops the words this shares with its parent's name. */
  label: string;
  /** A named entry or list item: the name of what holds it, for its settings to drop. */
  context?: string;
}

/** What a row shows beside its name, and what waits behind its chevron. */
interface RowParts {
  control?: HTMLElement | null | undefined;
  /** Text beside the name: what the closed row holds. */
  summary?: string | undefined;
  /** The nested rows, built when the row is open. */
  body?: (() => (Node | null)[]) | undefined;
  /** Whether the row starts open. */
  open?: boolean | undefined;
}

interface RowOptions {
  /** The parent's name, whose words the name drops. */
  context?: string;
  /** A named entry or list item: its name. */
  title?: string;
  /** A named entry or list item: removes it, in place of Reset. */
  onRemove?: () => void;
}

interface Section {
  id: string;
  title: string;
  /** Its place among the sections, from the runtime's hint; none sorts after those that have one. */
  order: number;
  /** The top-level keys this section shows. */
  keys: readonly string[];
  /** The level its rows belong to. */
  parent: Field;
  fields: () => Field[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The schema the API answered, or null when the answer is not one this form can read. */
function parseConfigurationSchema(value: unknown): ConfigurationSchema | null {
  if (
    !isRecord(value) ||
    !isRecord(value.runtime) ||
    typeof value.runtime.commit !== "string" ||
    !isRecord(value.schema) ||
    !isRecord(value.schema.properties) ||
    !isRecord(value.uiHints)
  ) {
    return null;
  }
  return {
    commit: value.runtime.commit,
    schema: value.schema as SchemaNode,
    uiHints: value.uiHints as UiHints,
  };
}

// The schema is about 2 MB and the same in every Namespace, so it is kept once read.
let readSchema: ConfigurationSchema | undefined;

/**
 * A page's read of the Configuration schema. The views call the reader when a reader first
 * selects Settings, so a reader of the JSON does not download it. The views of one page share
 * one request. The schema is optional: a failed read answers null and leaves the JSON view, and
 * the next call reads again.
 */
export function configurationSchemaReader(
  read: () => Promise<unknown>,
): () => Promise<ConfigurationSchema | null> {
  let pending: Promise<ConfigurationSchema | null> | undefined;
  return () =>
    (pending ??= readSchema
      ? Promise.resolve(readSchema)
      : read()
          .then(parseConfigurationSchema)
          .catch(() => null)
          .then((loaded) => {
            readSchema = loaded ?? undefined;
            if (!loaded) {
              pending = undefined;
            }
            return loaded;
          }));
}

const SCALARS = new Set(["string", "number", "integer", "boolean"]);
// Kinds whose row shows one control beside the name. Lists and named entries sort after them,
// nested groups last.
const INLINE: ReadonlySet<Kind> = new Set([
  "enum",
  "bool",
  "number",
  "string",
  "text",
  "secret",
  "json",
]);
// Search offers at most this many matches.
const SEARCH_LIMIT = 20;
// A level hides its advanced settings behind a disclosure only when there are this many.
const ADVANCED_MINIMUM = 3;
// Named entries and list items show without a click up to this many.
const OPEN_ENTRIES = 6;
// Top-level keys with no section: the Agent page's Channels and Plugins tabs own `channels` and
// `plugins`, and `$schema` is the document's pointer to its own schema, not a setting.
const HIDDEN_SECTIONS = ["$schema", "channels", "plugins"];
const GENERAL = "*general";
// The line that names keys the schema does not have names at most this many of them.
const UNKNOWN_NAMED = 3;

// The non-null types a node allows: one name, or several for a union type.
function typeOf(node: SchemaNode): string | readonly string[] | undefined {
  if (!Array.isArray(node.type)) {
    return node.type as string | undefined;
  }
  const types = node.type.filter((type) => type !== "null");
  return types.length === 1 ? types[0] : types;
}

// The alternatives of an anyOf or oneOf, flattened, without the null branch.
function alts(node: SchemaNode): SchemaNode[] {
  const branches = node.anyOf ?? node.oneOf ?? [];
  return branches
    .flatMap((branch) => (branch.anyOf || branch.oneOf ? alts(branch) : [branch]))
    .filter((branch) => typeOf(branch) !== "null");
}

function constOf(node: SchemaNode | undefined): unknown {
  if (!node) {
    return undefined;
  }
  if ("const" in node) {
    return node.const;
  }
  return node.enum?.length === 1 ? node.enum[0] : undefined;
}

const isObjectNode = (node: SchemaNode | undefined) => !!node && typeOf(node) === "object";

// An object with fixed properties and no free-form entries.
function isStrictGroup(node: SchemaNode) {
  return (
    isObjectNode(node) &&
    Object.keys(node.properties ?? {}).length > 0 &&
    !node.anyOf &&
    !node.oneOf &&
    !isRecord(node.additionalProperties)
  );
}

// The schema of each entry of an object keyed by name, or undefined for any other node.
function mapValue(node: SchemaNode | undefined): SchemaNode | undefined {
  return node && isObjectNode(node) && !Object.keys(node.properties ?? {}).length
    ? entrySchema(node)
    : undefined;
}

// The schema of an entry the node admits under any name, beside its fixed properties.
function entrySchema(node: SchemaNode): SchemaNode | undefined {
  if (isRecord(node.additionalProperties)) {
    return node.additionalProperties;
  }
  return node.patternProperties ? Object.values(node.patternProperties)[0] : undefined;
}

// One kind per schema shape; each kind has its own control below.
function kindOf(node: SchemaNode | undefined): Kind {
  if (!node || typeof node !== "object") {
    return "json";
  }
  if (node.enum) {
    return "enum";
  }
  if (node.anyOf || node.oneOf) {
    return unionKind(alts(node));
  }
  if ("const" in node) {
    return "enum";
  }
  const type = typeOf(node);
  if (Array.isArray(type)) {
    return type.every((name) => SCALARS.has(name)) ? "text" : "json";
  }
  switch (type) {
    case "boolean":
      return "bool";
    case "integer":
    case "number":
      return "number";
    case "string":
      return "string";
    case "array": {
      const item = kindOf(node.items);
      if (["string", "number", "text", "enum"].includes(item)) {
        return "list";
      }
      return ["group", "map"].includes(item) ? "objlist" : "json";
    }
    case "object":
      if (isStrictGroup(node)) {
        return "group";
      }
      if (mapValue(node)) {
        return "map";
      }
      return node.properties ? "group" : "json";
    default:
      return "json";
  }
}

function unionKind(branches: readonly SchemaNode[]): Kind {
  if (branches.length === 1) {
    return kindOf(branches[0]);
  }
  if (branches.every((branch) => constOf(branch) !== undefined)) {
    return "enum";
  }
  if (branches.every((branch) => typeOf(branch) === "string")) {
    return "string";
  }
  if (branches.every((branch) => SCALARS.has(String(typeOf(branch))))) {
    return "text";
  }
  // Text or an object: the form edits the text. A Secret reference is the one such object that
  // marks its text as a secret. An object value, and any other mix of shapes, is edited as JSON.
  const objects = branches.filter((branch) => typeOf(branch) === "object");
  const text = branches.find((branch) => typeOf(branch) === "string");
  if (text && objects.length > 0 && objects.length === branches.length - 1) {
    return objects.every((branch) => constOf(branch.properties?.source) !== undefined)
      ? "secret"
      : "string";
  }
  if (branches.length === 2 && text && branches.some((branch) => typeOf(branch) === "array")) {
    return "list";
  }
  return "json";
}

const enumValues = (node: SchemaNode): unknown[] =>
  node.enum ? [...node.enum] : "const" in node ? [node.const] : alts(node).map(constOf);

const display = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

function helpOf(node: SchemaNode) {
  return node.description ?? alts(node).find((branch) => branch.description)?.description;
}

// The types a free-text scalar union accepts, so "3" saves as a number and "true" as a boolean.
function scalarTypes(node: SchemaNode): Set<string> {
  const type = typeOf(node);
  if (Array.isArray(type)) {
    return new Set(type);
  }
  return new Set(alts(node).map((branch) => String(typeOf(branch))));
}

// What an emptied text control writes. An empty string is a value of its own where the schema
// admits one ("" disables the acknowledgement reaction, say), and Reset is what removes a
// setting. Where the schema refuses empty text (a minimum length, a format, a pattern that ""
// does not match), or the setting takes no text, empty is unset.
function emptyText(node: SchemaNode): "" | undefined {
  const type = typeOf(node);
  const text =
    type === "string" || (Array.isArray(type) && type.includes("string"))
      ? node
      : alts(node).find((branch) => typeOf(branch) === "string");
  if (!text || (text.minLength ?? 0) > 0 || text.format !== undefined) {
    return undefined;
  }
  return text.pattern === undefined || matchesEmpty(text.pattern) ? "" : undefined;
}

function matchesEmpty(pattern: string) {
  try {
    return new RegExp(pattern, "u").test("");
  } catch {
    return false;
  }
}

// Whether a control of `kind` can show `value`. Another shape (a group or named entries that
// are not an object, a list that is not one, text that is a Secret reference or another object,
// text with a line break, a number or a switch that holds text) is edited as JSON, so the
// control cannot replace, change or hide it.
function fits(kind: Kind, value: unknown) {
  switch (kind) {
    case "group":
    case "map":
      return isRecord(value);
    case "objlist":
      return Array.isArray(value);
    case "list":
      // One value can stand for a list of one.
      return Array.isArray(value) || typeof value !== "object";
    case "number":
      return typeof value === "number";
    case "bool":
      return typeof value === "boolean";
    case "string":
    case "secret":
    case "text":
      // A text box has one line: it drops the line breaks of the text it is given, and the
      // first edit would write the text without them.
      return typeof value === "string"
        ? !/[\r\n]/.test(value)
        : typeof value !== "object" || value === null;
    default:
      return typeof value !== "object" || value === null;
  }
}

function coerceText(node: SchemaNode, raw: string): unknown {
  const types = scalarTypes(node);
  // "007" and an ID longer than a number holds stay text: the number would not read back.
  if (
    (types.has("number") || types.has("integer")) &&
    /^-?\d+(\.\d+)?$/.test(raw) &&
    String(Number(raw)) === raw
  ) {
    return Number(raw);
  }
  if (types.has("boolean") && (raw === "true" || raw === "false")) {
    return raw === "true";
  }
  return raw;
}

function getAt(root: unknown, path: Path): unknown {
  let current = root;
  for (const key of path) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

const pathKey = (path: Path) => JSON.stringify(path);
// Matches the keys of paths under `path`, not `path` itself.
const underKey = (path: Path) => pathKey(path).slice(0, -1) + ",";

// Writes one value into the document (undefined removes it), then removes objects the removal
// left empty, up to the nearest one that `holds` its place.
function setAt(root: Document, path: Path, value: unknown, holds: (path: Path) => boolean) {
  let current: Record<string, unknown> = root;
  for (const key of path.slice(0, -1)) {
    const next = current[key];
    if (next === null || typeof next !== "object") {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }
  const last = path.at(-1);
  if (last === undefined) {
    return;
  }
  if (value !== undefined) {
    current[last] = value;
    return;
  }
  if (Array.isArray(current)) {
    current.splice(Number(last), 1);
    return;
  }
  delete current[last];
  for (let depth = path.length - 1; depth > 0; depth -= 1) {
    const prefix = path.slice(0, depth);
    const parent = getAt(root, prefix.slice(0, -1));
    const node = getAt(root, prefix);
    if (holds(prefix) || !isRecord(parent) || !isRecord(node) || Object.keys(node).length > 0) {
      break;
    }
    delete parent[prefix.at(-1) as string];
  }
}

// The first value a new named entry takes, so it appears in the document at once.
function initialEntry(node: SchemaNode | undefined): unknown {
  if (!node) {
    return {};
  }
  if (node.default !== undefined) {
    return structuredClone(node.default);
  }
  switch (kindOf(node)) {
    case "list":
    case "objlist":
      return [];
    case "bool":
      return false;
    case "number":
      return node.minimum ?? 0;
    case "enum":
      return enumValues(node)[0];
    case "string":
    case "text":
    case "secret":
      return "";
    default:
      return {};
  }
}

// "queueMode" and "web_search" read as "Queue Mode" and "Web Search".
const titleCase = (key: string) =>
  key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

const titleOf = (node: SchemaNode | undefined, key: string) =>
  node?.title ??
  (node ? alts(node).find((branch) => branch.title)?.title : undefined) ??
  titleCase(key);

// The schema of a node's named entries or list items, and how UI hints mark them.
function entryOf(node: SchemaNode): { node: SchemaNode; mark: "*" | "[]" } | undefined {
  const named = mapValue(node);
  if (named) {
    return { node: named, mark: "*" };
  }
  return typeOf(node) === "array" && node.items ? { node: node.items, mark: "[]" } : undefined;
}

const DEFAULT_NOTE = /\s*\((?:default|defaults to):?\s*"?([^()"]*)"?\)/i;

// The one line of help a row shows: the first sentence, without its "(default: …)" note.
function firstSentence(help: string) {
  const text = help.trim().replace(/\s+/g, " ").replace(DEFAULT_NOTE, "");
  const end = text.search(/(?<!\b(?:e\.g|i\.e|etc|vs))[.!?](?= |$)/);
  return end < 0 ? text : text.slice(0, end + 1);
}

// Words that name nothing once the parent's are gone: "Agent List" under Agents is not "List".
const GENERIC_NAMES = new Set(["config", "entries", "items", "list", "options", "settings"]);

// "Gateway Auth Mode" under "Gateway Auth" reads "Mode": a name drops the leading words it
// shares with its parent's.
function shortLabel(label: string, context: string | undefined) {
  const words = label.split(" ");
  const parent = (context ?? "").toLowerCase().split(" ");
  let shared = 0;
  while (shared < words.length - 1) {
    const word = (words[shared] ?? "").toLowerCase();
    const other = parent[shared];
    if (word !== other && `${word}s` !== other && word !== `${other}s`) {
      break;
    }
    shared += 1;
  }
  const rest = words.slice(shared).join(" ");
  return shared === 0 || GENERIC_NAMES.has(rest.toLowerCase())
    ? label
    : rest.charAt(0).toUpperCase() + rest.slice(1);
}

const plural = (count: number, one: string, many: string) =>
  count === 0 ? `No ${many}` : `${count} ${count === 1 ? one : many}`;

// The settings an object or list sets, counted through nested objects.
function countSet(value: unknown): number {
  if (isRecord(value)) {
    return Object.values(value).reduce<number>((total, child) => total + countSet(child), 0);
  }
  return value === undefined ? 0 : 1;
}

// What a closed group holds: whether it is enabled, and how many settings it sets.
function groupSummary(value: unknown) {
  const enabled = isRecord(value) && typeof value.enabled === "boolean" ? value.enabled : null;
  const count = countSet(value) - (enabled === null ? 0 : 1);
  return [enabled === null ? "" : enabled ? "Enabled" : "Disabled", count ? `${count} set` : ""]
    .filter(Boolean)
    .join(" · ");
}

// A list item goes by its id or name, or by the first text it holds.
function itemTitle(item: unknown) {
  const named = isRecord(item)
    ? [item.id, item.name, item.agentId, ...Object.values(item)].find(
        (candidate) => typeof candidate === "string" && candidate !== "",
      )
    : item;
  return named === undefined || typeof named === "object" ? "Untitled item" : display(named);
}

/** One setting the search can offer: a value reachable through fixed groups. */
interface Indexed {
  path: Path;
  /** Names from the section to the setting. */
  crumbs: readonly string[];
  help: string;
  text: string;
}

// Title matches first, then path matches, then description matches.
function rank(index: readonly Indexed[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    return [];
  }
  const scored = index
    .filter((entry) => words.every((word) => entry.text.includes(word)))
    .map((entry) => {
      const title = entry.crumbs.join(" ").toLowerCase();
      const titlePath = `${title} ${entry.path.join(".").toLowerCase()}`;
      const score = title.includes(query.toLowerCase().trim())
        ? 0
        : words.every((word) => title.includes(word))
          ? 1
          : words.every((word) => titlePath.includes(word))
            ? 2
            : 3;
      return { entry, score };
    });
  scored.sort((a, b) => a.score - b.score || a.entry.crumbs.length - b.entry.crumbs.length);
  return scored.slice(0, SEARCH_LIMIT).map(({ entry }) => entry);
}

/**
 * A "?" button and the help it shows or hides: `button` goes beside the setting's name and `info`
 * below it; `more` holds the text. The form draws a row again after each change, so the caller
 * passes `open` and keeps it current through `onToggle`.
 */
function aboutDisclosure(
  label: string,
  text: string,
  { id, open, onToggle }: { id: string; open: boolean; onToggle: (open: boolean) => void },
) {
  const more = element("p", {}, text);
  const info = element("div", { className: "about-info", id, hidden: !open }, more);
  const toggle = button(
    "?",
    () => {
      info.hidden = !info.hidden;
      toggle.setAttribute("aria-expanded", String(!info.hidden));
      onToggle(!info.hidden);
    },
    {
      className: "about-toggle",
      "aria-label": `About ${label}`,
      "aria-expanded": String(open),
      "aria-controls": id,
    },
  );
  return { button: toggle, info, more };
}

let instances = 0;

interface ConfigurationSettingsOptions {
  schema: SchemaNode;
  uiHints: UiHints;
  value: Document;
  readOnly: boolean;
  /** Called with a new document after each edit; omit for a read-only view. */
  onChange?: (next: Document) => void;
  /** Shows the JSON view, which holds the keys the schema does not have. */
  onRequestJson: () => void;
}

interface ConfigurationSettings {
  node: HTMLElement;
  /** The settings search, for the host to place beside its heading; not inside `node`. */
  search: HTMLElement;
  /** Shows another document (an edit made in the JSON view, say). */
  update(value: Document): void;
  setReadOnly(readOnly: boolean): void;
}

/**
 * A Settings form over `value`, generated from `schema`: a section select above one section of
 * compact rows. It opens on the first section that sets something, else on Agents.
 */
function renderConfigurationSettings(options: ConfigurationSettingsOptions): ConfigurationSettings {
  const { schema, uiHints: hints } = options;
  instances += 1;
  const prefix = `configuration-setting-${instances}`;
  const excluded = new Set(HIDDEN_SECTIONS);
  const root: Field = { node: schema, path: [], hint: "", label: "" };
  let current: Document = options.value;
  let readOnly = options.readOnly;
  // What the reader opened or closed: rows by path, "adv:" Advanced settings, "help:" help.
  const toggled = new Map<string, boolean>();
  const newNames = new Map<string, string>();
  const commonMemo = new Map<string, boolean>();
  // What takes focus after the next render: a control by id, or a setting's row.
  let pending: {
    id?: string;
    path?: Path;
    reveal?: boolean;
    /** What had focus when the edit asked. */
    from: Element | null;
  } | null = null;
  const focusAfterRender = (target: { id?: string; path?: Path; reveal?: boolean }) => {
    pending = { ...target, from: document.activeElement };
  };

  const idOf = (path: Path, suffix = "") =>
    `${prefix}-${path.map((key) => encodeURIComponent(key)).join(".")}${suffix}`;
  const isOpen = (key: string, fallback = false) => toggled.get(key) ?? fallback;
  const isSet = (path: Path) => getAt(current, path) !== undefined;
  const hintOf = (field: Field): UiHint | undefined =>
    hints[field.hint] ?? hints[field.hint.replaceAll("[]", ".*")];
  const helpFor = (field: Field) => hintOf(field)?.help ?? helpOf(field.node) ?? "";

  function childOf(parent: Field, key: string, node: SchemaNode, entry?: "*" | "[]"): Field {
    const hint =
      entry === "[]" ? `${parent.hint}[]` : [parent.hint, entry ?? key].filter(Boolean).join(".");
    const field = { node, path: [...parent.path, key], hint, label: key };
    return entry
      ? { ...field, context: parent.context ?? parent.label }
      : { ...field, label: hintOf(field)?.label ?? titleOf(node, key) };
  }

  // The field at each step of a document path; undefined from where the schema has none.
  function resolve(path: Path) {
    let at: Field | undefined = root;
    return path.map((key) => {
      const parent = at;
      const entry = parent && entryOf(parent.node);
      const node =
        parent &&
        [parent.node, ...alts(parent.node)].find((branch) => branch.properties?.[key])
          ?.properties?.[key];
      at =
        parent && entry
          ? childOf(parent, key, entry.node, entry.mark)
          : parent && node
            ? childOf(parent, key, node)
            : undefined;
      return at;
    });
  }

  // A common setting: one a hint marks `advanced: false`, or anything that holds one.
  function isCommon(field: Field, depth = 0): boolean {
    if (hintOf(field)?.advanced === false) {
      return true;
    }
    const known = commonMemo.get(field.hint);
    if (known !== undefined || depth > 8) {
      return known ?? false;
    }
    commonMemo.set(field.hint, false);
    const entry = entryOf(field.node);
    const children = entry
      ? [childOf(field, "*", entry.node, entry.mark)]
      : [field.node, ...alts(field.node)].flatMap((branch) =>
          Object.entries(branch.properties ?? {}).map(([key, node]) => childOf(field, key, node)),
        );
    const common = children.some((child) => isCommon(child, depth + 1));
    commonMemo.set(field.hint, common);
    return common;
  }

  // The runtime's default, when the schema declares it or the help text notes it.
  function defaultOf(field: Field): unknown {
    if (field.node.default !== undefined) {
      return field.node.default;
    }
    const noted = DEFAULT_NOTE.exec(helpFor(field))?.[1]?.trim();
    return noted === "true" ? true : noted === "false" ? false : noted || undefined;
  }

  // An unset setting takes the runtime's default: named when known.
  function placeholder(field: Field) {
    const fallback = defaultOf(field);
    return (
      hintOf(field)?.placeholder ??
      (fallback === undefined ? "Default" : `Default (${display(fallback)})`)
    );
  }

  // An emptied group goes with its last setting. A named entry, a list item, and an object the
  // reader chose over a simple value (Custom, Detailed) stay.
  function holds(path: Path) {
    const fields = resolve(path);
    const own = fields.at(-1);
    const parent = path.length > 1 ? fields.at(-2) : root;
    return (
      !!own &&
      !!parent &&
      (!["group", "map"].includes(kindOf(own.node)) || kindOf(parent.node) !== "group")
    );
  }

  // The list at `path` as a handler finds it. An edit commits as its control loses focus to the
  // click the handler answers, so the list the rows were drawn from can lack that edit.
  function listAt(path: Path): unknown[] {
    const value = getAt(current, path);
    return Array.isArray(value) ? value : value === undefined ? [] : [value];
  }

  // Puts a value in the document and tells the host, without drawing the rows again. A text
  // control calls it as the reader types, so the host's unsaved-work guard has the value before
  // the control loses focus, and the control being typed in stays.
  function track(path: Path, value: unknown) {
    const next = structuredClone(current);
    setAt(next, path, value, holds);
    current = next;
    options.onChange?.(next);
  }

  function commit(path: Path, value: unknown) {
    track(path, value);
    renderDue = true;
    if (!pointerDown) {
      setTimeout(renderIfDue);
    }
  }

  // Follows what the reader types in a text or number control. Each keystroke goes to the
  // document at once, an emptied box that unsets its setting too. The next keystroke would add
  // the key again at the end of its group, so it starts from the document before the box was
  // emptied: the key keeps its place in the JSON. The rows are drawn again when the reader
  // presses Enter or leaves the box. The browser sends no change event when the text ends as it
  // began (typed, then cleared), so leaving the box settles the value too.
  function trackTyping(
    input: HTMLInputElement,
    path: Path,
    typed: () => unknown,
    valid = () => true,
  ) {
    let typing = false;
    // The value when the reader began to type.
    let start: unknown;
    // The documents before and after the emptied box removed its key.
    let emptied: { before: Document; after: Document } | undefined;
    input.addEventListener("input", () => {
      if (!typing) {
        start = getAt(current, path);
        typing = true;
      }
      if (!valid()) {
        // Text that is no value ("12e") leaves the setting as it was, not at the digits typed
        // before it, which the reader did not choose.
        emptied = undefined;
        if (getAt(current, path) !== start) {
          track(path, start);
        }
        return;
      }
      const value = typed();
      if (value === undefined) {
        const before = emptied?.before ?? current;
        track(path, value);
        emptied = { before, after: current };
        return;
      }
      // Another writer (the host, after it rewrote the JSON) leaves a newer document.
      if (emptied && current === emptied.after) {
        current = emptied.before;
      }
      emptied = undefined;
      track(path, value);
    });
    input.addEventListener("change", () => {
      if (valid()) {
        typing = false;
        commit(path, typed());
      }
    });
    input.addEventListener("blur", () => {
      if (typing && valid()) {
        typing = false;
        commit(path, typed());
      }
    });
  }

  // Forgets what was open under `path`: its items moved, or its settings changed.
  function forget(path: Path) {
    const under = underKey(path);
    for (const key of [...toggled.keys()]) {
      if (key.includes(under)) {
        toggled.delete(key);
      }
    }
  }

  // The settings of one level. A group with a single setting shows that setting in its place.
  function childFields(parent: Field, skip?: string): Field[] {
    const fixed = parent.node.properties ?? {};
    // A group can also admit entries under any name: the ones the document has get a row.
    const entry = entrySchema(parent.node);
    const value = getAt(current, parent.path);
    const named =
      entry && isRecord(value)
        ? Object.keys(value)
            .filter((key) => !Object.hasOwn(fixed, key))
            .map((key) => childOf(parent, key, entry, "*"))
        : [];
    const fields = Object.entries(fixed)
      .filter(([key]) => key !== skip && !(parent === root && excluded.has(key)))
      .map(([key, node]) => {
        let field = childOf(parent, key, node);
        for (;;) {
          const value = getAt(current, field.path);
          const only = Object.entries(field.node.properties ?? {});
          const [innerKey, innerNode] = only[0] ?? [];
          if (
            kindOf(field.node) !== "group" ||
            only.length !== 1 ||
            innerKey === undefined ||
            innerNode === undefined ||
            (value !== undefined && !isRecord(value))
          ) {
            return field;
          }
          const inner = childOf(field, innerKey, innerNode);
          // A setting the schema does not name takes its group's name with it.
          const titled = hintOf(inner)?.label ?? innerNode.title;
          field = titled ? inner : { ...inner, label: `${field.label} ${inner.label}` };
        }
      });
    return [...fields, ...named];
  }

  // Controls first, then lists and named entries, then nested groups. Within each: Enabled, the
  // runtime's own order, common before advanced, then by name.
  function ordered(fields: readonly Field[]) {
    const shape = (field: Field) => {
      const kind = kindOf(field.node);
      return INLINE.has(kind) ? 0 : kind === "group" ? 2 : 1;
    };
    return [...fields].sort(
      (a, b) =>
        shape(a) - shape(b) ||
        Number(b.path.at(-1) === "enabled") - Number(a.path.at(-1) === "enabled") ||
        (hintOf(a)?.order ?? Infinity) - (hintOf(b)?.order ?? Infinity) ||
        Number(isCommon(b)) - Number(isCommon(a)) ||
        a.label.localeCompare(b.label),
    );
  }

  const properties = schema.properties ?? {};
  const top = Object.entries(properties)
    .filter(([key]) => !excluded.has(key))
    .map(([key, node]) => childOf(root, key, node));
  // A top-level group is a section. The other top-level values share General.
  const ownsSection = (field: Field) => kindOf(field.node) === "group";
  const loose = top.filter((field) => !ownsSection(field));
  // The sections in the runtime's own order (the hints' `order`), then the rest by name.
  const sections: Section[] = [
    ...top.filter(ownsSection).map((field) => ({
      id: field.path[0] ?? "",
      title: field.label,
      order: hintOf(field)?.order ?? Infinity,
      keys: [field.path[0] ?? ""],
      parent: field,
      // A section whose value is not an object shows that value as one row to edit in JSON:
      // a setting written under it would replace it.
      fields: () => {
        const value = current[field.path[0] ?? ""];
        return value === undefined || fits("group", value) ? childFields(field) : [field];
      },
    })),
    ...(loose.length
      ? [
          {
            id: GENERAL,
            title: "General",
            order: Infinity,
            keys: loose.map((field) => field.path[0] ?? ""),
            parent: root,
            fields: () => loose,
          },
        ]
      : []),
  ].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  const sectionOf = (key: string | undefined) =>
    sections.find((section) => key !== undefined && section.keys.includes(key));
  // Whether the document sets something in a section: its option then carries a dot.
  const sets = (section: Section) => section.keys.some((key) => current[key] !== undefined);
  // The section shown: at first the first one that sets something, else Agents.
  let active =
    (sections.find(sets) ?? sections.find((section) => section.id === "agents") ?? sections[0])
      ?.id ?? "";

  // Every setting the search can offer, listed when the reader first searches.
  let index: Indexed[] | undefined;
  function searchIndex() {
    if (index) {
      return index;
    }
    const found: Indexed[] = [];
    (function walk(parent: Field, crumbs: readonly string[]) {
      for (const [key, node] of Object.entries(parent.node.properties ?? {})) {
        if (parent === root && excluded.has(key)) {
          continue;
        }
        const field = childOf(parent, key, node);
        const trail = [...crumbs, field.label];
        if (kindOf(node) === "group") {
          walk(field, trail);
          continue;
        }
        const help = helpFor(field);
        found.push({
          path: field.path,
          crumbs: trail,
          help: firstSentence(help),
          text: [trail.join(" "), field.path.join("."), help].join("\n").toLowerCase(),
        });
      }
    })(root, []);
    index = found;
    return found;
  }

  // Keys the schema does not have: no section has a row for them, so this line names them.
  const unknownNote = element("p", { className: "configuration-unknown", hidden: true });
  // One select picks the section the rows below show.
  const sectionSelect = element(
    "select",
    { id: `${prefix}-section` },
    ...sections.map((section) => element("option", { value: section.id }, section.title)),
  );
  sectionSelect.addEventListener("change", () => show(sectionSelect.value));
  const sectionDocs = element("span", { className: "configuration-section-docs" });
  const list = element("div", {
    className: "configuration-settings-list",
    role: "group",
    tabindex: "-1",
  });
  const search = searchBox();
  const container = element(
    "div",
    { className: "configuration-settings" },
    unknownNote,
    element(
      "div",
      { className: "configuration-picker" },
      field({ label: "Section", control: sectionSelect }),
      sectionDocs,
    ),
    list,
  );

  // An edit commits as its control loses focus, often to a click or Tab aimed at another row.
  // Drawing the rows again at once would take that row from under the click and drop the new
  // focus, so the drawing an edit asks for waits until the pointer is up and focus has moved.
  let pointerDown = false;
  let renderDue = false;
  const renderIfDue = () => {
    if (renderDue) {
      render();
    }
  };
  const release = () => {
    pointerDown = false;
    // Either event ends the press. The other listener would keep this form after it is gone.
    document.removeEventListener("pointerup", release, { capture: true });
    document.removeEventListener("pointercancel", release, { capture: true });
    setTimeout(renderIfDue);
  };
  container.addEventListener(
    "pointerdown",
    () => {
      pointerDown = true;
      document.addEventListener("pointerup", release, { capture: true, once: true });
      document.addEventListener("pointercancel", release, { capture: true, once: true });
    },
    true,
  );
  // A select's list can take the pointer and its release with it. A choice in a select, or a
  // key, shows that no press is held.
  container.addEventListener(
    "change",
    (event) => {
      if (pointerDown && event.target instanceof HTMLSelectElement) {
        release();
      }
    },
    true,
  );
  container.addEventListener(
    "keydown",
    () => {
      if (pointerDown) {
        release();
      }
    },
    true,
  );

  function show(id: string) {
    active = id;
    render();
  }

  // Opens a setting inside its section: its ancestors, and the Advanced settings that hold it.
  function jump(path: Path) {
    active = sectionOf(path[0])?.id ?? active;
    resolve(path).forEach((field, depth) => {
      const prefixPath = path.slice(0, depth + 1);
      if (field && !isCommon(field) && !isSet(prefixPath)) {
        // A group shown in place of its parent sits one level further up.
        toggled.set(`adv:${pathKey(path.slice(0, depth))}`, true);
        toggled.set(`adv:${pathKey(path.slice(0, Math.max(depth - 1, 0)))}`, true);
      }
      if (depth < path.length - 1) {
        toggled.set(pathKey(prefixPath), true);
      }
    });
    focusAfterRender({ path, reveal: true });
    render();
  }

  // The search over every setting; choosing a match opens it in its section.
  function searchBox() {
    const id = `${prefix}-search`;
    const listId = `${id}-results`;
    const input = element("input", {
      type: "search",
      id,
      className: "configuration-search-input",
      role: "combobox",
      "aria-label": "Search settings",
      "aria-autocomplete": "list",
      "aria-expanded": "false",
      "aria-controls": listId,
      autocomplete: "off",
      spellcheck: "false",
      placeholder: "Search settings",
    });
    const results = element("ul", {
      id: listId,
      className: "configuration-search-results",
      role: "listbox",
      hidden: true,
    });
    let shown: Indexed[] = [];
    let chosen = -1;
    function close() {
      shown = [];
      chosen = -1;
      results.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
    function highlight(next: number) {
      chosen = next;
      results.querySelectorAll("li").forEach((item, i) => {
        item.setAttribute("aria-selected", String(i === chosen));
      });
      if (chosen >= 0) {
        input.setAttribute("aria-activedescendant", `${listId}-${chosen}`);
        results.children[chosen]?.scrollIntoView({ block: "nearest" });
      }
    }
    function pick(entry: Indexed) {
      input.value = "";
      close();
      jump(entry.path);
    }
    function find() {
      shown = rank(searchIndex(), input.value);
      results.replaceChildren(
        ...(shown.length
          ? shown.map((entry, i) => {
              const item = element(
                "li",
                { id: `${listId}-${i}`, role: "option", "aria-selected": "false" },
                element(
                  "span",
                  { className: "configuration-search-title" },
                  entry.crumbs.slice(1).join(" › ") || (entry.crumbs[0] ?? ""),
                  element(
                    "span",
                    { className: "hint" },
                    ` in ${sectionOf(entry.path[0])?.title ?? ""}${isSet(entry.path) ? " · set" : ""}`,
                  ),
                ),
                entry.help
                  ? element("span", { className: "configuration-search-help" }, entry.help)
                  : null,
              );
              // Choosing with the pointer keeps focus in the input until the setting takes it.
              item.addEventListener("mousedown", (event) => event.preventDefault());
              item.addEventListener("click", () => pick(entry));
              return item;
            })
          : input.value.trim()
            ? [element("li", { className: "hint", role: "presentation" }, "No settings match.")]
            : []),
      );
      results.hidden = !results.children.length;
      input.setAttribute("aria-expanded", String(shown.length > 0));
      highlight(shown.length ? 0 : -1);
    }
    input.addEventListener("input", find);
    input.addEventListener("blur", close);
    input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (results.hidden) {
          find();
          return;
        }
        const move = event.key === "ArrowDown" ? 1 : -1;
        highlight(shown.length ? (chosen + move + shown.length) % shown.length : -1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        const entry = shown[chosen];
        if (entry) {
          pick(entry);
        }
      } else if (event.key === "Escape" && !results.hidden) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    return element("div", { className: "configuration-search" }, input, results);
  }

  function select(
    id: string,
    choices: readonly { value: string; label: string; selected: boolean; disabled?: boolean }[],
    onSelect: (value: string) => void,
    attributes: Record<string, string> = {},
  ) {
    const control = element(
      "select",
      { id, disabled: readOnly, ...attributes },
      ...choices.map((choice) =>
        element(
          "option",
          { value: choice.value, selected: choice.selected, disabled: choice.disabled ?? false },
          choice.label,
        ),
      ),
    );
    control.addEventListener("change", () => onSelect(control.value));
    return control;
  }

  function textInput(id: string, value: unknown, placeholderText: string, type = "text") {
    return element("input", {
      type,
      id,
      value: value === undefined || value === null ? "" : display(value),
      placeholder: placeholderText,
      disabled: readOnly,
      autocomplete: "off",
      spellcheck: "false",
    });
  }

  // A value the schema does not offer still shows, selected, so the form never hides it.
  function currentChoice(known: boolean, value: unknown) {
    return value === undefined || known
      ? []
      : [
          {
            value: "__current",
            label: `${display(value)} (not allowed)`,
            selected: true,
            disabled: true,
          },
        ];
  }

  // A few buttons, one pressed. With nothing set, the runtime's default is marked when known.
  function segments(
    id: string,
    label: string,
    choices: readonly { label: string; pressed: boolean; marked?: boolean; pick: () => void }[],
  ) {
    return element(
      "div",
      { id, className: "configuration-segments", role: "group", "aria-label": label },
      ...choices.map((choice, i) =>
        button(choice.label, choice.pick, {
          id: `${id}-${i}`,
          "aria-pressed": String(choice.pressed),
          disabled: readOnly,
          ...(choice.marked ? { className: "is-default", title: "The default" } : {}),
        }),
      ),
    );
  }

  // The single control of a setting that has one.
  function control(field: Field, value: unknown, kind: Kind, label: string): HTMLElement {
    const { node, path } = field;
    const id = idOf(path);
    const fallback = defaultOf(field);
    switch (kind) {
      case "enum": {
        const values = enumValues(node);
        const at = values.findIndex((option) => option === value);
        if (
          values.length <= 3 &&
          values.every((option) => display(option).length <= 12) &&
          (value === undefined || at >= 0)
        ) {
          return segments(
            id,
            label,
            values.map((option, i) => ({
              label: display(option),
              pressed: i === at,
              marked: value === undefined && option === fallback,
              pick: () => commit(path, option),
            })),
          );
        }
        return select(
          id,
          [
            { value: "", label: placeholder(field), selected: value === undefined },
            ...currentChoice(at >= 0, value),
            ...values.map((option, i) => ({
              value: String(i),
              label: display(option),
              selected: i === at,
            })),
          ],
          (choice) => commit(path, choice === "" ? undefined : values[Number(choice)]),
        );
      }
      case "bool": {
        // Unset, the switch shows the default, dimmed; Reset returns to it.
        const input = element("input", {
          type: "checkbox",
          role: "switch",
          id,
          className: `configuration-switch${value === undefined ? " is-default" : ""}`,
          checked: typeof value === "boolean" ? value : fallback === true,
          disabled: readOnly,
        });
        input.addEventListener("change", () => commit(path, input.checked));
        return input;
      }
      case "number": {
        const input = textInput(id, value, placeholder(field), "number");
        // No range or whole-number check here: the API validates the value on save.
        input.step = "any";
        const typed = () => (input.value.trim() === "" ? undefined : Number(input.value));
        trackTyping(input, path, typed, () => !input.validity.badInput);
        input.addEventListener("change", () => {
          if (input.validity.badInput) {
            setFieldError(input, "Enter a number.");
          }
        });
        return input;
      }
      case "string":
      case "secret":
      case "text": {
        const secret = kind === "secret" || hintOf(field)?.sensitive === true;
        const input = textInput(
          id,
          value,
          // An empty string that is set is not the default.
          value === "" ? "Empty" : placeholder(field),
          secret ? "password" : "text",
        );
        const typed = () => {
          // Text is kept as typed: spaces around a value, such as an environment value, can matter.
          const text = input.value;
          if (text === "") {
            // No one keeps an empty credential: an emptied box removes it.
            return secret ? undefined : emptyText(node);
          }
          return kind === "text" ? coerceText(node, text) : text;
        };
        trackTyping(input, path, typed);
        return input;
      }
      default: {
        // No control fits this shape, so the row sends the reader to the JSON view. The row's
        // label points at the button, so the button names both.
        const action = readOnly ? "View in JSON" : "Edit in JSON";
        return button(action, options.onRequestJson, {
          tone: "link",
          id,
          "aria-label": `${action}: ${label}`,
        });
      }
    }
  }

  // A list of values as chips. Suggestions come from the schema only: the values it allows.
  function suggestions(node: SchemaNode): string[] {
    const items =
      node.items ?? alts(node).find((branch) => typeOf(branch) === "array")?.items ?? {};
    const fixed = (items.enum ?? alts(items).map(constOf)).filter(
      (x) => x !== undefined && (typeof x !== "object" || x === null),
    );
    return [...new Set(fixed.map(display))];
  }

  // `name` names the text box where the row's label does not: in an opened list.
  function chips(field: Field, value: unknown, name?: string) {
    const { node, path } = field;
    const items: unknown[] = Array.isArray(value) ? value : value === undefined ? [] : [value];
    const id = idOf(path);
    const box = element("div", { className: "configuration-chips" });
    items.forEach((item, index) => {
      box.append(
        element(
          "span",
          { className: "configuration-chip" },
          display(item),
          readOnly
            ? null
            : button(
                "×",
                () => {
                  // The last value removed leaves an empty list, which the runtime can read
                  // otherwise than no list (no skills, not every skill). Reset removes the list.
                  focusAfterRender({ id });
                  commit(
                    path,
                    listAt(path).filter((_, i) => i !== index),
                  );
                },
                { className: "configuration-chip-remove", "aria-label": `Remove ${display(item)}` },
              ),
        ),
      );
    });
    if (readOnly) {
      if (!items.length) {
        box.append(
          element(
            "span",
            { className: "configuration-row-summary" },
            value === undefined ? placeholder(field) : "Empty",
          ),
        );
      }
      // A read-only list has no input; its label points at the chips.
      box.id = id;
      return box;
    }
    const listId = `${id}-choices`;
    const input = element("input", {
      type: "text",
      id,
      list: listId,
      autocomplete: "off",
      spellcheck: "false",
      ...(name ? { "aria-label": name } : {}),
      // An empty list still reads as a list, not as one text value. One that is set says so.
      placeholder: Array.isArray(value) && !value.length ? "Empty. Add a value…" : "Add a value…",
    });
    const itemType = typeOf(node.items ?? {});
    function addItem() {
      // Text is kept as typed: spaces around an argument, or an argument of spaces, can matter.
      const raw = input.value;
      const trimmed = raw.trim();
      const numbers = itemType === "number" || itemType === "integer";
      input.value = "";
      if (!raw || (numbers && !trimmed)) {
        return;
      }
      const entry = numbers && /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : raw;
      // A list can repeat a value (two "-e" arguments, say), so one it holds is added again.
      // A list that outgrows its row carries on in its opened editor.
      toggled.set(pathKey(path), true);
      focusAfterRender({ id });
      commit(path, [...listAt(path), entry]);
    }
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addItem();
      }
    });
    input.addEventListener("change", addItem);
    box.append(
      input,
      element(
        "datalist",
        { id: listId },
        ...suggestions(node)
          .filter((option) => !items.includes(option))
          .map((option) => element("option", { value: option })),
      ),
    );
    return box;
  }

  // The last resort: the setting's own JSON.
  function levelRows(parent: Field, fields: readonly Field[]): Node[] {
    const context = parent.context ?? parent.label;
    const rowOf = (field: Field) => settingRow(field, { context });
    const sorted = ordered(fields);
    const main = sorted.filter((field) => isCommon(field) || isSet(field.path));
    const rest = sorted.filter((field) => !main.includes(field));
    if (!main.length || rest.length < ADVANCED_MINIMUM) {
      return sorted.map(rowOf);
    }
    const key = `adv:${pathKey(parent.path)}`;
    const open = isOpen(key);
    const toggle = button(
      `Advanced settings (${rest.length})`,
      () => {
        toggled.set(key, !open);
        render();
      },
      {
        id: idOf(parent.path, "-advanced"),
        className: "configuration-row-toggle configuration-advanced",
        "aria-expanded": String(open),
      },
    );
    return [...main.map(rowOf), toggle, ...(open ? rest.map(rowOf) : [])];
  }

  // The rows behind a group-shaped value's chevron. `skip` is a key the row's control owns.
  const groupRows = (field: Field, node: SchemaNode, skip?: string) => {
    const level = { ...field, node };
    return levelRows(level, childFields(level, skip));
  };

  // Named entries (an object keyed by name): each a row, then a name box that adds another.
  function mapParts(field: Field, value: unknown, label: string): RowParts {
    const { node, path } = field;
    const entry = mapValue(node) ?? {};
    const values = isRecord(value) ? value : {};
    const names = Object.keys(values);
    const key = pathKey(path);
    const addKey = `add:${key}`;
    const newId = idOf(path, "-new");
    function addRow() {
      const nameInput = element("input", {
        type: "text",
        id: newId,
        value: newNames.get(key) ?? "",
        placeholder: "Name",
        "aria-label": `New ${label} entry name`,
        autocomplete: "off",
        spellcheck: "false",
      });
      nameInput.addEventListener("input", () => {
        newNames.set(key, nameInput.value);
        setFieldError(nameInput, "");
      });
      function refusalOf(name: string) {
        if (!name) {
          return "Enter a name first.";
        }
        if (Object.hasOwn(values, name)) {
          return "That name already exists.";
        }
        // An assignment to this name sets an object's prototype, not an entry.
        return name === "__proto__" ? "Enter another name." : "";
      }
      function addEntry() {
        const name = nameInput.value.trim();
        const refusal = refusalOf(name);
        if (refusal) {
          setFieldError(nameInput, refusal);
          return;
        }
        const entryPath = [...path, name];
        newNames.delete(key);
        toggled.delete(addKey);
        toggled.set(pathKey(entryPath), true);
        focusAfterRender({ path: entryPath });
        commit(entryPath, initialEntry(entry));
      }
      nameInput.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          addEntry();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          toggled.delete(addKey);
          focusAfterRender({ path });
          render();
        }
      });
      return element(
        "div",
        { className: "configuration-entry-add" },
        nameInput,
        button("Add", addEntry, { size: "sm" }),
      );
    }
    return {
      // No entries that are set are not the default.
      summary:
        isRecord(value) && !names.length ? "Empty" : plural(names.length, "entry", "entries"),
      control: readOnly
        ? null
        : button(
            "Add entry",
            () => {
              toggled.set(key, true);
              toggled.set(addKey, true);
              focusAfterRender({ id: newId });
              render();
            },
            { size: "sm", id: idOf(path, "-add"), "aria-label": `Add to ${label}` },
          ),
      open: names.length > 0 && names.length <= OPEN_ENTRIES,
      body: () => [
        ...names.map((name) =>
          settingRow(childOf(field, name, entry, "*"), {
            // The entries that stay, also when none does: Reset removes the setting.
            onRemove() {
              const now = getAt(current, path);
              commit(
                path,
                Object.fromEntries(
                  Object.entries(isRecord(now) ? now : {}).filter(([key]) => key !== name),
                ),
              );
            },
          }),
        ),
        readOnly || !isOpen(addKey) ? null : addRow(),
      ],
    };
  }

  // A list of objects: each item a row named by its id or name.
  function listParts(field: Field, value: unknown, label: string): RowParts {
    const { path } = field;
    const items = Array.isArray(value) ? value : [];
    const itemSchema = field.node.items ?? {};
    return {
      summary:
        Array.isArray(value) && !items.length ? "Empty" : plural(items.length, "item", "items"),
      control: readOnly
        ? null
        : button(
            "Add item",
            () => {
              const now = listAt(path);
              const itemPath = [...path, String(now.length)];
              toggled.set(pathKey(path), true);
              toggled.set(pathKey(itemPath), true);
              focusAfterRender({ path: itemPath });
              commit(path, [...now, initialEntry(itemSchema)]);
            },
            { size: "sm", id: idOf(path, "-add"), "aria-label": `Add to ${label}` },
          ),
      open: items.length > 0 && items.length <= OPEN_ENTRIES,
      body: () =>
        items.map((item, index) =>
          settingRow(childOf(field, String(index), itemSchema, "[]"), {
            title: itemTitle(item),
            onRemove() {
              // Items after this one move up, so none keeps another's open rows.
              forget(path);
              // The items that stay, also when none does: Reset removes the setting.
              commit(
                path,
                listAt(path).filter((_, i) => i !== index),
              );
            },
          }),
        ),
    };
  }

  function rowParts(field: Field, value: unknown, kind: Kind, label: string): RowParts {
    switch (kind) {
      case "group":
        return { summary: groupSummary(value), body: () => groupRows(field, field.node) };
      case "map":
        return mapParts(field, value, label);
      case "objlist":
        return listParts(field, value, label);
      case "list": {
        // A couple of short values fit the row; more wait behind the chevron.
        const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
        return items.length <= 2 && items.map(display).join("").length <= 20
          ? { control: chips(field, value) }
          : {
              summary: plural(items.length, "value", "values"),
              body: () => [chips(field, value, label)],
            };
      }
      default:
        return { control: control(field, value, kind, label) };
    }
  }

  function docsLink(field: Field) {
    const url = hintOf(field)?.docsUrl;
    return url && /^https:\/\//.test(url)
      ? element("a", { href: url, target: "_blank", rel: "noreferrer" }, "Documentation")
      : null;
  }

  // One setting in one compact row: its name and a line of help, its control or summary, and
  // Reset. The ? opens the full help; a chevron opens nested settings.
  function settingRow(field: Field, shown: RowOptions = {}): HTMLElement {
    const { path } = field;
    const value = getAt(current, path);
    const natural = kindOf(field.node);
    const kind = value === undefined || fits(natural, value) ? natural : "json";
    const id = idOf(path);
    const key = pathKey(path);
    const label = shown.title ?? shortLabel(field.label, shown.context);
    const help = helpFor(field);
    const sentence = firstSentence(help);
    const parts = rowParts(field, value, kind, label);
    const open = !!parts.body && isOpen(key, parts.open);
    const toggle = () => {
      toggled.set(key, !open);
      render();
    };
    const name = parts.body
      ? element(
          "button",
          {
            type: "button",
            id: `${id}-toggle`,
            className: "configuration-row-toggle",
            "aria-expanded": String(open),
            title: path.join("."),
          },
          element("span", {}, label),
        )
      : element("label", { for: id, title: path.join(".") }, label);
    const infoKey = `help:${key}`;
    const fallback = defaultOf(field);
    const docs = docsLink(field);
    const about = aboutDisclosure(label, help, {
      id: `${id}-info`,
      open: isOpen(infoKey),
      onToggle: (showing) => toggled.set(infoKey, showing),
    });
    about.button.id = `${id}-about`;
    about.more.hidden = !help;
    about.info.append(
      element(
        "p",
        {},
        element("code", {}, path.join(".")),
        fallback === undefined ? null : ` · Default: ${display(fallback)}`,
        docs ? " · " : null,
        docs,
      ),
    );
    const action = readOnly
      ? null
      : shown.onRemove
        ? button("×", shown.onRemove, {
            id: `${id}-remove`,
            className: "configuration-row-action",
            "aria-label": `Remove ${label}`,
            title: "Remove",
          })
        : value !== undefined
          ? button(
              "↺",
              () => {
                focusAfterRender({ path });
                commit(path, undefined);
              },
              {
                id: `${id}-reset`,
                className: "configuration-row-action",
                "aria-label": `Reset ${label} to default`,
                title: "Reset to default",
              },
            )
          : null;
    const main = element(
      "div",
      { className: `configuration-row-main${parts.body ? " is-openable" : ""}` },
      element(
        "div",
        { className: "configuration-row-text" },
        element("div", { className: "configuration-row-name" }, name, about.button),
        sentence
          ? element("p", { className: "configuration-row-help", id: `${id}-help` }, sentence)
          : null,
      ),
      element(
        "div",
        { className: "configuration-row-control" },
        parts.summary
          ? element("span", { className: "configuration-row-summary" }, parts.summary)
          : null,
        parts.control ?? null,
      ),
      element("div", { className: "configuration-row-actions" }, action),
    );
    if (parts.body) {
      name.addEventListener("click", toggle);
      // The whole row opens it, except where a click already means something.
      main.addEventListener("click", (event) => {
        if (
          event.target instanceof Element &&
          !event.target.closest("button, a, input, select, textarea, label")
        ) {
          toggle();
        }
      });
    }
    const target = main.querySelector<HTMLElement>(`[id="${id}"]`);
    if (target) {
      if (parts.body) {
        target.setAttribute("aria-label", label);
      }
      if (sentence) {
        target.setAttribute("aria-describedby", `${id}-help`);
      }
    }
    return element(
      "div",
      { className: "configuration-row", "data-path": path.join("."), "data-kind": kind },
      main,
      about.info,
      open
        ? element("div", { className: "configuration-row-body" }, ...(parts.body?.() ?? []))
        : null,
    );
  }

  // The keys the document sets that the schema has no setting for, through groups, named
  // entries and the items of a list of objects.
  function unknownKeys(parent: Field = root): string[] {
    const value = getAt(current, parent.path);
    const within = (child: Field) =>
      ["group", "map", "objlist"].includes(kindOf(child.node)) ? unknownKeys(child) : [];
    if (Array.isArray(value)) {
      const item = parent.node.items;
      return item
        ? value.flatMap((_, index) => within(childOf(parent, String(index), item, "[]")))
        : [];
    }
    return Object.keys(isRecord(value) ? value : {})
      .filter((key) => !(parent === root && excluded.has(key)))
      .flatMap((key) => {
        const fixed = parent.node.properties?.[key];
        const node = fixed ?? entrySchema(parent.node);
        return node
          ? within(childOf(parent, key, node, fixed ? undefined : "*"))
          : [[...parent.path, key].join(".")];
      });
  }

  function renderUnknown() {
    const keys = unknownKeys();
    unknownNote.hidden = keys.length === 0;
    if (!keys.length) {
      unknownNote.replaceChildren();
      return;
    }
    const one = keys.length === 1;
    const named = keys.slice(0, UNKNOWN_NAMED).join(", ");
    const more = keys.length > UNKNOWN_NAMED ? ` and ${keys.length - UNKNOWN_NAMED} more` : "";
    unknownNote.replaceChildren(
      `${one ? "1 setting is" : `${keys.length} settings are`} not in this runtime's schema: ${named}${more}. Edit ${one ? "it" : "them"} in JSON.`,
      button("Open JSON", options.onRequestJson, { tone: "link", id: `${prefix}-open-json` }),
    );
  }

  // The picker: the section select, each option marked where its section sets something, and the
  // shown section's documentation.
  function renderPicker() {
    sections.forEach((section, at) => {
      const text = `${section.title}${sets(section) ? " •" : ""}`;
      const option = sectionSelect.options[at];
      if (option && option.textContent !== text) {
        option.textContent = text;
      }
    });
    sectionSelect.value = active;
    const section = sections.find((candidate) => candidate.id === active);
    const docs = section && section.parent !== root ? docsLink(section.parent) : null;
    sectionDocs.replaceChildren(...(docs ? [docs] : []));
    sectionDocs.hidden = !docs;
    list.setAttribute("aria-label", section ? `${section.title} settings` : "Settings");
  }

  function render() {
    renderDue = false;
    const before = document.activeElement;
    const focused = before instanceof HTMLElement && container.contains(before) ? before.id : "";
    renderUnknown();
    const section = sections.find((candidate) => candidate.id === active);
    renderPicker();
    list.replaceChildren(...(section ? levelRows(section.parent, section.fields()) : []));
    // A render can come after the edit that asked for focus: it waits for the pointer and a
    // timer. A reader who has moved on since then, to the search say, keeps their place.
    const target =
      pending && (before === pending.from || before === document.body || before === null)
        ? pending
        : null;
    pending = null;
    if (target?.path) {
      const row = list.querySelector<HTMLElement>(
        `[data-path="${CSS.escape(target.path.join("."))}"]`,
      );
      const main = row?.querySelector<HTMLElement>(":scope > .configuration-row-main");
      if (target.reveal) {
        row?.classList.add("is-target");
        row?.scrollIntoView({ block: "center" });
      }
      (
        main?.querySelector<HTMLElement>(
          ".configuration-row-control :is(input, select, textarea, button):not(:disabled)",
        ) ??
        main?.querySelector<HTMLElement>(".configuration-row-toggle") ??
        list
      ).focus({ preventScroll: true });
    } else if (target?.id ?? focused) {
      (document.getElementById(target?.id ?? focused) ?? list).focus({ preventScroll: true });
    }
    outsideForms(container);
  }
  // A setting is no field of a form around the view: Enter in one changes the setting and does
  // not submit that form, which does not check it either.
  function outsideForms(root: Element) {
    for (const control of root.querySelectorAll("input, select, textarea")) {
      control.setAttribute("form", "");
    }
  }

  outsideForms(search);
  render();
  return {
    node: container,
    search,
    update(value) {
      current = value;
      render();
    },
    setReadOnly(next) {
      if (next !== readOnly) {
        readOnly = next;
        render();
      }
    },
  };
}

// The view a reader last chose, for the next Configuration view on this page load.
let preferredView: ConfigurationView = "json";

/**
 * The Settings card's one header row: its heading, the settings search, and the Settings | JSON
 * switch. `read` gets the schema when a reader first selects Settings (about 2 MB, which a
 * reader of the JSON does not need); a failed read says so under the row and the next press
 * reads again. `onSelect` shows a view's content and returns false to keep the current view. A
 * host whose surroundings already name the document passes `heading` false.
 */
function configurationHead(
  read: () => Promise<ConfigurationSchema | null>,
  onSelect: (view: ConfigurationView) => boolean,
  heading = true,
) {
  let shown: ConfigurationView = "json";
  let reading = false;
  const search = element("div", { className: "configuration-head-search", hidden: true });
  const buttons = {
    settings: button("Settings", () => select("settings"), { "aria-pressed": "false" }),
    json: button("JSON", () => select("json"), { "aria-pressed": "true" }),
  };
  const note = element("p", {
    className: "hint configuration-head-note",
    role: "status",
    hidden: true,
  });
  function show(view: ConfigurationView) {
    shown = view;
    search.hidden = view !== "settings";
    buttons.settings.setAttribute("aria-pressed", String(view === "settings"));
    buttons.json.setAttribute("aria-pressed", String(view === "json"));
  }
  // The schema, once this view or another has read it.
  function schema() {
    if (readSchema && !buttons.settings.title) {
      buttons.settings.title = `Generated from the OpenClaw schema for runtime ${readSchema.commit.slice(0, 7)}`;
    }
    return readSchema ?? null;
  }
  // Reads the schema, then calls `then`. One read at a time: a second press waits for the first.
  function load(then: () => void) {
    if (reading) {
      return;
    }
    reading = true;
    buttons.settings.setAttribute("aria-busy", "true");
    void read().then((answer) => {
      reading = false;
      buttons.settings.removeAttribute("aria-busy");
      note.hidden = answer !== null;
      note.textContent = "";
      if (!answer) {
        // A status that appears with its text is often not read out: the text follows.
        setTimeout(() => {
          note.textContent =
            "The Console cannot read the runtime schema. Select Settings to try again.";
        });
      } else if (node.isConnected) {
        // A card that the page replaced while the read ran shows nothing.
        then();
      }
    });
  }
  // A reader's choice, remembered when the view changes. A view that the form itself opens
  // (Edit in JSON) passes `remember` false.
  function select(view: ConfigurationView, remember = true) {
    if (view === shown) {
      return;
    }
    if (view === "settings" && !schema()) {
      load(() => select(view, remember));
      return;
    }
    if (onSelect(view)) {
      if (remember) {
        preferredView = view;
      }
      show(view);
    }
  }
  const node = element(
    "div",
    { className: "configuration-head" },
    heading ? element("h2", {}, "Settings") : null,
    search,
    element(
      "div",
      {
        className: "configuration-view-switch",
        role: "group",
        "aria-label": "Configuration editor",
      },
      buttons.settings,
      buttons.json,
    ),
    note,
  );
  return {
    node,
    /** Where the host puts the form's search once it builds the form. */
    search,
    schema,
    view: () => shown,
    select,
    /** Marks a view the host has already shown, without recording a choice. */
    show,
    focusTarget: () => buttons[shown],
  };
}

/**
 * A read-only Configuration: `json` (the native document) with a Settings view beside it. The
 * host places `head` (the card's header row), `json` and `settings`. The form is built when a
 * reader first chooses Settings.
 */
export function readOnlyConfigurationViews({
  value,
  json,
  schema,
}: {
  value: Document;
  json: HTMLElement;
  schema: () => Promise<ConfigurationSchema | null>;
}) {
  const settings = element("div", { hidden: true });
  const head = configurationHead(schema, (view) => {
    const loaded = head.schema();
    if (view === "settings" && loaded && !settings.hasChildNodes()) {
      const form = renderConfigurationSettings({
        schema: loaded.schema,
        uiHints: loaded.uiHints,
        value,
        readOnly: true,
        onRequestJson() {
          head.select("json", false);
          head.focusTarget().focus({ preventScroll: true });
        },
      });
      settings.replaceChildren(form.node);
      head.search.replaceChildren(form.search);
    }
    json.hidden = view !== "json";
    settings.hidden = view !== "settings";
    return true;
  });
  // The view the reader last chose. They chose Settings with the schema read, so this reads
  // nothing.
  head.select(preferredView);
  return { head: head.node, settings };
}

/**
 * The Settings view of a Configuration that `editor` holds as JSON text. Each change in Settings
 * writes the editor and dispatches its `input` event, so the host's checks and unsaved-edit
 * guard are the JSON editor's own. The host places `head` (the header row), `json` (the editor's
 * field, which it passes in) and `settings`, and calls `sync` after it writes the editor itself.
 * The form is built when Settings first shows.
 */
export function editableConfigurationViews({
  editor,
  json,
  schema,
  heading = true,
  isCurrent,
  onUnreadable,
}: {
  editor: HTMLTextAreaElement;
  json: HTMLElement;
  schema: () => Promise<ConfigurationSchema | null>;
  heading?: boolean;
  /** False once the host's page is gone, when a late schema is dropped. */
  isCurrent: () => boolean;
  /** The reader chose Settings while the JSON cannot be read: say so under the editor. */
  onUnreadable: (message: string) => void;
}) {
  const settings = element("div", { hidden: true });
  let form: ConfigurationSettings | undefined;
  // The editor text the form shows.
  let shown: string | undefined;
  // Keep the reviver traversal so Settings still leaves deeply nested drafts in JSON.
  function parse(): Document | undefined {
    try {
      const parsed: unknown = JSON.parse(editor.value, (_key, value: unknown) => {
        if (typeof value === "number" && !Number.isFinite(value)) {
          throw new RangeError("number out of range");
        }
        return value;
      });
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  // Shows a view's content. Settings needs the schema and JSON it can read.
  function reveal(view: ConfigurationView, report = false) {
    if (view === "settings") {
      const loaded = head.schema();
      if (!loaded) {
        return false;
      }
      // Even an unrelated setting rewrites the whole draft, including unknown keys.
      const parsed = parse();
      const problem = parsed && jsonNumberProblem(editor.value);
      if (!parsed || problem) {
        if (report) {
          onUnreadable(problem ?? "Correct the Configuration JSON before you switch to Settings.");
        }
        return false;
      }
      if (form) {
        form.update(parsed);
      } else {
        form = renderConfigurationSettings({
          schema: loaded.schema,
          uiHints: loaded.uiHints,
          value: parsed,
          readOnly: editor.readOnly || editor.disabled,
          onChange(next) {
            shown = editor.value = JSON.stringify(next, null, 2);
            editor.dispatchEvent(new Event("input", { bubbles: true }));
            // The host's input handling can rewrite what Settings wrote.
            sync();
          },
          onRequestJson() {
            // The form sends the reader to the JSON for one setting: not a choice of view.
            show("json");
            editor.focus({ preventScroll: true });
          },
        });
        settings.replaceChildren(form.node);
        head.search.replaceChildren(form.search);
      }
      shown = editor.value;
    }
    json.hidden = view !== "json";
    settings.hidden = view !== "settings";
    return true;
  }
  const head = configurationHead(schema, (view) => isCurrent() && reveal(view, true), heading);
  // A view the host chooses, not the reader: the choice is not remembered.
  function show(view: ConfigurationView) {
    if (reveal(view)) {
      head.show(view);
    }
  }
  // The view the reader last chose. They chose Settings with the schema read, so this reads
  // nothing.
  show(preferredView);
  // Settings follows editor text it did not write; text it cannot read shows as JSON.
  function sync() {
    if (head.view() === "settings" && editor.value !== shown && !reveal("settings")) {
      show("json");
    }
  }
  return {
    head: head.node,
    settings,
    view: head.view,
    show,
    /** Shows the view the reader last chose. */
    showPreferred: () => show(preferredView),
    sync,
    setReadOnly: (readOnly: boolean) => form?.setReadOnly(readOnly),
    /** What takes focus when the editor opens: the editor, or the pressed Settings switch. */
    focusTarget: () => (head.view() === "settings" ? head.focusTarget() : editor),
  };
}
