import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { context } from "../conformance/plugin-driver-fixtures.ts";

const executable = process.argv[2];
const home = process.argv[3];
const mode = process.argv[4];
if (
  executable === undefined ||
  home === undefined ||
  (mode !== "exit-early" && mode !== "abort" && mode !== "timeout" && mode !== "serve")
) {
  throw new Error("Missing catalog reader exit arguments.");
}

async function descendantPid(): Promise<number> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const pid = await readFile(join(home, "descendant.pid"), "utf8").then(
      (text) => Number(text),
      () => undefined,
    );
    if (pid !== undefined && pid > 0) {
      return pid;
    }
    await delay(20);
  }
  throw new Error("The catalog descendant did not start.");
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

const driver = new CodexPluginDriver({
  codexExecutable: executable,
  codexHome: home,
  requestTimeoutMs: mode === "timeout" ? 400 : 5_000,
});
const controller = new AbortController();
const pending = driver
  .listCatalog({
    ...context("dedicated"),
    signal: mode === "abort" ? controller.signal : AbortSignal.timeout(30_000),
  })
  .then(
    (catalog) => ({ failed: false as const, catalog }),
    (error: unknown) => ({ failed: true as const, error }),
  );
if (mode === "abort") {
  await descendantPid();
  controller.abort();
}
const result = await pending;
if (mode === "serve") {
  if (result.failed || result.catalog.length === 0) {
    throw new Error("The catalog read did not return plugins.");
  }
} else if (!result.failed) {
  throw new Error("The catalog read was expected to fail.");
} else {
  let expected = /exited before responding/u;
  if (mode === "abort") {
    expected = /aborted/u;
  } else if (mode === "timeout") {
    expected = /timed out/u;
  }
  const message = failureMessage(result.error);
  if (!expected.test(message)) {
    throw new Error(`Unexpected catalog failure: ${message}`);
  }
}
