import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Type } from "typebox";
import { Check } from "typebox/value";

// The same two entries configure Helm and identify the disposable Group
// that staging QA may write. Keep the source ID out of both public names.
const uuid = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const strict = { additionalProperties: false };
const group = Type.Object(
  {
    displayName: Type.String({ pattern: "^scim-qa-" + uuid + "(-renamed)?$" }),
    externalId: Type.String({ pattern: "^" + uuid + "$" }),
  },
  strict,
);
const scim = Type.Object({ groupAllowlist: Type.Tuple([group, group]) }, strict);
const schema = Type.Object({ auth: Type.Object({ scim }, strict) }, strict);

export function qaGroupFromValues(text: string) {
  let values: unknown;
  const message = "Expected generated SCIM staging Group values";
  try {
    values = JSON.parse(text);
  } catch {
    throw new Error(message);
  }
  assert.ok(Check(schema, values), message);
  const [first, second] = values.auth.scim.groupAllowlist;
  assert.ok(
    second.displayName === first.displayName + "-renamed" &&
      first.externalId === second.externalId &&
      !first.displayName.includes(first.externalId),
    message,
  );
  return first;
}

if (import.meta.main) {
  assert.ok(process.argv.length === 3, "Expected a new QA values file path");
  const name = "scim-qa-" + randomUUID();
  const externalId = randomUUID();
  const groupAllowlist = [name, name + "-renamed"].map((displayName) => ({
    displayName,
    externalId,
  }));
  const json = JSON.stringify({ auth: { scim: { groupAllowlist } } });
  await writeFile(process.argv[2]!, json + "\n", { flag: "wx", mode: 0o600 });
}
