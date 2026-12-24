import { createHmac } from "node:crypto";
import type { AgentRevision } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import type { AuthenticatedAccountProfile } from "../admission/admission-verifier.ts";

const nameHeader = "x-occ-git-coauthor-name";
const emailHeader = "x-occ-git-coauthor-email";
const verifiedHeader = "x-occ-git-coauthor-email-verified";
const assertionHeader = "x-occ-git-coauthor-assertion";

export const nativeAdminGitCoauthorMapping = {
  nameHeader,
  emailHeader,
  emailVerifiedHeader: verifiedHeader,
} as const;

export function nativeAdminGitCoauthor(
  revision: Readonly<AgentRevision>,
  account: AuthenticatedAccountProfile | undefined,
  transport: {
    subject: string;
    headers: Readonly<Record<string, string>>;
    managedConfig: boolean;
  },
): { headers?: Readonly<Record<string, string>>; strip: readonly string[] } {
  const gateway = asRecord(revision.configuration.gateway);
  const auth = asRecord(gateway?.auth);
  const proxy = asRecord(auth?.trustedProxy);
  const mapping = asRecord(proxy?.gitCoauthor);
  const mappedName =
    typeof mapping?.nameHeader === "string" ? mapping.nameHeader.toLowerCase() : "";
  const mappedEmail =
    typeof mapping?.emailHeader === "string" ? mapping.emailHeader.toLowerCase() : "";
  const mappedVerified =
    typeof mapping?.emailVerifiedHeader === "string"
      ? mapping.emailVerifiedHeader.toLowerCase()
      : "";
  // OCE is the browser's trusted proxy even if another ingress uses this Agent.
  const strip = [
    assertionHeader,
    nameHeader,
    emailHeader,
    verifiedHeader,
    mappedName,
    mappedEmail,
    mappedVerified,
  ];
  const key = transport.headers["x-occ-browser-key"];
  if (
    !transport.managedConfig ||
    !key ||
    !/^[0-9a-f]{64}$/u.test(key) ||
    !/^oce:v1:[0-9a-f]{64}$/u.test(transport.subject) ||
    mappedName !== nameHeader ||
    mappedEmail !== emailHeader ||
    mappedVerified !== verifiedHeader ||
    account?.emailVerified !== true
  ) {
    return { strip };
  }

  const email = account.email.trim().toLowerCase();
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/u.test(email)) {
    return { strip };
  }
  const name = account.name.trim();
  // Enrollment falls back to the email when the IdP supplies no name.
  const verifiedName =
    name &&
    name.toLowerCase() !== email &&
    name.isWellFormed() &&
    name.length <= 256 &&
    !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
      ? name
      : null;

  // OpenClaw's delegation verifier authenticates this envelope for the same
  // revision credential and subject before handing the pair to the importer.
  const payload = Buffer.from(JSON.stringify([verifiedName, email]), "utf8").toString("base64url");
  const mac = createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify(["oce-git-coauthor:v1", transport.subject, payload]))
    .digest("hex");
  return { strip, headers: { [assertionHeader]: `v1.${payload}.${mac}` } };
}
