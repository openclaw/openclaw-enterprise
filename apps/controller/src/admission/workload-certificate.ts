import { X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { AsnParser } from "@peculiar/asn1-schema";
import {
  BasicConstraints,
  Certificate,
  id_ce_basicConstraints,
  id_ce_keyUsage,
  KeyUsage,
} from "@peculiar/asn1-x509";

// OpenSSL verifies the chain and possession of the key in the TLS handshake.
// Node's X509Certificate.keyUsage exposes extended key usage only.
function isWorkloadLeaf(leaf: X509Certificate): boolean {
  if (
    leaf.ca ||
    !leaf.keyUsage?.includes("1.3.6.1.5.5.7.3.2") ||
    !leaf.keyUsage.includes("1.3.6.1.5.5.7.3.1")
  ) {
    return false;
  }
  const extensions = AsnParser.parse(leaf.raw, Certificate).tbsCertificate.extensions;
  if (!extensions || new Set(extensions.map((ext) => ext.extnID)).size !== extensions.length) {
    return false;
  }
  const basic = extensions.find((ext) => ext.extnID === id_ce_basicConstraints);
  if (basic && AsnParser.parse(basic.extnValue.buffer, BasicConstraints).cA) {
    return false;
  }
  const usage = extensions.find((ext) => ext.extnID === id_ce_keyUsage);
  if (!usage?.critical) {
    return false;
  }
  const flags = AsnParser.parse(usage.extnValue.buffer, KeyUsage).toJSON();
  return (
    flags.includes("digitalSignature") &&
    !flags.includes("keyCertSign") &&
    !flags.includes("crlSign")
  );
}

export function workloadCertificate(socket: TLSSocket, trustDomain: string) {
  if (!socket.authorized || socket.isSessionReused() || socket.getProtocol() !== "TLSv1.3") {
    return undefined;
  }
  try {
    let peer = socket.getPeerCertificate(true);
    const leaf = new X509Certificate(peer.raw);
    const san = leaf.subjectAltName;
    // The dedicated profile issues exactly one SAN. Match the full URI in the registry.
    if (
      !san?.startsWith(`URI:spiffe://${trustDomain}/ns/`) ||
      san.includes(",") ||
      !isWorkloadLeaf(leaf)
    ) {
      return undefined;
    }
    let from = leaf.validFromDate.getTime();
    let until = leaf.validToDate.getTime();
    let issued = leaf;
    for (let depth = 0; depth < 12; depth++) {
      peer = peer.issuerCertificate;
      const ca = new X509Certificate(peer.raw);
      if (!ca.ca || !issued.checkIssued(ca) || !issued.verify(ca.publicKey)) {
        return undefined;
      }
      issued = ca;
      from = Math.max(from, ca.validFromDate.getTime());
      until = Math.min(until, ca.validToDate.getTime());
      if (peer === peer.issuerCertificate) {
        return { spiffeId: san.slice(4), root: ca.fingerprint256, from, until };
      }
    }
  } catch {
    // Malformed, incomplete or unsupported certificate chain.
  }
  return undefined;
}
