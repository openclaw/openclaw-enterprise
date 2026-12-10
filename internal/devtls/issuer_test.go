package devtls

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestBrowserHostsDefaultAndCustomDomain(t *testing.T) {
	console, agentDomain, cookieDomain := BrowserHosts("occ-dev-example", "")
	if console != "console.occ-dev-example."+DefaultBrowserDomain ||
		agentDomain != "agents.occ-dev-example."+DefaultBrowserDomain ||
		cookieDomain != "occ-dev-example."+DefaultBrowserDomain {
		t.Fatalf("default BrowserHosts = (%q, %q, %q)", console, agentDomain, cookieDomain)
	}

	console, agentDomain, cookieDomain = BrowserHosts("occ-dev-example", "oce.localtest.me")
	if console != "console.occ-dev-example.oce.localtest.me" ||
		agentDomain != "agents.occ-dev-example.oce.localtest.me" ||
		cookieDomain != "occ-dev-example.oce.localtest.me" {
		t.Fatalf("custom BrowserHosts = (%q, %q, %q)", console, agentDomain, cookieDomain)
	}

	files, _, err := Generate("browser", "OCC development browser CA", []string{console, "*." + agentDomain})
	if err != nil {
		t.Fatal(err)
	}
	ca := parseCert(t, files["browser-ca.crt"])
	if !ca.PermittedDNSDomainsCritical || !slices.Equal(ca.PermittedDNSDomains, []string{console, agentDomain}) {
		t.Fatalf("CA name constraints = %v (critical=%v)", ca.PermittedDNSDomains, ca.PermittedDNSDomainsCritical)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	leaf := parseCert(t, files["browser-tls.crt"])
	for _, host := range []string{console, "agent-proof." + agentDomain} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: host}); err != nil {
			t.Fatalf("leaf failed to verify for %q: %v", host, err)
		}
	}
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: "console.occ-dev-example." + DefaultBrowserDomain}); err == nil {
		t.Fatal("custom-domain leaf unexpectedly verified for default domain")
	}
}

func parseCert(t *testing.T, pemBytes []byte) *x509.Certificate {
	t.Helper()
	block, rest := pem.Decode(pemBytes)
	if block == nil || block.Type != "CERTIFICATE" || len(bytes.TrimSpace(rest)) != 0 {
		t.Fatalf("invalid certificate PEM")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse certificate: %v", err)
	}
	return cert
}

