package occdev

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"strings"
	"time"
)

// developmentNodeDNSName is resolved inside the k3d node right after cluster
// creation. Every image the launcher does not import is pulled by the node from
// a public registry, so a node that cannot resolve this name cannot start.
const developmentNodeDNSName = "registry-1.docker.io"

var (
	developmentNodeDNSAttempts       = 3
	developmentNodeDNSRetryDelay     = 2 * time.Second
	developmentNodeDNSAttemptTimeout = 20 * time.Second
)

// BusyBox nslookup (in the k3s image) and BIND nslookup both report a query that
// no server answered, and name a refusal ("Connection refused") when nothing
// listens at the resolver address. Only a refusal is fatal: a timeout can be a
// network that drops public DNS on purpose (a proxy-only network), so it warns.
var (
	developmentNodeDNSUnanswered = regexp.MustCompile(`no servers could be reached`)
	developmentNodeDNSRefused    = regexp.MustCompile(`(?i)connection refused`)
)

type developmentNodeDNSOutcome int

const (
	nodeDNSResolved developmentNodeDNSOutcome = iota
	// Nothing listens at the node's resolver address: image pulls will time out.
	nodeDNSRefused
	// The lookup failed for another reason (a timeout, no such name, no
	// nslookup in a custom node image, an engine error). Not proof of a dead
	// resolver.
	nodeDNSInconclusive
)

func classifyDevelopmentNodeDNS(output []byte, err error) developmentNodeDNSOutcome {
	if err == nil {
		return nodeDNSResolved
	}
	if developmentNodeDNSUnanswered.Match(output) && developmentNodeDNSRefused.Match(output) {
		return nodeDNSRefused
	}
	return nodeDNSInconclusive
}

// checkDevelopmentNodeDNS fails fast when the new node's resolver refuses
// queries. On a Docker host using iptables-nft, k3d points the node at the
// network gateway but its DNS forwarding rules are missing in the node's legacy
// iptables mode; without this check the first image pull times out minutes
// later. An inconclusive lookup only warns, so an unusual host is not blocked.
func (r *runner) checkDevelopmentNodeDNS(ctx context.Context, state *developmentState) error {
	server := "k3d-" + state.Cluster + "-server-0"
	outcome := nodeDNSInconclusive
	for attempt := 1; attempt <= developmentNodeDNSAttempts; attempt++ {
		if attempt > 1 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(developmentNodeDNSRetryDelay):
			}
		}
		attemptCtx, cancel := context.WithTimeout(ctx, developmentNodeDNSAttemptTimeout)
		output, err := r.command(attemptCtx, r.engine, "exec", server, "nslookup", developmentNodeDNSName).CombinedOutput()
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		outcome = classifyDevelopmentNodeDNS(output, err)
		if outcome != nodeDNSRefused {
			break
		}
	}
	switch outcome {
	case nodeDNSResolved:
		return nil
	case nodeDNSRefused:
		if r.automaticNodeResolver != "" {
			return automaticNodeDNSError(server, r.automaticNodeResolverOrigin, r.automaticNodeResolver)
		}
		configured := r.env["OCC_DEVELOPMENT_K3D_DNS_RESOLVER"]
		if configured == developmentResolverK3dDefault {
			configured = ""
		}
		return developmentNodeDNSError(server, configured, hostUpstreamResolver(readHostResolverFile))
	default:
		automatic := ""
		if r.automaticNodeResolver != "" {
			automatic = fmt.Sprintf(" The node uses %s resolver %s; OCC_DEVELOPMENT_K3D_DNS_RESOLVER=%s keeps k3d's default.", r.automaticNodeResolverOrigin, r.automaticNodeResolver, developmentResolverK3dDefault)
		}
		fmt.Fprintf(r.opts.Err, "Warning: could not confirm that the k3d node %s resolves %s; continuing.%s If image pulls stall, see OCC_DEVELOPMENT_K3D_DNS_RESOLVER in the local Kubernetes development guide.\n", server, developmentNodeDNSName, automatic)
		return nil
	}
}

func developmentNodeDNSError(server, configured, upstream string) error {
	if configured != "" {
		return fmt.Errorf("the k3d node %s cannot resolve %s: OCC_DEVELOPMENT_K3D_DNS_RESOLVER=%s refused the query; set it to an IPv4 DNS server the node can reach, or to %s to keep k3d's default node resolver", server, developmentNodeDNSName, configured, developmentResolverK3dDefault)
	}
	hint := ""
	if upstream != "" {
		hint = fmt.Sprintf(" (for example OCC_DEVELOPMENT_K3D_DNS_RESOLVER=%s, this host's upstream resolver)", upstream)
	}
	return errors.New("the k3d node " + server + " cannot resolve " + developmentNodeDNSName + ": its DNS resolver refused the query, so image pulls would time out. " +
		"k3d forwards node DNS through the container network gateway, which fails on some hosts (for example Docker using iptables-nft). " +
		"Set OCC_DEVELOPMENT_K3D_DNS_RESOLVER to an IPv4 DNS server the node can reach" + hint + " and run occ dev up again")
}

