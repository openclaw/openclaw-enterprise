import { dirname, join } from "node:path/posix";
import ts from "typescript-compiler-api";

// Resolve a literal const in its lexical scope. Parameters and other local
// bindings hide outer constants, even if their values cannot be resolved.
function literal(value: ts.Expression | undefined) {
  if (value && ts.isStringLiteralLike(value)) {
    return value.text;
  }
  if (!value || !ts.isIdentifier(value)) {
    return;
  }
  for (let scope = value.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => p.name.getText() === value.text)) {
      return;
    }
    if (ts.isForOfStatement(scope) && ts.isVariableDeclarationList(scope.initializer)) {
      return;
    }
    if (!ts.isSourceFile(scope) && !ts.isBlock(scope)) {
      continue;
    }
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) {
        continue;
      }
      const list = statement.declarationList;
      const local = list.declarations.find((item) => item.name.getText() === value.text);
      if (local) {
        const init = local.initializer;
        const text = init && ts.isAsExpression(init) ? init.expression : init;
        return list.flags & ts.NodeFlags.Const && text && ts.isStringLiteralLike(text)
          ? text.text
          : undefined;
      }
    }
  }
}

// Resolve table-driven titles such as the Podman failure cases. Never run
// the generator. Other computed titles need an owner for the entire family.
function titles(title: ts.Expression | undefined, loop?: ts.ForOfStatement) {
  const name = literal(title);
  if (name !== undefined) {
    return [name];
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
function declarations(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const tests = new Set(["test", "it"]);
  const namespaces = new Set<string>();
  const names: (string | null)[] = [];
  const generated = new Map<string, string>();
  const checks: string[] = [];
  const staged = new Map<string, { index: number; prefix: string; suffix: string }[]>();
  const calls: ts.CallExpression[] = [];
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
  // Child checks inherit their parent. Track them separately so removing
  // metadata alone cannot retire a required Advisory result.
  function check(title: ts.Expression) {
    const name = literal(title);
    if (name !== undefined) {
      checks.push(name);
      return;
    }
    if (!ts.isTemplateExpression(title) || title.templateSpans.length !== 1) {
      return;
    }
    // The first-Agent proof calls a local function with each revision stage.
    const span = title.templateSpans[0]!;
    for (let parent = title.parent; parent; parent = parent.parent) {
      if (!ts.isFunctionDeclaration(parent) || !parent.name) {
        continue;
      }
      const index = parent.parameters.findIndex(
        (p) => p.name.getText() === span.expression.getText(),
      );
      if (index >= 0) {
        const group = staged.get(parent.name.text) ?? [];
        group.push({ index, prefix: title.head.text, suffix: span.literal.text });
        staged.set(parent.name.text, group);
        return;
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
        const title = node.arguments[0];
        for (const name of titles(title, loop)) {
          // All rows of a computed registration share an owner. Keep its
          // source expression separate from literal test titles.
          if (name === null && title) {
            const family = `generated: ${path} :: ${title.getText()}`;
            const target = ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name
              : node.expression;
            const { line, character } = file.getLineAndCharacterOfPosition(target.getStart());
            generated.set(`${line + 1}:${character + 1}`, family);
            names.push(family);
          } else {
            names.push(name);
          }
        }
      } else if (
        node.arguments.length >= 2 &&
        ((ts.isPropertyAccessExpression(callee) && callee.name.text === "test") ||
          (ts.isIdentifier(callee) && callee.text === "outcome"))
      ) {
        check(node.arguments[0]!);
      } else if (ts.isIdentifier(callee)) {
        calls.push(node);
      }
    }
    const parent = ts.isForOfStatement(node) ? node : loop;
    ts.forEachChild(node, (child) => visit(child, parent));
  }
  visit(file);
  for (const call of calls) {
    for (const { index, prefix, suffix } of staged.get(call.expression.getText()) ?? []) {
      const stage = literal(call.arguments[index]);
      if (stage !== undefined) {
        checks.push(prefix + stage + suffix);
      }
    }
  }
  return { names, checks, installationCalls, generated };
}

export function isTestSource(path: string, root = "tests/") {
  return path.startsWith(root) && /\.(?:ts|mts|mjs)$/.test(path);
}

// Cache import edges for every entry but parse declarations only for affected
// entries. A new import can register tests from an unchanged helper.
export function testModule(path: string, source: string, root = "tests/") {
  const imports = ts
    .preProcessFile(source)
    .importedFiles.filter(({ fileName }) => fileName.startsWith("."))
    .map(({ fileName }) => join(dirname(path), fileName))
    .filter((file) => isTestSource(file, root));
  let result: ReturnType<typeof declarations> | undefined;
  return { imports, read: () => (result ??= declarations(path, source)) };
}

export function reachable(entry: string, read: (path: string) => ReturnType<typeof testModule>) {
  const modules = new Map<string, ReturnType<typeof testModule>>();
  function visit(path: string) {
    if (!modules.has(path)) {
      const item = read(path);
      modules.set(path, item);
      item.imports.forEach(visit);
    }
  }
  visit(entry);
  return modules;
}
