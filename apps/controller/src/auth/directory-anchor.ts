import { createHash } from "node:crypto";

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function directoryObjectId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    guid.test(value) &&
    value !== "00000000-0000-0000-0000-000000000000"
  );
}

export function entraTenant(issuer: string) {
  const tenant = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0$/.exec(issuer)?.[1];
  if (!directoryObjectId(tenant)) {
    throw new Error("The oid anchor requires a tenant-specific Microsoft Entra v2 issuer.");
  }
  return tenant;
}

export function directoryProviderId(
  issuer: string,
  clientId: string,
  anchor: "sub" | "oid" = "sub",
) {
  if (anchor === "oid") {
    entraTenant(issuer);
  }
  const key = issuer + "\0" + clientId + (anchor === "oid" ? "\0scim:oid" : "");
  return "oidc:" + createHash("sha256").update(key).digest("hex");
}
