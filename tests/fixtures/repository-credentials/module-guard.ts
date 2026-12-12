import { registerHooks, syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import { appendFileSync } from "node:fs";

// A parent-owned receipt survives application code catching a denied import.
const loadReceipt = process.env.CREDENTIAL_TEST_LOAD_RECEIPT;
if (loadReceipt) {
  appendFileSync(loadReceipt, "guard-active\n");
}
function recordForbidden(url: string) {
  if (loadReceipt) {
    appendFileSync(loadReceipt, `${url}\n`);
  }
}

const open = fs.open;
fs.open = (...args) => {
  if (args[0] === process.env.CREDENTIAL_TEST_TOKEN_FILE) {
    process.stderr.write("credential-test-token-open\n");
  }
  return open(...args);
};
syncBuiltinESMExports();

// The prepared sender must never load the Worker signing implementation.
registerHooks({
  load(url, context, nextLoad) {
    const name = url.split("/drivers/repo/github/access/")[1];
    const worker = [
      "material.js",
      "prepared-owner.js",
      "prepared-lifecycle.js",
      "provider-transport.js",
    ];
    if (name && worker.includes(name)) {
      recordForbidden(url);
      process.stderr.write(`blocked credential implementation: ${name}\n`);
      throw new Error(`unexpected credential implementation: ${name}`);
    }
    return nextLoad(url, context);
  },
});
