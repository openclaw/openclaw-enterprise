import { button, element, field, setFieldError } from "../dom.mjs";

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
  | "variant"
  | "choiceobj"
  | "shortlong"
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
 * A page's read of the Configuration schema: `read` asks the API at most once for the page. The
 * schema is optional, so a failed read answers null and leaves the JSON view only; the next page
 * reads again.
 */
export function configurationSchemaReader(read: () => Promise<unknown>) {
  let pending: Promise<ConfigurationSchema | null> | undefined;
  return () =>
    (pending ??= readSchema
      ? Promise.resolve(readSchema)
      : read()
          .then((answer) => {
            const loaded = parseConfigurationSchema(answer);
            readSchema = loaded ?? undefined;
            return loaded;
          })
          .catch(() => null));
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
  "variant",
  "choiceobj",
  "shortlong",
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

// The property whose fixed value tells object branches apart ("kind", "type", ...).
function discriminator(branches: readonly SchemaNode[]): string | undefined {
  if (branches.length < 2 || !branches.every((branch) => branch.properties)) {
    return undefined;
  }
  return Object.keys(branches[0]?.properties ?? {}).find((key) =>
    branches.every((branch) => constOf(branch.properties?.[key]) !== undefined),
  );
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
      return ["group", "variant", "map"].includes(item) ? "objlist" : "json";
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
  const objects = branches.filter((branch) => typeOf(branch) === "object");
  const text = branches.find((branch) => typeOf(branch) === "string");
  const others = branches.filter((branch) => typeOf(branch) !== "object");
  if (
    objects.length === 1 &&
    objects[0]?.properties &&
    others.length > 0 &&
    others.every((branch) => typeOf(branch) === "boolean" || constOf(branch) !== undefined)
  ) {
    return "choiceobj";
  }
  if (
    text &&
    objects.length > 0 &&
    objects.every((branch) => constOf(branch.properties?.source) !== undefined)
  ) {
    return "secret";
  }
  if (!text && objects.length === branches.length && discriminator(objects)) {
    return "variant";
  }
  if (branches.length === 2 && text && objects.length === 1 && objects[0]?.properties) {
    return "shortlong";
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
  count === 0 ? "None" : `${count} ${count === 1 ? one : many}`;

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
  let pending: { id?: string; path?: Path; reveal?: boolean } | null = null;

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

  function commit(path: Path, value: unknown) {
    const next = structuredClone(current);
    setAt(next, path, value, holds);
    current = next;
    options.onChange?.(next);
    renderDue = true;
    if (!pointerDown) {
      setTimeout(renderIfDue);
    }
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
      fields: () => childFields(field),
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
    pending = { path, reveal: true };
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
    choices: readonly {
      label: string;
      pressed: boolean;
      marked?: boolean;
      /** Why the choice cannot be picked now. */
      unavailable?: string;
      pick: () => void;
    }[],
  ) {
    return element(
      "div",
      { id, className: "configuration-segments", role: "group", "aria-label": label },
      ...choices.map((choice, i) =>
        button(choice.label, choice.pick, {
          id: `${id}-${i}`,
          "aria-pressed": String(choice.pressed),
          disabled: readOnly || !!choice.unavailable,
          ...(choice.marked ? { className: "is-default", title: "The default" } : {}),
          ...(choice.unavailable ? { title: choice.unavailable } : {}),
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
          values.every((option) => display(option).length <= 10) &&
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
        input.addEventListener("change", () => {
          if (input.validity.badInput) {
            setFieldError(input, "Enter a number.");
            return;
          }
          commit(path, input.value.trim() === "" ? undefined : Number(input.value));
        });
        return input;
      }
      case "string":
      case "text": {
        const input = textInput(
          id,
          value,
          placeholder(field),
          hintOf(field)?.sensitive ? "password" : "text",
        );
        input.addEventListener("change", () => {
          const raw = input.value;
          commit(
            path,
            raw === "" ? undefined : kind === "text" ? coerceText(node, raw.trim()) : raw,
          );
        });
        return input;
      }
      default:
        return jsonBox(field, value);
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

  function chips(field: Field, value: unknown) {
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
                  const next = listAt(path).filter((_, i) => i !== index);
                  pending = { id };
                  commit(path, next.length ? next : undefined);
                },
                { className: "configuration-chip-remove", "aria-label": `Remove ${display(item)}` },
              ),
        ),
      );
    });
    if (readOnly) {
      if (!items.length) {
        box.append(element("span", { className: "configuration-row-summary" }, placeholder(field)));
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
      placeholder: items.length ? "Add…" : placeholder(field),
    });
    const itemType = typeOf(node.items ?? {});
    function addItem() {
      const raw = input.value.trim();
      input.value = "";
      if (!raw) {
        return;
      }
      const entry =
        (itemType === "number" || itemType === "integer") && /^-?\d+(\.\d+)?$/.test(raw)
          ? Number(raw)
          : raw;
      const now = listAt(path);
      if (!now.includes(entry)) {
        // A list that outgrows its row carries on in its opened editor.
        toggled.set(pathKey(path), true);
        pending = { id };
        commit(path, [...now, entry]);
      }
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
  function jsonBox(field: Field, value: unknown) {
    const box = element("textarea", {
      id: idOf(field.path),
      className: "configuration-editor configuration-setting-json",
      rows: "4",
      spellcheck: "false",
      placeholder: `${placeholder(field)} · JSON`,
      readonly: readOnly,
    });
    box.value = value === undefined ? "" : JSON.stringify(value, null, 2);
    box.addEventListener("change", () => {
      const raw = box.value.trim();
      if (raw === "") {
        commit(field.path, undefined);
        return;
      }
      try {
        commit(field.path, JSON.parse(raw));
      } catch {
        setFieldError(box, "Enter valid JSON.");
      }
    });
    return box;
  }

  // The rows of one level: its common and set settings, then the rest behind one disclosure.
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
      function addEntry() {
        const name = nameInput.value.trim();
        const refusal = !name
          ? "Enter a name first."
          : values[name] !== undefined
            ? "That name already exists."
            : "";
        if (refusal) {
          setFieldError(nameInput, refusal);
          return;
        }
        const entryPath = [...path, name];
        newNames.delete(key);
        toggled.delete(addKey);
        toggled.set(pathKey(entryPath), true);
        pending = { path: entryPath };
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
          pending = { path };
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
      summary: plural(names.length, "entry", "entries"),
      control: readOnly
        ? null
        : button(
            "Add",
            () => {
              toggled.set(key, true);
              toggled.set(addKey, true);
              pending = { id: newId };
              render();
            },
            { size: "sm", id: idOf(path, "-add"), "aria-label": `Add to ${label}` },
          ),
      open: names.length > 0 && names.length <= OPEN_ENTRIES,
      body: () => [
        ...names.map((name) =>
          settingRow(childOf(field, name, entry, "*"), {
            onRemove: () => commit([...path, name], undefined),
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
      summary: plural(items.length, "item", "items"),
      control: readOnly
        ? null
        : button(
            "Add",
            () => {
              const now = listAt(path);
              const itemPath = [...path, String(now.length)];
              toggled.set(pathKey(path), true);
              toggled.set(pathKey(itemPath), true);
              pending = { path: itemPath };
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
              const next = listAt(path).filter((_, i) => i !== index);
              commit(path, next.length ? next : undefined);
            },
          }),
        ),
    };
  }

  // Object branches told apart by one fixed property: choose the kind, then its settings.
  function variantParts(field: Field, value: unknown): RowParts {
    const { node, path } = field;
    const branches = alts(node);
    const key = discriminator(branches) ?? "";
    const chosen = isRecord(value) ? value[key] : undefined;
    const choices = branches.map((option) => constOf(option.properties?.[key]));
    // A value that leaves the kind out is of the kind that does not require it.
    const at =
      chosen === undefined && isRecord(value)
        ? branches.findIndex((option) => !option.required?.includes(key))
        : choices.findIndex((choice) => choice === chosen);
    const branch = branches[at];
    const picker = select(
      idOf(path),
      [
        { value: "", label: placeholder(field), selected: !branch && chosen === undefined },
        ...currentChoice(!!branch, chosen),
        ...choices.map((choice, i) => ({
          value: String(i),
          label: display(choice),
          selected: i === at,
        })),
      ],
      (choice) => {
        // The new kind keeps the settings it has too, and the keys no kind describes. The
        // settings of the old kind alone do not carry over.
        const next = choice === "" ? undefined : branches[Number(choice)];
        const now = getAt(current, path);
        const kept = isRecord(now)
          ? Object.fromEntries(
              Object.entries(now).filter(
                ([name]) =>
                  name !== key &&
                  (next?.properties?.[name] ||
                    !branches.some((option) => option.properties?.[name])),
              ),
            )
          : {};
        const cleared = Object.keys(kept).length ? kept : undefined;
        forget(path);
        toggled.set(pathKey(path), choice !== "");
        commit(path, next ? { ...kept, [key]: choices[Number(choice)] } : cleared);
      },
    );
    return { control: picker, body: branch ? () => groupRows(field, branch, key) : undefined };
  }

  // On / Off / a fixed value / Custom settings: a boolean or constant, or an object of settings.
  function choiceParts(field: Field, value: unknown): RowParts {
    const { path } = field;
    const branches = alts(field.node);
    const object = branches.find((branch) => typeOf(branch) === "object") ?? {};
    const hasBoolean = branches.some((branch) => typeOf(branch) === "boolean");
    const constants = branches.map(constOf).filter((x) => x !== undefined);
    const custom = isRecord(value);
    const index = constants.findIndex((x) => x === value);
    const known =
      value === undefined || custom || index >= 0 || (hasBoolean && typeof value === "boolean");
    const picker = select(
      idOf(path),
      [
        { value: "", label: placeholder(field), selected: value === undefined },
        ...currentChoice(known, value),
        ...(hasBoolean
          ? [
              { value: "true", label: "On", selected: value === true },
              { value: "false", label: "Off", selected: value === false },
            ]
          : []),
        ...constants.map((constant, i) => ({
          value: `c:${i}`,
          label: display(constant),
          selected: i === index,
        })),
        { value: "custom", label: "Custom settings…", selected: custom },
      ],
      (choice) => {
        const chosen: Record<string, unknown> = {
          "": undefined,
          true: true,
          false: false,
          custom: {},
        };
        toggled.set(pathKey(path), choice === "custom");
        commit(path, choice in chosen ? chosen[choice] : constants[Number(choice.slice(2))]);
      },
    );
    return { control: picker, body: custom ? () => groupRows(field, object) : undefined };
  }

  // Simple (a string) or Detailed (an object whose first text setting holds the simple value).
  function shortLongParts(field: Field, value: unknown, label: string): RowParts {
    const { path } = field;
    const object = alts(field.node).find((branch) => typeOf(branch) === "object") ?? {};
    const detailed = isRecord(value);
    const first = Object.entries(object.properties ?? {}).find(
      ([, child]) => typeOf(child) === "string",
    )?.[0];
    // Simple holds the first text setting alone, so it is offered while nothing else is set.
    const more = detailed && Object.keys(value).some((name) => name !== first);
    const form = (long: boolean) => ({
      label: long ? "Detailed" : "Simple",
      pressed: long === detailed,
      ...(!long && more ? { unavailable: "Reset the other settings first." } : {}),
      pick() {
        if (long && !detailed) {
          commit(path, typeof value === "string" && value && first ? { [first]: value } : {});
        } else if (!long && detailed) {
          const simple = first ? value[first] : undefined;
          commit(path, typeof simple === "string" ? simple : undefined);
        }
      },
    });
    return {
      control: detailed
        ? null
        : control({ ...field, node: { type: "string" } }, value, "string", label),
      summary: detailed ? groupSummary(value) || "Detailed" : "",
      body: () => [
        segments(idOf(path, "-form"), `${label} form`, [form(false), form(true)]),
        ...(detailed ? groupRows(field, object) : []),
      ],
    };
  }

  // Text, or a Secret reference {source, provider, id} OpenClaw resolves at runtime.
  function secretParts(field: Field, value: unknown, label: string): RowParts {
    const { path } = field;
    const id = idOf(path);
    const reference = isRecord(value) ? value : null;
    const sources = alts(field.node)
      .filter((branch) => typeOf(branch) === "object")
      .map((branch) => String(constOf(branch.properties?.source)));
    const mode = () =>
      select(
        `${id}-mode`,
        [
          { value: "text", label: "Text value", selected: !reference },
          ...sources.map((source) => ({
            value: source,
            label: `Secret reference (${source})`,
            selected: reference?.source === source,
          })),
        ],
        (choice) =>
          commit(
            path,
            choice === "text" ? undefined : { source: choice, provider: "default", id: "" },
          ),
        { "aria-label": `${label} value type` },
      );
    if (!reference) {
      const input = textInput(
        id,
        typeof value === "string" ? value : undefined,
        placeholder(field),
        "password",
      );
      input.addEventListener("change", () =>
        commit(path, input.value === "" ? undefined : input.value),
      );
      return {
        control: input,
        body: sources.length
          ? () => [element("div", { className: "configuration-secret" }, mode())]
          : undefined,
      };
    }
    return {
      summary: `${display(reference.source)}: ${display(reference.id) || "…"}`,
      body() {
        const provider = textInput(`${id}-provider`, reference.provider, "provider");
        provider.setAttribute("aria-label", "Provider");
        provider.addEventListener("change", () =>
          commit([...path, "provider"], provider.value || undefined),
        );
        const key = textInput(
          `${id}-id`,
          reference.id,
          reference.source === "env" ? "ENV_VAR_NAME" : "id",
        );
        key.setAttribute("aria-label", "ID");
        key.addEventListener("change", () => commit([...path, "id"], key.value));
        return [element("div", { className: "configuration-secret" }, mode(), provider, key)];
      },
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
      case "variant":
        return variantParts(field, value);
      case "choiceobj":
        return choiceParts(field, value);
      case "shortlong":
        return shortLongParts(field, value, label);
      case "secret":
        return secretParts(field, value, label);
      case "list": {
        // A couple of short values fit the row; more wait behind the chevron.
        const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
        return items.length <= 2 && items.map(display).join("").length <= 20
          ? { control: chips(field, value) }
          : {
              summary: plural(items.length, "value", "values"),
              body: () => [chips(field, value)],
            };
      }
      case "json":
        return {
          summary: value === undefined ? "" : JSON.stringify(value),
          body: () => [jsonBox(field, value)],
        };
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
    // A group-typed value that is not an object shows as its JSON.
    const kind = natural === "group" && value !== undefined && !isRecord(value) ? "json" : natural;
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
                pending = { path };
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

  // The keys the document sets, through groups, that the schema has no setting for.
  function unknownKeys(parent: Field = root): string[] {
    const value = getAt(current, parent.path);
    return Object.entries(isRecord(value) ? value : {})
      .filter(([key]) => !(parent === root && excluded.has(key)))
      .flatMap(([key, child]) => {
        const fixed = parent.node.properties?.[key];
        const node = fixed ?? entrySchema(parent.node);
        if (!node) {
          return [[...parent.path, key].join(".")];
        }
        return kindOf(node) === "group" && isRecord(child)
          ? unknownKeys(childOf(parent, key, node, fixed ? undefined : "*"))
          : [];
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
    const focused =
      document.activeElement instanceof HTMLElement && container.contains(document.activeElement)
        ? document.activeElement.id
        : "";
    renderUnknown();
    const section = sections.find((candidate) => candidate.id === active);
    renderPicker();
    list.replaceChildren(...(section ? levelRows(section.parent, section.fields()) : []));
    const target = pending;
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
 * switch. The switch keeps its place from the start, so the row does not grow when the schema
 * arrives; it shows, and can be used, once `offer` is called. `onSelect` shows a view's content
 * and returns false to keep the current view. A host whose surroundings already name the
 * document passes `heading` false.
 */
function configurationHead(onSelect: (view: ConfigurationView) => boolean, heading = true) {
  let shown: ConfigurationView = "json";
  const search = element("div", { className: "configuration-head-search", hidden: true });
  const buttons = {
    settings: button("Settings", () => select("settings"), {
      "aria-pressed": "false",
      disabled: true,
    }),
    json: button("JSON", () => select("json"), { "aria-pressed": "true", disabled: true }),
  };
  const views = element(
    "div",
    {
      className: "configuration-view-switch is-pending",
      role: "group",
      "aria-label": "Configuration editor",
    },
    buttons.settings,
    buttons.json,
  );
  function show(view: ConfigurationView) {
    shown = view;
    search.hidden = view !== "settings";
    buttons.settings.setAttribute("aria-pressed", String(view === "settings"));
    buttons.json.setAttribute("aria-pressed", String(view === "json"));
  }
  // A reader's choice: it is remembered when the view changes.
  function select(view: ConfigurationView) {
    if (view !== shown && onSelect(view)) {
      preferredView = view;
      show(view);
    }
  }
  return {
    node: element(
      "div",
      { className: "configuration-head" },
      heading ? element("h2", {}, "Settings") : null,
      search,
      views,
    ),
    /** Where the host puts the form's search once it builds the form. */
    search,
    view: () => shown,
    select,
    /** Marks a view the host has already shown, without recording a choice. */
    show,
    focusTarget: () => buttons[shown],
    /** Offers the Settings view, generated from the runtime at `commit`. */
    offer(commit: string) {
      buttons.settings.title = `Generated from the OpenClaw schema for runtime ${commit.slice(0, 7)}`;
      buttons.settings.disabled = buttons.json.disabled = false;
      views.classList.remove("is-pending");
    },
  };
}

/**
 * A read-only Configuration: `json` (the native document) with a Settings view beside it once
 * `schema` resolves. A schema that cannot be read leaves the JSON alone, with no switch. The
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
  schema: Promise<ConfigurationSchema | null>;
}) {
  const settings = element("div", { hidden: true });
  let loaded: ConfigurationSchema | null = null;
  const head = configurationHead((view) => {
    if (view === "settings" && loaded && !settings.hasChildNodes()) {
      const form = renderConfigurationSettings({
        schema: loaded.schema,
        uiHints: loaded.uiHints,
        value,
        readOnly: true,
        onRequestJson() {
          head.select("json");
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
  void schema.then((answer) => {
    if (answer) {
      loaded = answer;
      head.offer(answer.commit);
      head.select(preferredView);
    }
  });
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
  schema: Promise<ConfigurationSchema | null>;
  heading?: boolean;
  /** False once the host's page is gone, when a late schema is dropped. */
  isCurrent: () => boolean;
  /** The reader chose Settings while the JSON cannot be read: say so under the editor. */
  onUnreadable: () => void;
}) {
  const settings = element("div", { hidden: true });
  let loaded: ConfigurationSchema | null = null;
  let form: ConfigurationSettings | undefined;
  // The editor text the form shows.
  let shown: string | undefined;
  // The document Settings can show and write back: an object, with no number JSON cannot hold
  // (1e999 reads as Infinity and would be written as null).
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
  // Shows a view's content. Settings needs JSON it can read.
  function reveal(view: ConfigurationView) {
    if (view === "settings") {
      const parsed = parse();
      if (!loaded || parsed === undefined) {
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
            head.select("json");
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
  const head = configurationHead((view) => {
    const revealed = reveal(view);
    if (!revealed) {
      onUnreadable();
    }
    return revealed;
  }, heading);
  // A view the host chooses, not the reader: the choice is not remembered.
  function show(view: ConfigurationView) {
    if (reveal(view)) {
      head.show(view);
    }
  }
  void schema.then((answer) => {
    if (!answer) {
      // Without a heading the row holds the switch alone, so it goes.
      head.node.hidden = !heading;
    } else if (isCurrent()) {
      loaded = answer;
      head.offer(answer.commit);
      show(preferredView);
    }
  });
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
