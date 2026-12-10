package occdev

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"math/big"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/devtls"
)

func TestDevelopmentBrowserCertificateLimitsInstallationAndAgentHosts(t *testing.T) {
	directory := t.TempDir()
	console, agentDomain, cookieDomain := developmentBrowserHosts("occ-dev-example", "")
	if cookieDomain != "occ-dev-example.oce.localhost" {
		t.Fatalf("unexpected cookie domain %q", cookieDomain)
	}
	if err := writeDevelopmentTLS(directory, "browser", "OCC development browser CA", []string{console, "*." + agentDomain}); err != nil {
		t.Fatal(err)
	}
	ca, err := os.ReadFile(filepath.Join(directory, "browser-ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := os.ReadFile(filepath.Join(directory, "browser-tls.crt"))
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		t.Fatal("browser CA is invalid")
	}
	block, _ := pem.Decode(certificate)
	if block == nil {
		t.Fatal("browser certificate is invalid")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	for _, host := range []string{console, "agent-123." + agentDomain} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: host}); err != nil {
			t.Fatalf("expected host %q did not verify: %v", host, err)
		}
	}
	// A different installation or sibling host must never share this TLS identity.
	for _, host := range []string{"console.occ-dev-other.oce.localhost", "other." + cookieDomain, "nested.agent-123." + agentDomain} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: host}); err == nil {
			t.Fatalf("unexpected browser host %q verified", host)
		}
	}
	info, err := os.Stat(filepath.Join(directory, "browser-tls.key"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("browser leaf key is not private")
	}
	// Nothing needs the CA key after the leaf is signed, so it never reaches disk.
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	var written []string
	for _, entry := range entries {
		written = append(written, entry.Name())
	}
	if !slices.Equal(written, []string{"browser-ca.crt", "browser-tls.crt", "browser-tls.key"}) {
		t.Fatalf("unexpected browser TLS files %v", written)
	}
}

// The CA developers trust in their browser can vouch only for this installation's
// console and Agent hosts, even when its key is used to sign another name.
func TestDevelopmentBrowserCAIsNameConstrainedToTheInstallation(t *testing.T) {
	console, agentDomain, _ := developmentBrowserHosts("occ-dev-example", "")
	files, caKey, err := devtls.Generate("browser", "OCC development browser CA", []string{console, "*." + agentDomain})
	if err != nil {
		t.Fatal(err)
	}
	ca := parseDevelopmentCertificate(t, files["browser-ca.crt"])
	if !slices.Equal(ca.PermittedDNSDomains, []string{console, agentDomain}) || !ca.PermittedDNSDomainsCritical {
		t.Fatalf("browser CA name constraints = %v (critical %v)", ca.PermittedDNSDomains, ca.PermittedDNSDomainsCritical)
	}
	if !ca.IsCA || !ca.MaxPathLenZero || ca.NotAfter.After(time.Now().AddDate(0, 3, 1)) {
		t.Fatalf("browser CA basic constraints or lifetime are too broad: isCA=%v maxPathLenZero=%v notAfter=%v", ca.IsCA, ca.MaxPathLenZero, ca.NotAfter)
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	leaf := parseDevelopmentCertificate(t, files["browser-tls.crt"])
	if _, err := leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: console}); err != nil {
		t.Fatalf("browser leaf did not verify under its CA: %v", err)
	}

	// Sign leaves for names outside the permitted subtrees with the same CA key.
	for _, host := range []string{"example.com", "console.occ-dev-other.oce.localhost", "other.occ-dev-example.oce.localhost"} {
		leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		template := &x509.Certificate{SerialNumber: big.NewInt(2), DNSNames: []string{host}, NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		der, err := x509.CreateCertificate(rand.Reader, template, ca, &leafKey.PublicKey, caKey)
		if err != nil {
			t.Fatal(err)
		}
		outside, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		_, err = outside.Verify(x509.VerifyOptions{Roots: roots, DNSName: host})
		var invalid x509.CertificateInvalidError
		if !errors.As(err, &invalid) || invalid.Reason != x509.CANotAuthorizedForThisName {
			t.Fatalf("browser CA vouched for %q outside its name constraints: %v", host, err)
		}
	}
}

