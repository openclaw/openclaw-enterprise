/// <reference lib="es2024.string" />

import assert from "node:assert/strict";
import test from "node:test";

import { RegisterTokenServiceSourceBody } from "../../packages/contracts/src/api/token-service-sources.ts";
import { normalizeInitialWorkspaceFiles } from "../../packages/contracts/src/workspace-setup.ts";
import {
  NAME_MAX_CHARACTERS as API_NAME_MAX_CHARACTERS,
  PLAIN_TEXT_PATTERN,
  isName,
} from "../../packages/contracts/src/api/plain-text.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

const { NAME_MAX_CHARACTERS, NAME_PATTERN, namespaceNameProblem } =
  await importConsoleModule("namespaces.mjs");
const { CREDENTIAL_VALUE_MAX_BYTES, credentialValueProblem } =
  await importConsoleModule("credential-value.mjs");
const { workspaceFileProblem } = await importConsoleModule("agents/workspace.mjs");

test("the console's Namespace name rule is the API's Name rule", () => {
  assert.equal(NAME_PATTERN.source, PLAIN_TEXT_PATTERN);
  assert.equal(NAME_PATTERN.flags, "u");
  assert.equal(NAME_MAX_CHARACTERS, API_NAME_MAX_CHARACTERS);
});

test("the console refuses exactly the trimmed names the API refuses", () => {
  const samples = [
    "Support",
    "  Support team  ",
    "Tab\tteam",
    "Line\nteam",
    "Bell\u0007team",
    "Delete\u007fteam",
    "C1\u0085team",
    "Line\u2028separator",
    "Paragraph\u2029separator",
    "No-break\u00a0space",
    "Lone\ud800surrogate",
    "n".repeat(200),
    "n".repeat(201),
    "\u{1F680}".repeat(200),
    "\u{1F680}".repeat(201),
    `${"n".repeat(200)}   `,
  ];
  for (const value of samples) {
    const trimmed = value.trim();
    const consoleAccepts = trimmed !== "" && namespaceNameProblem(value) === "";
    assert.equal(consoleAccepts, isName(trimmed), JSON.stringify(value));
  }
  assert.equal(namespaceNameProblem("n".repeat(201)), "Use at most 200 characters.");
  assert.match(namespaceNameProblem("Tab\tteam"), /Remove tabs/);
  // An empty name is the required check's to report.
  assert.equal(namespaceNameProblem("   "), "");
});

test("the Console refuses exactly the credential values the API refuses", () => {
  // Source enrollment shares the API credential-value constraint. The Console checks UTF-8 bytes,
  // which also bounds the number of characters.
  const credential = RegisterTokenServiceSourceBody.properties.secret;
  assert.ok("maxLength" in credential && typeof credential.maxLength === "number");
  assert.ok("pattern" in credential && typeof credential.pattern === "string");
  assert.equal(credential.maxLength, CREDENTIAL_VALUE_MAX_BYTES);
  const maxLength = credential.maxLength;
  const pattern = new RegExp(credential.pattern, "u");
  const apiAccepts = (value: string) =>
    value.length >= 1 &&
    value.length <= maxLength &&
    pattern.test(value) &&
    value.isWellFormed() &&
    Buffer.byteLength(value, "utf8") <= CREDENTIAL_VALUE_MAX_BYTES;
  for (const value of [
    "token",
    "  spaced token  ",
    "line one\nline two\r\n",
    "nul\0inside",
    "lone\ud800surrogate",
    "v".repeat(65_536),
    "v".repeat(65_537),
    "\u00e9".repeat(32_768),
    "\u00e9".repeat(32_769),
  ]) {
    assert.equal(
      credentialValueProblem(value) === "",
      apiAccepts(value),
      JSON.stringify(value.slice(0, 20)),
    );
  }
  assert.equal(credentialValueProblem("nul\0inside"), "Use valid UTF-8 without NUL characters.");
  assert.equal(credentialValueProblem("v".repeat(65_537)), "Use at most 65,536 UTF-8 bytes.");
});

test("the console refuses exactly the workspace files the API refuses, naming the file", () => {
  // Create Agent's initial files and the Workspace tab share this check (finding 2341).
  for (const content of [
    "",
    "line one\r\nline two",
    "a".repeat(16_384),
    "a".repeat(16_385),
    "\u00e9".repeat(8_192),
    "\u00e9".repeat(8_193),
    "x\0y",
    "lone\ud800surrogate",
  ]) {
    let apiAccepts = true;
    try {
      normalizeInitialWorkspaceFiles({ "AGENTS.md": content });
    } catch {
      apiAccepts = false;
    }
    assert.equal(
      workspaceFileProblem("AGENTS.md", content) === "",
      apiAccepts,
      JSON.stringify(content.slice(0, 20)),
    );
  }
  // Each refusal names the file and only the rule it breaks (finding 2366).
  assert.equal(
    workspaceFileProblem("SOUL.md", "x\0y"),
    "Use valid Unicode without NUL characters in SOUL.md.",
  );
  assert.equal(
    workspaceFileProblem("SOUL.md", "a".repeat(16_385)),
    "Use at most 16 KiB (16,384 UTF-8 bytes) in SOUL.md.",
  );
});
