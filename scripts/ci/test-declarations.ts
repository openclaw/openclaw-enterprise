import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript-compiler-api";

// Resolve table-driven titles such as the Podman failure cases. Never run
// the generator. Other computed titles need an owner for the entire family.
function titles(title: ts.Expression | undefined, loop?: ts.ForOfStatement) {
  if (title && ts.isStringLiteralLike(title)) {
    return [title.text];
  }
  if (
    !loop ||
    !ts.isVariableDeclarationList(loop.initializer) ||
    !ts.isArrayLiteralExpression(loop.expression) ||
    !title
  ) {
    return [null];
  }
  const binding = loop.initializer.declarations[0]?.name;
  const span =
    ts.isTemplateExpression(title) && title.templateSpans.length === 1
      ? title.templateSpans[0]
      : undefined;
  const variable = span?.expression ?? title;
  if (!binding || !ts.isIdentifier(variable)) {
    return [null];
  }
  const column = ts.isArrayBindingPattern(binding)
    ? binding.elements.findIndex(
        (item) =>
          ts.isBindingElement(item) &&
          ts.isIdentifier(item.name) &&
          item.name.text === variable.text,
      )
    : -1;
  if (column < 0 && (!ts.isIdentifier(binding) || binding.text !== variable.text)) {
    return [null];
  }
  return loop.expression.elements.map((row) => {
    const cell = column >= 0 && ts.isArrayLiteralExpression(row) ? row.elements[column] : row;
    if (!cell || !ts.isStringLiteralLike(cell)) {
      return null;
    }
    return span && ts.isTemplateExpression(title)
      ? title.head.text + cell.text + span.literal.text
      : cell.text;
  });
}

// Read registrations without loading any test code, fixtures or credentials.
// A subtest inside a registered case inherits that case's caller and fixture.
export function declarations(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const tests = new Set(["test", "it"]);
  const namespaces = new Set<string>();
  const names: (string | null)[] = [];
  const setup = new Set(["createQaInstallation", "prepareQaPluginCatalogs"]);
  let installationCalls = 0;
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      const imports = statement.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports)) {
        for (const entry of imports.elements) {
          if (entry.propertyName && setup.has(entry.propertyName.text)) {
            setup.add(entry.name.text);
          }
        }
      }
    }
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "node:test"
    ) {
      continue;
    }
    const clause = statement.importClause;
    if (clause?.name) {
      tests.add(clause.name.text);
    }
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
    } else if (bindings) {
      for (const entry of bindings.elements) {
        if (["test", "it", "default"].includes((entry.propertyName ?? entry.name).text)) {
          tests.add(entry.name.text);
        }
      }
    }
  }
  function visit(node: ts.Node, loop?: ts.ForOfStatement) {
    if (ts.isCallExpression(node)) {
      let callee = node.expression;
      const fn = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      if (ts.isIdentifier(fn) && setup.has(fn.text)) {
        installationCalls++;
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        ["only", "skip", "todo"].includes(callee.name.text)
      ) {
        callee = callee.expression;
      }
      if (
        (ts.isIdentifier(callee) && tests.has(callee.text)) ||
        (ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          namespaces.has(callee.expression.text) &&
          ["test", "it"].includes(callee.name.text))
      ) {
        names.push(...titles(node.arguments[0], loop));
      }
    }
    const parent = ts.isForOfStatement(node) ? node : loop;
    ts.forEachChild(node, (child) => visit(child, parent));
  }
  visit(file);
  return { names, installationCalls };
}

// A test entry can delegate registration to a module shared by several files.
// Follow static local imports only when a changed helper declares cases.
export function importers(entries: string[], helpers: Set<string>) {
  const parents = new Map<string, Set<string>>();
  if (!helpers.size) {
    return parents;
  }
  const dependencies = new Map<string, string[]>();
  function visit(path: string, entry: string) {
    const users = parents.get(path) ?? new Set();
    if (users.has(entry)) {
      return;
    }
    users.add(entry);
    parents.set(path, users);
    let imports = dependencies.get(path);
    if (!imports) {
      imports = ts
        .preProcessFile(readFileSync(path, "utf8"))
        .importedFiles.map(({ fileName }) => join(dirname(path), fileName))
        .filter(
          (target) =>
            target.startsWith("tests/") && /\.(?:ts|mjs)$/.test(target) && existsSync(target),
        );
      dependencies.set(path, imports);
    }
    for (const target of imports) {
      visit(target, entry);
    }
  }
  for (const entry of entries) {
    visit(entry, entry);
  }
  return parents;
}
