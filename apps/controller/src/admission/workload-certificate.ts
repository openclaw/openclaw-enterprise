import { createHash, X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { AsnParser } from "@peculiar/asn1-schema";
import {
  BasicConstraints,
  Certificate,
  id_ce_basicConstraints,
  id_ce_extKeyUsage,
  id_ce_keyUsage,
  id_ce_nameConstraints,
  id_ce_subjectAltName,
  KeyUsage,
  SubjectAlternativeName,
} from "@peculiar/asn1-x509";
import { validSpiffeId } from "../composition/agent-workload.ts";

const knownCritical = new Set<string>([
  id_ce_basicConstraints,
  id_ce_extKeyUsage,
  id_ce_keyUsage,
  id_ce_subjectAltName,
]);

function extensions(cert: X509Certificate) {
  const items = AsnParser.parse(cert.raw, Certificate).tbsCertificate.extensions ?? [];
  const indexed = new Map(items.map((ext) => [ext.extnID, ext] as const));
  if (
    indexed.size !== items.length ||
    items.some((ext) => ext.critical && !knownCritical.has(ext.extnID))
  ) {
    throw new Error("Unsupported SVID extensions.");
  }
  return indexed;
}

function identify(leaf: X509Certificate, trustDomain: string) {
  const ext = extensions(leaf);
  const san = ext.get(id_ce_subjectAltName);
  const usage = ext.get(id_ce_keyUsage);
  const basic = ext.get(id_ce_basicConstraints);
  if (
    !san ||
    (!leaf.subject && !san.critical) ||
    !usage?.critical ||
    leaf.ca ||
    (basic && AsnParser.parse(basic.extnValue.buffer, BasicConstraints).cA) ||
    (leaf.keyUsage &&
      (!leaf.keyUsage.includes("1.3.6.1.5.5.7.3.2") ||
        !leaf.keyUsage.includes("1.3.6.1.5.5.7.3.1")))
  ) {
    throw new Error("Invalid workload certificate.");
  }
  const flags = AsnParser.parse(usage.extnValue.buffer, KeyUsage).toJSON();
  // Parse SANs as ASN.1. Splitting the display string cannot safely distinguish a URI from a DNS name.
  const names = AsnParser.parse(san.extnValue.buffer, SubjectAlternativeName);
  const ids = names.flatMap((name) =>
    name.uniformResourceIdentifier === undefined ? [] : [name.uniformResourceIdentifier],
  );
  const spiffeId = ids[0];
  if (
    !flags.includes("digitalSignature") ||
    flags.includes("keyCertSign") ||
    flags.includes("crlSign") ||
    ids.length !== 1 ||
    !spiffeId ||
    !validSpiffeId(spiffeId, trustDomain)
  ) {
    throw new Error("Invalid workload certificate.");
  }
  return { spiffeId, fingerprint: createHash("sha256").update(leaf.raw).digest("base64url") };
}

export type WorkloadPeer = ReturnType<typeof identify> & {
  readonly root: string;
  readonly from: number;
  readonly until: number;
};

// OpenSSL checks path validity and key possession. Keep the root and validity interval
// so a previously authenticated connection cannot outlive the chain or a trust change.
export function workloadCertificate(
  socket: TLSSocket,
  trustDomain: string,
): WorkloadPeer | undefined {
  if (!socket.authorized || socket.isSessionReused()) {
    return;
  }
  let peer = socket.getPeerCertificate(true);
  const leaf = new X509Certificate(peer.raw);
  const identity = identify(leaf, trustDomain);
  let from = leaf.validFromDate.getTime();
  let until = leaf.validToDate.getTime();
  for (let depth = 0; depth < 12; depth++) {
    peer = peer.issuerCertificate;
    const ca = new X509Certificate(peer.raw);
    from = Math.max(from, ca.validFromDate.getTime());
    until = Math.min(until, ca.validToDate.getTime());
    if (peer === peer.issuerCertificate) {
      return { ...identity, root: ca.fingerprint256, from, until };
    }
  }
  return;
}

// RFC 9440 carries the public leaf as a Structured Fields byte sequence. Only a
// trusted broker can attest to the handshake. This path requires a direct issuer.
export function brokeredCertificate(
  header: string,
  trustDomain: string,
  roots: Map<string, X509Certificate>,
): WorkloadPeer {
  if (!/^:[a-zA-Z0-9+/]+={0,2}:$/.test(header)) {
    throw new Error("Invalid Client-Cert.");
  }
  const leaf = new X509Certificate(Buffer.from(header.slice(1, -1), "base64"));
  if (`:${leaf.raw.toString("base64")}:` !== header) {
    throw new Error("Expected one DER certificate.");
  }
  const identity = identify(leaf, trustDomain);
  for (const [root, issuer] of roots) {
    if (
      leaf.checkIssued(issuer) &&
      leaf.verify(issuer.publicKey) &&
      !extensions(issuer).has(id_ce_nameConstraints) &&
      !issuer.keyUsage
    ) {
      return {
        ...identity,
        root,
        from: Math.max(leaf.validFromDate.getTime(), issuer.validFromDate.getTime()),
        until: Math.min(leaf.validToDate.getTime(), issuer.validToDate.getTime()),
      };
    }
  }
  throw new Error("Untrusted proxy certificate.");
}
