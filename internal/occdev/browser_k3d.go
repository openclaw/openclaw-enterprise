package occdev

import (
	"context"
	"fmt"
	"net/netip"
	"regexp"

	"github.com/openclaw/openclaw-enterprise/internal/devtls"
)

// Each owned cluster has a separate cookie scope and native Agent host suffix.
// An empty domain selects devtls.DefaultBrowserDomain.
func developmentBrowserHosts(cluster, domain string) (console, agentDomain, cookieDomain string) {
	return devtls.BrowserHosts(cluster, domain)
}

var developmentBrowserDomainPattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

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
	// Agent hosts add up to 103 characters to the domain; DNS names stop at 253.
	if !developmentBrowserDomainPattern.MatchString(domain) || len(domain) > 150 {
		return "", fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN must be a lowercase DNS domain of at most 150 characters, such as oce.localtest.me")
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
// host to resolve only to loopback, so the browser sends the development
// session and its trust in the local CA only to this machine.
func checkDevelopmentBrowserDomain(ctx context.Context, lookup func(context.Context, string, string) ([]netip.Addr, error), cluster, domain string) error {
	if domain == "" {
		return nil
	}
	console, agentDomain, _ := developmentBrowserHosts(cluster, domain)
	for _, host := range []string{console, "agent." + agentDomain} {
		addresses, err := lookup(ctx, "ip", host)
		if err != nil {
			return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN: %s must resolve to loopback: %w", host, err)
		}
		if len(addresses) == 0 {
			return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN: %s has no addresses; it must resolve to loopback", host)
		}
		for _, address := range addresses {
			if !address.Unmap().IsLoopback() {
				return fmt.Errorf("OCC_DEVELOPMENT_BROWSER_DOMAIN: %s resolves to %s; every address must be loopback", host, address)
			}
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