func automaticNodeDNSError(server, origin, resolver string) error {
	return fmt.Errorf("the k3d node %s cannot resolve %s: %s resolver %s, which startup gave the node because OCC_DEVELOPMENT_K3D_DNS_RESOLVER is unset, refused the query; set OCC_DEVELOPMENT_K3D_DNS_RESOLVER to an IPv4 DNS server the node can reach, or to %s to keep k3d's default node resolver, and run occ dev up again", server, developmentNodeDNSName, origin, resolver, developmentResolverK3dDefault)
}

// hostUpstreamResolver returns the host's first non-loopback IPv4 nameserver,
// preferring systemd-resolved's upstream list over its 127.0.0.53 stub.
func hostUpstreamResolver(read func(string) ([]byte, error)) string {
	for _, path := range []string{"/run/systemd/resolve/resolv.conf", "/etc/resolv.conf"} {
		data, err := read(path)
		if err != nil {
			continue
		}
		if address := firstUpstreamNameserver(data); address != "" {
			return address
		}
	}
	return ""
}

// dockerDesktopProbeTimeout bounds the Docker Desktop check and the resolver
// probe container, including a first pull of its image.
var dockerDesktopProbeTimeout = 45 * time.Second

// A Docker helper can keep the CLI's output pipes open after it exits or is
// killed on cancellation. Limit how long each command waits for those pipes.
const dockerDesktopPipeWaitDelay = 200 * time.Millisecond

// dockerDesktopBridgeResolver returns the first non-loopback IPv4 nameserver
// that Docker Desktop writes into a container on its default bridge network, or
// "" to keep k3d's default. Other engines, such as OrbStack, Colima and Rancher
// Desktop, keep k3d's default. A check or probe that fails or times out keeps it
// too, with a warning.
func (r *runner) dockerDesktopBridgeResolver(ctx context.Context, nodeImage string) string {
	probeCtx, cancel := context.WithTimeout(ctx, dockerDesktopProbeTimeout)
	defer cancel()
	address, err := r.probeDockerDesktopBridgeResolver(probeCtx, nodeImage)
	if err != nil && ctx.Err() == nil {
		if errors.Is(probeCtx.Err(), context.DeadlineExceeded) {
			err = fmt.Errorf("timed out after %s", dockerDesktopProbeTimeout)
		}
		fmt.Fprintf(r.opts.Err, "Warning: could not read Docker's default-bridge DNS resolver for the k3d node (%v); keeping k3d's default. If image pulls stall, set OCC_DEVELOPMENT_K3D_DNS_RESOLVER to an IPv4 DNS server the node can reach.\n", err)
	}
	return address
}

// probeDockerDesktopBridgeResolver uses the profile's node image when Docker can
// run it. A k3d channel such as +v1.35 uses the pinned K3s image instead, which
// may require an additional pull separate from the cluster's node image.
func (r *runner) probeDockerDesktopBridgeResolver(ctx context.Context, nodeImage string) (string, error) {
	system, err := r.outputWithWaitDelay(ctx, dockerDesktopPipeWaitDelay, r.engine, "info", "--format", "{{.OperatingSystem}}")
	if err != nil || string(system) != "Docker Desktop" {
		return "", err
	}
	image := nodeImage
	if strings.HasPrefix(image, "+") {
		image = openShellK3sImage
	}
	fmt.Fprintf(r.opts.Out, "Reading Docker Desktop's default-bridge DNS resolver from a throwaway %s container...\n", image)
	data, err := r.outputWithWaitDelay(ctx, dockerDesktopPipeWaitDelay, r.engine, "run", "--rm", "--network", "bridge", "--entrypoint", "cat", image, "/etc/resolv.conf")
	if err != nil {
		return "", err
	}
	address := firstUpstreamNameserver(data)
	if address == "" {
		return "", errors.New("probe resolv.conf has no usable IPv4 nameserver")
	}
	return address, nil
}

func firstUpstreamNameserver(resolvConf []byte) string {
	for _, line := range strings.Split(string(resolvConf), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		address, err := netip.ParseAddr(fields[1])
		if err == nil && address.Is4() && address.IsGlobalUnicast() {
			return address.String()
		}
	}
	return ""
}
