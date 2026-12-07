package occdev

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// developmentResolverK3dDefault, as OCC_DEVELOPMENT_K3D_DNS_RESOLVER, keeps
// k3d's own node resolver (its gateway DNS rewriting) on every host.
const developmentResolverK3dDefault = "k3d"

// developmentNodeDNSName is resolved inside the k3d node right after cluster
// creation. Every image the launcher does not import is pulled by the node from
// a public registry, so a node that cannot resolve this name cannot start.
const developmentNodeDNSName = "registry-1.docker.io"

// A Docker helper can keep the CLI's output pipes open after it exits or is
// killed on cancellation. Limit how long bounded engine commands wait for pipes.
const engineCommandPipeWaitDelay = 200 * time.Millisecond

// Seams for tests: the host resolver files, host operating system, DNS check
// cadence, and Docker Desktop probe timeout.
var (
	readHostResolverFile             = os.ReadFile
	developmentHostOS                = runtime.GOOS
	developmentNodeDNSAttempts       = 3
	developmentNodeDNSRetryDelay     = 2 * time.Second
	developmentNodeDNSAttemptTimeout = 20 * time.Second
	// dockerDesktopProbeTimeout bounds the Docker Desktop check and the resolver
	// probe container, including a first pull of its image.
	dockerDesktopProbeTimeout = 45 * time.Second
)

// automaticNodeResolver pairs an automatically selected IPv4 resolver with the
// human-readable description of its source for startup logs and DNS errors.
type automaticNodeResolver struct {
	address string
	origin  string
}

func (a automaticNodeResolver) selected() bool {
	return a.address != ""
}

// prepareDevelopmentResolver only changes the resolver of the owned k3d node.
// An explicit setting takes precedence over automatic selection. nodeImage is
// the image or channel the selected profile passes to k3d.
func (r *runner) prepareDevelopmentResolver(ctx context.Context, state *developmentState, nodeImage string) ([]string, error) {
	value := r.env["OCC_DEVELOPMENT_K3D_DNS_RESOLVER"]
	if value == developmentResolverK3dDefault {
		return nil, nil
	}
	if value == "" {
		selected := r.automaticDevelopmentResolver(ctx, nodeImage)
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !selected.selected() {
			return nil, nil
		}
		value = selected.address
		r.automaticResolver = selected
		startupMessage(r.opts.Out, "Using %s DNS resolver %s for the k3d node (set OCC_DEVELOPMENT_K3D_DNS_RESOLVER to choose another, or to %s to keep k3d's default).\n", selected.origin, selected.address, developmentResolverK3dDefault)
	}
	address, ok := parseUsableIPv4Resolver(value)
	if !ok {
		return nil, fmt.Errorf("OCC_DEVELOPMENT_K3D_DNS_RESOLVER must be a non-loopback IPv4 address or %s", developmentResolverK3dDefault)
	}
	path := filepath.Join(state.directory, "node-resolv.conf")
	if err := exclusiveWrite(path, []byte("nameserver "+address.String()+"\n"), 0644); err != nil {
		return nil, err
	}
	// k3d's DNS fix rewrites /etc/resolv.conf and conflicts with an explicit mount.
	r.env["K3D_FIX_DNS"] = "false"
	return []string{"--volume", path + ":/etc/resolv.conf:ro@server:0"}, nil
}