func TestGenerateBundleSharesCAAndEnforcesNameConstraints(t *testing.T) {
	gatewayHost := "occ-gateway-acce0c8a7f22.envoy-gateway-system.svc"
	keycloakHost := "keycloak.occ-dev-test.oce.test"
	leaves := []Leaf{
		{Prefix: "gateway", Hostnames: []string{gatewayHost}},
		{Prefix: "keycloak", Hostnames: []string{keycloakHost}},
	}
	files, err := GenerateBundle("gateway", "OCC development gateway CA", leaves)
	if err != nil {
		t.Fatal(err)
	}
	wantKeys := []string{
		"gateway-ca.crt",
		"gateway-tls.crt",
		"gateway-tls.key",
		"keycloak-tls.crt",
		"keycloak-tls.key",
	}
	gotKeys := make([]string, 0, len(files))
	for k := range files {
		gotKeys = append(gotKeys, k)
	}
	slices.Sort(gotKeys)
	if !slices.Equal(gotKeys, wantKeys) {
		t.Fatalf("bundle keys = %v, want %v", gotKeys, wantKeys)
	}
	if bytes.Contains(files["gateway-ca.crt"], []byte("PRIVATE KEY")) {
		t.Fatal("CA file must contain only the public certificate")
	}

	ca := parseCert(t, files["gateway-ca.crt"])
	if !ca.IsCA || !ca.MaxPathLenZero {
		t.Fatalf("CA basic constraints unexpected: isCA=%v maxPathLenZero=%v", ca.IsCA, ca.MaxPathLenZero)
	}
	if !ca.PermittedDNSDomainsCritical || !slices.Equal(ca.PermittedDNSDomains, []string{gatewayHost, keycloakHost}) {
		t.Fatalf("CA name constraints = %v (critical %v)", ca.PermittedDNSDomains, ca.PermittedDNSDomainsCritical)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)

	for _, tc := range []struct {
		prefix    string
		goodHost  string
		otherHost string
	}{
		{"gateway", gatewayHost, keycloakHost},
		{"keycloak", keycloakHost, gatewayHost},
	} {
		if _, err := tls.X509KeyPair(files[tc.prefix+"-tls.crt"], files[tc.prefix+"-tls.key"]); err != nil {
			t.Fatalf("%s key pair invalid: %v", tc.prefix, err)
		}
		leaf := parseCert(t, files[tc.prefix+"-tls.crt"])
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: tc.goodHost}); err != nil {
			t.Fatalf("%s leaf failed to verify for %q: %v", tc.prefix, tc.goodHost, err)
		}
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: tc.otherHost}); err == nil {
			t.Fatalf("%s leaf unexpectedly verified for %q", tc.prefix, tc.otherHost)
		}
	}

	// Verify that even with the CA private key, a leaf outside the permitted
	// domains is rejected.
	withKeyFiles, caKey, err := generateWithCAKey("gateway", "OCC development gateway CA", leaves)
	if err != nil {
		t.Fatal(err)
	}
	caWithKey := parseCert(t, withKeyFiles["gateway-ca.crt"])
	keyRoots := x509.NewCertPool()
	keyRoots.AddCert(caWithKey)
	outsideKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	outsideDER, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
		SerialNumber: big.NewInt(99),
		DNSNames:     []string{"outside.example.test"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}, caWithKey, &outsideKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	outsideCert, err := x509.ParseCertificate(outsideDER)
	if err != nil {
		t.Fatal(err)
	}
	_, err = outsideCert.Verify(x509.VerifyOptions{Roots: keyRoots, DNSName: "outside.example.test"})
	var invalid x509.CertificateInvalidError
	if !errors.As(err, &invalid) || invalid.Reason != x509.CANotAuthorizedForThisName {
		t.Fatalf("expected CANotAuthorizedForThisName, got %v", err)
	}
}

func TestGenerateBundleRejectsInvalidInputs(t *testing.T) {
	cases := []struct {
		name     string
		caPrefix string
		leaves   []Leaf
	}{
		{"empty CA prefix", "", []Leaf{{Prefix: "gateway", Hostnames: []string{"example.test"}}}},
		{"no leaves", "gateway", nil},
		{"empty leaf prefix", "gateway", []Leaf{{Prefix: "", Hostnames: []string{"example.test"}}}},
		{"duplicate leaf prefix", "gateway", []Leaf{
			{Prefix: "gateway", Hostnames: []string{"a.example.test"}},
			{Prefix: "gateway", Hostnames: []string{"b.example.test"}},
		}},
		{"empty hostnames", "gateway", []Leaf{{Prefix: "gateway", Hostnames: nil}}},
		{"empty hostname entry", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{""}}}},
		{"whitespace hostname entry", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{"   "}}}},
		{"leading whitespace hostname", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{" *.example.test"}}}},
		{"trailing whitespace hostname", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{"example.test "}}}},
		{"interior whitespace wildcard", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{"*. example.test"}}}},
		{"control character hostname", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{"example.test\n"}}}},
		{"degenerate wildcard hostname", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{"*."}}}},
		{"degenerate wildcard with whitespace", "gateway", []Leaf{{Prefix: "gateway", Hostnames: []string{"*. "}}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := GenerateBundle(tc.caPrefix, "test CA", tc.leaves); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestSerialIsPositiveRFC5280Range(t *testing.T) {
	maxSerial := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 128), big.NewInt(1))
	// All-zero entropy must still map to 1 (never 0) per RFC 5280 §4.1.2.2.
	minSerial, err := serialFrom(bytes.NewReader(make([]byte, 32)))
	if err != nil {
		t.Fatalf("serialFrom(zeros): %v", err)
	}
	if minSerial.Cmp(big.NewInt(1)) != 0 {
		t.Fatalf("serialFrom(zeros) = %s, want 1", minSerial)
	}
	for range 16 {
		n, err := serial()
		if err != nil {
			t.Fatalf("serial(): %v", err)
		}
		if n.Sign() <= 0 || n.Cmp(maxSerial) > 0 {
			t.Fatalf("serial() = %s, want value in [1, 2^128-1]", n)
		}
	}
}

