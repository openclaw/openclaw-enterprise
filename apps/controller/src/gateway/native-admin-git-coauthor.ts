import type { AgentRevision } from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import type { AuthenticatedAccountProfile } from "../admission/admission-verifier.ts";

const nameHeader = "x-occ-git-coauthor-name";
const emailHeader = "x-occ-git-coauthor-email";
const verifiedHeader = "x-occ-git-coauthor-email-verified";

export function nativeAdminGitCoauthor(
  revision: Readonly<AgentRevision>,
  account: AuthenticatedAccountProfile | undefined,
  managedConfig: boolean,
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
  const strip = [nameHeader, emailHeader, verifiedHeader, mappedName, mappedEmail, mappedVerified];
  // Only a read-only managed Gateway necessarily uses the selected revision's mapping.
  if (
    !managedConfig ||
    mappedName !== nameHeader ||
    mappedEmail !== emailHeader ||
    mappedVerified !== verifiedHeader ||
    account?.emailVerified !== true
  ) {
    return { strip };
  }

  const name = account.name.trim();
  const email = account.email.trim().toLowerCase();
  // OpenClaw's current HTTP header importer reads Latin-1. Omit names that
  // cannot survive that transport, and skip the OCE fallback of email as name.
  if (
    !name ||
    name.toLowerCase() === email ||
    /[^\x20-\x7e\xa0-\xff]|[<>\p{Cf}]/u.test(name) ||
    email.length > 254 ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/u.test(email)
  ) {
    return { strip };
  }

  return { strip, headers: { [nameHeader]: name, [emailHeader]: email, [verifiedHeader]: "true" } };
}