// automaticDevelopmentResolver returns the node resolver for an unset
// OCC_DEVELOPMENT_K3D_DNS_RESOLVER and where it came from, or zero to keep
// k3d's default. Linux Docker uses the host's upstream resolver, where k3d's
// gateway refuses queries on some iptables-nft hosts. On affected macOS setups,
// Docker Desktop's gateway drops queries and the Mac's resolvers may be
// reachable only from the host, so Docker Desktop uses its default-bridge
// resolver while other macOS engines keep k3d's default.
func (r *runner) automaticDevelopmentResolver(ctx context.Context, nodeImage string) automaticNodeResolver {
	if r.engine != "docker" {
		return automaticNodeResolver{}
	}
	switch developmentHostOS {
	case "linux":
		if address := hostUpstreamResolver(readHostResolverFile); address != "" {
			return automaticNodeResolver{address: address, origin: "this host's upstream"}
		}
	case "darwin":
		if address := r.dockerDesktopBridgeResolver(ctx, nodeImage); address != "" {
			return automaticNodeResolver{address: address, origin: "Docker Desktop's default-bridge"}
		}
	}
	return automaticNodeResolver{}
}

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
		cmd := r.command(attemptCtx, r.engine, "exec", server, "nslookup", developmentNodeDNSName)
		cmd.WaitDelay = engineCommandPipeWaitDelay
		output, err := cmd.CombinedOutput()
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
		if r.automaticResolver.selected() {
			return automaticNodeDNSError(server, r.automaticResolver)
		}
		configured := r.env["OCC_DEVELOPMENT_K3D_DNS_RESOLVER"]
		if configured == developmentResolverK3dDefault {
			configured = ""
		}
		return developmentNodeDNSError(server, configured, hostUpstreamResolver(readHostResolverFile))
	default:
		automatic := ""
		if r.automaticResolver.selected() {
			automatic = fmt.Sprintf(" The node uses %s resolver %s; OCC_DEVELOPMENT_K3D_DNS_RESOLVER=%s keeps k3d's default.", r.automaticResolver.origin, r.automaticResolver.address, developmentResolverK3dDefault)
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

func automaticNodeDNSError(server string, selected automaticNodeResolver) error {
	return fmt.Errorf("the k3d node %s cannot resolve %s: %s resolver %s, which startup gave the node because OCC_DEVELOPMENT_K3D_DNS_RESOLVER is unset, refused the query; set OCC_DEVELOPMENT_K3D_DNS_RESOLVER to an IPv4 DNS server the node can reach, or to %s to keep k3d's default node resolver, and run occ dev up again", server, developmentNodeDNSName, selected.origin, selected.address, developmentResolverK3dDefault)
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
		if errors.Is(err, context.DeadlineExceeded) {
			err = fmt.Errorf("timed out after %s", dockerDesktopProbeTimeout)
		}
		startupMessage(r.opts.Err, "Warning: could not read Docker's default-bridge DNS resolver for the k3d node (%v); keeping k3d's default. If image pulls stall, set OCC_DEVELOPMENT_K3D_DNS_RESOLVER to an IPv4 DNS server the node can reach.\n", err)
	}
	return address
}

// probeDockerDesktopBridgeResolver uses the profile's node image when Docker can
// run it. A k3d channel such as +v1.35 uses the pinned K3s image instead, which
// may require an additional pull separate from the cluster's node image.
func (r *runner) probeDockerDesktopBridgeResolver(ctx context.Context, nodeImage string) (string, error) {
	system, err := r.outputWithWaitDelay(ctx, engineCommandPipeWaitDelay, r.engine, "info", "--format", "{{.OperatingSystem}}")
	if err != nil || string(system) != "Docker Desktop" {
		return "", err
	}
	image := developmentProbeK3sImage(nodeImage)
	startupMessage(r.opts.Out, "Reading Docker Desktop's default-bridge DNS resolver from a throwaway %s container...\n", image)
	label := "org.openclaw.dev.dns-probe=" + rand.Text()
	data, err := r.outputWithWaitDelay(ctx, engineCommandPipeWaitDelay, r.engine, "run", "--rm", "--label", label, "--network", "bridge", "--entrypoint", "cat", image, "/etc/resolv.conf")
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		if cleanupErr := r.removeDockerDesktopProbe(label); cleanupErr != nil {
			startupMessage(r.opts.Err, "Warning: Docker DNS probe cleanup is unconfirmed (%v). Check this engine again with `docker ps -a --no-trunc --filter label=%s`.\n", cleanupErr, label)
		}
		return "", err
	}
	address := firstUpstreamNameserver(data)
	if address == "" {
		return "", errors.New("probe resolv.conf has no usable IPv4 nameserver")
	}
	return address, nil
}

var dockerProbeContainerID = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Killing the CLI can leave a created or running container. --rm needs the
// container to exit. A create already sent to Docker can also finish after
// the first lookup, so allow it time to appear and report an unresolved miss.
func (r *runner) removeDockerDesktopProbe(label string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for {
		id, err := r.outputWithWaitDelay(ctx, engineCommandPipeWaitDelay, r.engine, "ps", "--all", "--quiet", "--no-trunc", "--filter", "label="+label)
		if err != nil {
			return err
		}
		if len(id) != 0 {
			if !dockerProbeContainerID.Match(id) {
				return errors.New("expected one full container ID for the probe label")
			}
			_, err = r.outputWithWaitDelay(ctx, engineCommandPipeWaitDelay, r.engine, "rm", "--force", "--volumes", string(id))
			return err
		}
		select {
		case <-ctx.Done():
			return errors.New("no probe was visible before the cleanup deadline")
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func firstUpstreamNameserver(resolvConf []byte) string {
	for _, line := range strings.Split(string(resolvConf), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "nameserver" {
			continue
		}
		if address, ok := parseUsableIPv4Resolver(fields[1]); ok {
			return address.String()
		}
	}
	return ""
}

func parseUsableIPv4Resolver(raw string) (netip.Addr, bool) {
	address, err := netip.ParseAddr(raw)
	if err != nil || !address.Is4() || !address.IsGlobalUnicast() {
		return netip.Addr{}, false
	}
	return address, true
}
