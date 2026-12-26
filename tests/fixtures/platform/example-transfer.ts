import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Use the documented manifest verbatim, including the YAML block's final newline.
export async function exampleTransferManifest() {
  const rfc = await readFile(
    new URL("../../../specs/rfcs/20261217-gateway-extensions.md", import.meta.url),
    "utf8",
  );
  const manifest = /^```yaml\n(version: 1\ngateway:\n {2}extensions:\n[\s\S]*?)^```/mu.exec(
    rfc,
  )?.[1];
  assert.ok(manifest, "Missing inline File Transfer example");
  return manifest;
}