func TestSingleLabelAndServiceHostnamesVerify(t *testing.T) {
	hosts := []struct {
		name string
		host string
	}{
		{"single-label-compose", "k3d-occ-dev-test-server-0"},
		{"namespace-svc", "occ-gateway-acce0c8a7f22.envoy-gateway-system.svc"},
		{"cluster-local-svc", "occ-gateway-acce0c8a7f22.envoy-gateway-system.svc.cluster.local"},
		{"keycloak", "keycloak.occ-dev-test.oce.test"},
	}

	opensslPath, opensslErr := exec.LookPath("openssl")
	nodePath, nodeErr := exec.LookPath("node")

	for _, tc := range hosts {
		t.Run(tc.name, func(t *testing.T) {
			files, err := GenerateBundle("gateway", "OCC development gateway CA", []Leaf{
				{Prefix: "gateway", Hostnames: []string{tc.host}},
			})
			if err != nil {
				t.Fatal(err)
			}
			ca := parseCert(t, files["gateway-ca.crt"])
			leaf := parseCert(t, files["gateway-tls.crt"])
			roots := x509.NewCertPool()
			roots.AddCert(ca)
			if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: tc.host}); err != nil {
				t.Fatalf("go x509 verify failed for %q: %v", tc.host, err)
			}

			dir := t.TempDir()
			caFile := filepath.Join(dir, "ca.crt")
			certFile := filepath.Join(dir, "tls.crt")
			keyFile := filepath.Join(dir, "tls.key")
			if err := os.WriteFile(caFile, files["gateway-ca.crt"], 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(certFile, files["gateway-tls.crt"], 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(keyFile, files["gateway-tls.key"], 0o600); err != nil {
				t.Fatal(err)
			}

			if opensslErr == nil {
				out, err := exec.Command(opensslPath, "verify", "-CAfile", caFile, "-verify_hostname", tc.host, certFile).CombinedOutput()
				if err != nil {
					t.Fatalf("openssl verify failed for %q: %v\n%s", tc.host, err, out)
				}
			}
			if nodeErr == nil {
				script := `
const tls = require("node:tls");
const fs = require("node:fs");
const [caFile, certFile, keyFile, host] = process.argv.slice(1);
const ca = fs.readFileSync(caFile);
const cert = fs.readFileSync(certFile);
const key = fs.readFileSync(keyFile);
const server = tls.createServer({ cert, key }, (socket) => socket.end("ok"));
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  const client = tls.connect({ host: "127.0.0.1", port, servername: host, ca }, () => {
    if (!client.authorized) {
      console.error("unauthorized:", client.authorizationError);
      process.exitCode = 1;
    }
    client.end();
    server.close();
  });
  client.on("error", (err) => {
    console.error(err.code, err.message);
    process.exitCode = 1;
    server.close();
  });
});
`
				out, err := exec.Command(nodePath, "-e", script, caFile, certFile, keyFile, tc.host).CombinedOutput()
				if err != nil {
					t.Fatalf("node tls verify failed for %q: %v\n%s", tc.host, err, out)
				}
			}
		})
	}
}
