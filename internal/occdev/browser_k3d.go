package occdev

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"regexp"

	"github.com/openclaw/openclaw-enterprise/internal/devtls"
)

const maxDevelopmentBrowserDomainLength = 150

// lookupBrowserDomainIP resolves browser domain names during preflight; tests
// may replace it to avoid host DNS dependencies.
var lookupBrowserDomainIP = net.DefaultResolver.LookupNetIP

// Each owned cluster has a separate cookie scope and native Agent host suffix.
// An empty domain selects devtls.DefaultBrowserDomain.
func developmentBrowserHosts(cluster, domain string) (console, agentDomain, cookieDomain string) {
	return devtls.BrowserHosts(cluster, domain)
}

var developmentBrowserDomainPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

// URL parsers read a host whose final label is a decimal or hex number as
// IPv4, and the chart refuses such an auth.baseUrl.
var developmentBrowserNumericLabel = regexp.MustCompile(`(?:^|\.)(?:[0-9]+|0x[0-9a-f]*)$`)

// validDevelopmentBrowserDomain reports whether domain satisfies the launcher's
// DNS syntax, length, and non-numeric-suffix bounds.
func validDevelopmentBrowserDomain(domain string) bool {
	return len(domain) <= maxDevelopmentBrowserDomainLength &&
		developmentBrowserDomainPattern.MatchString(domain) &&
		!developmentBrowserNumericLabel.MatchString(domain)
}

// developmentBrowserDomain reads OCC_DEVELOPMENT_BROWSER_DOMAIN, which replaces
// oce.localhost in the Console, Agent and cookie host names. OAuth providers
// such as Google refuse redirect URIs below .localhost. Only the Kubernetes
// control plane accepts another domain: the Compose controller admits only
// .localhost browser origins, and Keycloak sign-in registers the default host.
func developmentBrowserDomain(env map[string]string) (string, error) {
	domain := env["OCC_DEVELOPMENT_BROWSER_DOMAIN"]
	if domain == "" {
		return "", nil
	}
	// Agent hosts add up to 79 characters to the domain
	// (agent-<32 hex>.agents.<32-char cluster>.), keeping full hostnames
	// within 253 characters and the Agent domain within 214.
	if !developmentBrowserDomainPattern.MatchString(domain) || len(domain) > maxDevelopmentBrowserDomainLength {
		return "", fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN must be a lowercase DNS domain of at most %d characters, such as oce.localtest.me", maxDevelopmentBrowserDomainLength)
	}
	if developmentBrowserNumericLabel.MatchString(domain) {
		return "", fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN must not end in a numeric label: browsers read such a host as an IPv4 address")
	}
	if !resolveProfile(env).KubernetesOnly() {
		return "", fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN requires OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes and OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes: the Compose controller admits only .localhost browser origins")
	}
	if env["OCC_DEVELOPMENT_SIGN_IN"] != "" {
		return "", fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN cannot be combined with OCC_DEVELOPMENT_SIGN_IN")
	}
	return domain, nil
}

// checkDevelopmentBrowserDomain requires the Console host and a sample Agent
// host to resolve only to loopback, including 127.0.0.1, where k3d publishes
// the HTTPS port. The browser then sends the development session and its trust
// in the local CA only to this machine. The check runs once, at startup.
func checkDevelopmentBrowserDomain(ctx context.Context, lookup func(context.Context, string, string) ([]netip.Addr, error), cluster, domain string) error {
	if domain == "" {
		return nil
	}
	listener := netip.AddrFrom4([4]byte{127, 0, 0, 1})
	console, agentDomain, _ := developmentBrowserHosts(cluster, domain)
	for _, host := range []string{console, "agent." + agentDomain} {
		addresses, err := lookup(ctx, "ip", host)
		if err != nil {
			return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN: %s must resolve to 127.0.0.1: %w", host, err)
		}
		published := false
		for _, address := range addresses {
			address = address.Unmap()
			if !address.IsLoopback() {
				return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN: %s resolves to %s; every address must be loopback", host, address)
			}
			published = published || address == listener
		}
		if !published {
			return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN: %s must resolve to 127.0.0.1, where the HTTPS port is published", host)
		}
	}
	return nil
}

// developmentBrowserOrigin is the console's HTTPS origin in canonical form:
// WHATWG URL and the controller's development origin check drop the default
// port, so 443 must not appear in the recorded origin.
func developmentBrowserOrigin(consoleHost string, port int) string {
	if port == 443 {
		return "https://" + consoleHost
	}
	return fmt.Sprintf("https://%s:%d", consoleHost, port)
}
