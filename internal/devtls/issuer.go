// Package devtls issues certificates for disposable OCE development environments.
package devtls

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"slices"
	"strings"
	"time"
	"unicode"
)

// DefaultBrowserDomain is the parent domain of each cluster's browser hosts.
const DefaultBrowserDomain = "oce.localhost"

// Leaf describes one server certificate signed by a shared development CA.
type Leaf struct {
	Prefix    string
	Hostnames []string
}

// BrowserHosts returns the Console host, Agent domain, and shared cookie domain.
// An empty domain selects DefaultBrowserDomain.
func BrowserHosts(cluster, domain string) (console, agentDomain, cookieDomain string) {
	if domain == "" {
		domain = DefaultBrowserDomain
	}
	cookieDomain = cluster + "." + domain
	return "console." + cookieDomain, "agents." + cookieDomain, cookieDomain
}

// developmentTLSPermittedDomains names the DNS subtrees the CA may vouch for:
// the leaf's names, with a leading wildcard label removed and duplicates collapsed.
func developmentTLSPermittedDomains(hostnames []string) []string {
	domains := make([]string, 0, len(hostnames))
	for _, hostname := range hostnames {
		domain := strings.TrimPrefix(hostname, "*.")
		if !slices.Contains(domains, domain) {
			domains = append(domains, domain)
		}
	}
	return domains
}

// serial returns a random RFC 5280 positive certificate serial number in [1, 2^128-1].
func serial() (*big.Int, error) {
	return serialFrom(rand.Reader)
}

func serialFrom(r io.Reader) (*big.Int, error) {
	limit := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 128), big.NewInt(1))
	n, err := rand.Int(r, limit)
	if err != nil {
		return nil, err
	}
	return n.Add(n, big.NewInt(1)), nil
}

// Generate returns the PEM files to write and, for tests only, the
// CA key. The CA is name-constrained to the leaf's DNS names and lives no
// longer than the leaf.
func Generate(prefix, subject string, hostnames []string) (map[string][]byte, *ecdsa.PrivateKey, error) {
	return generateWithCAKey(prefix, subject, []Leaf{{Prefix: prefix, Hostnames: hostnames}})
}

// GenerateBundle mints one in-memory CA and one or more server leaf
// certificates under that CA, then discards the CA private key before returning.
func GenerateBundle(caPrefix, subject string, leaves []Leaf) (map[string][]byte, error) {
	files, _, err := generateWithCAKey(caPrefix, subject, leaves)
	if err != nil {
		return nil, err
	}
	return files, nil
}

func generateWithCAKey(caPrefix, subject string, leaves []Leaf) (map[string][]byte, *ecdsa.PrivateKey, error) {
	if caPrefix == "" {
		return nil, nil, fmt.Errorf("development TLS CA prefix must be non-empty")
	}
	if len(leaves) == 0 {
		return nil, nil, fmt.Errorf("development TLS bundle requires at least one leaf")
	}
	seenPrefixes := make(map[string]struct{}, len(leaves))
	var allHostnames []string
	for _, leaf := range leaves {
		if leaf.Prefix == "" {
			return nil, nil, fmt.Errorf("development TLS leaf prefix must be non-empty")
		}
		if _, duplicate := seenPrefixes[leaf.Prefix]; duplicate {
			return nil, nil, fmt.Errorf("duplicate development TLS leaf prefix %q", leaf.Prefix)
		}
		seenPrefixes[leaf.Prefix] = struct{}{}
		if len(leaf.Hostnames) == 0 {
			return nil, nil, fmt.Errorf("development TLS leaf %q requires at least one hostname", leaf.Prefix)
		}
		for _, host := range leaf.Hostnames {
			if host == "" {
				return nil, nil, fmt.Errorf("development TLS leaf %q contains an empty hostname", leaf.Prefix)
			}
			if strings.IndexFunc(host, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
				return nil, nil, fmt.Errorf("development TLS leaf %q contains a hostname with whitespace or control characters %q", leaf.Prefix, host)
			}
			if host == "*." {
				return nil, nil, fmt.Errorf("development TLS leaf %q contains an invalid wildcard hostname %q", leaf.Prefix, host)
			}
		}
		allHostnames = append(allHostnames, leaf.Hostnames...)
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	caSerial, err := serial()
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	notBefore, notAfter := now.Add(-5*time.Minute), now.AddDate(0, 3, 0)
	ca := &x509.Certificate{
		SerialNumber:                caSerial,
		Subject:                     pkix.Name{CommonName: subject},
		NotBefore:                   notBefore,
		NotAfter:                    notAfter,
		IsCA:                        true,
		BasicConstraintsValid:       true,
		MaxPathLenZero:              true,
		KeyUsage:                    x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		PermittedDNSDomainsCritical: true,
		PermittedDNSDomains:         developmentTLSPermittedDomains(allHostnames),
	}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, nil, err
	}
	files := make(map[string][]byte, 1+2*len(leaves))
	files[caPrefix+"-ca.crt"] = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	for _, spec := range leaves {
		leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, nil, err
		}
		leafSerial, err := serial()
		if err != nil {
			return nil, nil, err
		}
		leaf := &x509.Certificate{
			SerialNumber:          leafSerial,
			DNSNames:              slices.Clone(spec.Hostnames),
			NotBefore:             notBefore,
			NotAfter:              notAfter,
			BasicConstraintsValid: true,
			KeyUsage:              x509.KeyUsageDigitalSignature,
			ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		}
		leafDER, err := x509.CreateCertificate(rand.Reader, leaf, ca, &leafKey.PublicKey, caKey)
		if err != nil {
			return nil, nil, err
		}
		leafPrivate, err := x509.MarshalPKCS8PrivateKey(leafKey)
		if err != nil {
			return nil, nil, err
		}
		files[spec.Prefix+"-tls.crt"] = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
		files[spec.Prefix+"-tls.key"] = pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: leafPrivate})
	}
	return files, caKey, nil
}