func parseDevelopmentCertificate(t *testing.T, data []byte) *x509.Certificate {
	t.Helper()
	block, _ := pem.Decode(data)
	if block == nil {
		t.Fatal("certificate is not PEM")
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return certificate
}

func TestDevelopmentBrowserOriginOmitsTheDefaultHTTPSPort(t *testing.T) {
	console, _, _ := developmentBrowserHosts("occ-dev-example", "")
	for port, want := range map[int]string{
		443:  "https://console.occ-dev-example.oce.localhost",
		8443: "https://console.occ-dev-example.oce.localhost:8443",
		444:  "https://console.occ-dev-example.oce.localhost:444",
	} {
		if got := developmentBrowserOrigin(console, port); got != want {
			t.Fatalf("developmentBrowserOrigin(%d) = %q, want %q", port, got, want)
		}
	}
	if got, want := developmentKeycloakRedirectURI("occ-dev-example", 443), "https://console.occ-dev-example.oce.localhost/api/auth/providers/oidc/callback"; got != want {
		t.Fatalf("redirect URI = %q, want %q", got, want)
	}
}

func TestDevelopmentBrowserDomainReplacesLocalhostHosts(t *testing.T) {
	console, agentDomain, cookieDomain := developmentBrowserHosts("occ-dev-example", "oce.localtest.me")
	if console != "console.occ-dev-example.oce.localtest.me" || agentDomain != "agents.occ-dev-example.oce.localtest.me" || cookieDomain != "occ-dev-example.oce.localtest.me" {
		t.Fatalf("unexpected hosts %q %q %q", console, agentDomain, cookieDomain)
	}
	// The browser CA must stay name-constrained to the selected cluster's hosts.
	directory := t.TempDir()
	if err := writeDevelopmentTLS(directory, "browser", "OCC development browser CA", []string{console, "*." + agentDomain}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(directory, "browser-ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(data)
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(ca.PermittedDNSDomains, []string{console, agentDomain}) {
		t.Fatalf("unexpected CA name constraints %v", ca.PermittedDNSDomains)
	}
}

func TestDevelopmentBrowserDomainRequiresKubernetesOnlyProfile(t *testing.T) {
	kubernetesOnly := map[string]string{"OCC_DEVELOPMENT_COMPUTE_DRIVER": "kubernetes", "OCC_DEVELOPMENT_CONTROL_PLANE": "kubernetes", "OCC_DEVELOPMENT_SANDBOX_DRIVER": "openshell"}
	with := func(extra map[string]string) map[string]string {
		env := map[string]string{}
		for key, value := range kubernetesOnly {
			env[key] = value
		}
		for key, value := range extra {
			env[key] = value
		}
		return env
	}
	if domain, err := developmentBrowserDomain(kubernetesOnly); err != nil || domain != "" {
		t.Fatalf("unset domain: %q, %v", domain, err)
	}
	if domain, err := developmentBrowserDomain(with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "oce.localtest.me"})); err != nil || domain != "oce.localtest.me" {
		t.Fatalf("selected domain: %q, %v", domain, err)
	}
	for name, env := range map[string]map[string]string{
		"single label":     with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "localhost"}),
		"uppercase":        with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "OCE.localtest.me"}),
		"trailing dot":     with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "oce.localtest.me."}),
		"too long":         with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": strings.Repeat("a.", 75) + "me"}),
		"decimal suffix":   with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "dev.123"}),
		"hex suffix":       with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "dev.0x10"}),
		"Compose control":  with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "oce.localtest.me", "OCC_DEVELOPMENT_CONTROL_PLANE": "compose"}),
		"Docker Compute":   {"OCC_DEVELOPMENT_BROWSER_DOMAIN": "oce.localtest.me", "OCC_DEVELOPMENT_COMPUTE_DRIVER": "docker"},
		"Keycloak sign-in": with(map[string]string{"OCC_DEVELOPMENT_BROWSER_DOMAIN": "oce.localtest.me", "OCC_DEVELOPMENT_SANDBOX_DRIVER": "none", "OCC_DEVELOPMENT_SIGN_IN": "keycloak"}),
	} {
		if _, err := developmentBrowserDomain(env); err == nil {
			t.Errorf("%s: OCC_DEVELOPMENT_BROWSER_DOMAIN was accepted", name)
		}
	}
}

func TestCheckDevelopmentBrowserDomainRequiresThePublishedLoopbackAddress(t *testing.T) {
	lookupWith := func(addresses map[string][]string, failure error) (func(context.Context, string, string) ([]netip.Addr, error), *[]string) {
		var hosts []string
		return func(_ context.Context, network, host string) ([]netip.Addr, error) {
			if network != "ip" {
				t.Fatalf("unexpected network %q", network)
			}
			hosts = append(hosts, host)
			if failure != nil {
				return nil, failure
			}
			var result []netip.Addr
			for _, value := range addresses[host] {
				result = append(result, netip.MustParseAddr(value))
			}
			return result, nil
		}, &hosts
	}
	console := "console.occ-dev-example.oce.localtest.me"
	agent := "agent.agents.occ-dev-example.oce.localtest.me"

	lookup, hosts := lookupWith(map[string][]string{console: {"127.0.0.1", "::1"}, agent: {"::ffff:127.0.0.1"}}, nil)
	if err := checkDevelopmentBrowserDomain(context.Background(), lookup, "occ-dev-example", "oce.localtest.me"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(*hosts, []string{console, agent}) {
		t.Fatalf("unexpected lookups %v", *hosts)
	}

	// The default .localhost domain needs no resolver.
	lookup, hosts = lookupWith(nil, errors.New("unexpected lookup"))
	if err := checkDevelopmentBrowserDomain(context.Background(), lookup, "occ-dev-example", ""); err != nil || len(*hosts) != 0 {
		t.Fatalf("default domain: %v, lookups %v", err, *hosts)
	}

	// A public address would send the development session and the local CA's
	// trust beyond this machine. A host without 127.0.0.1 cannot reach the
	// published HTTPS port.
	for name, addresses := range map[string]map[string][]string{
		"public console": {console: {"203.0.113.10"}, agent: {"127.0.0.1"}},
		"mixed agent":    {console: {"127.0.0.1"}, agent: {"127.0.0.1", "203.0.113.10"}},
		"no addresses":   {console: {"127.0.0.1"}},
		// k3d publishes the HTTPS port only on 127.0.0.1.
		"IPv6 only":      {console: {"::1"}, agent: {"127.0.0.1"}},
		"other loopback": {console: {"127.0.0.1"}, agent: {"127.0.0.2"}},
	} {
		lookup, _ := lookupWith(addresses, nil)
		if err := checkDevelopmentBrowserDomain(context.Background(), lookup, "occ-dev-example", "oce.localtest.me"); err == nil {
			t.Errorf("%s: domain was accepted", name)
		}
	}
	lookup, _ = lookupWith(nil, errors.New("no such host"))
	if err := checkDevelopmentBrowserDomain(context.Background(), lookup, "occ-dev-example", "oce.localtest.me"); err == nil {
		t.Error("an unresolved domain was accepted")
	}
}
