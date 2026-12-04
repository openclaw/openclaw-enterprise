package occdev

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

const (
	channelEgressEnvoyVersion          = "v1.6.7"
	channelEgressControllerName        = "gateway.envoyproxy.io/gatewayclass-controller"
	defaultChannelEgressCommandTimeout = 180 * time.Second
	channelEgressDiscoveryTimeout      = 60 * time.Second
	channelEgressProbePollInterval     = 200 * time.Millisecond
)

var (
	channelEgressCRDs = []string{
		"gatewayclasses.gateway.networking.k8s.io",
		"gateways.gateway.networking.k8s.io",
		"httproutes.gateway.networking.k8s.io",
		"referencegrants.gateway.networking.k8s.io",
		"envoyproxies.gateway.envoyproxy.io",
		"envoypatchpolicies.gateway.envoyproxy.io",
		"httproutefilters.gateway.envoyproxy.io",
	}
	gatewayClassNamePattern = regexp.MustCompile(`^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$`)
)

// Read the chart's normal channel defaults and use the same settings in the
// external Installation. Discovery belongs to local setup, not the worker.
func (r *runner) prepareDevelopmentChannelEgress(ctx context.Context, state *developmentState) (map[string]any, error) {
	data, err := os.ReadFile(filepath.Join(r.opts.Repository, "deploy/helm/openclaw-enterprise/values.yaml"))
	if err != nil {
		return nil, err
	}
	var chart struct {
		ChannelEgress map[string]any `yaml:"channelEgress"`
	}
	if err := yaml.Unmarshal(data, &chart); err != nil {
		return nil, err
	}
	egress := chart.ChannelEgress
	if egress == nil {
		return nil, fmt.Errorf("chart channel defaults are missing")
	}
	nodes, err := r.output(ctx, "kubectl", "get", "nodes", "-o", "json")
	if err != nil {
		return nil, err
	}
	var list struct {
		Items []struct {
			Spec struct {
				PodCIDRs []string `json:"podCIDRs"`
			} `json:"spec"`
			Status struct {
				Addresses []struct {
					Address string `json:"address"`
				} `json:"addresses"`
			} `json:"status"`
		} `json:"items"`
	}
	if err := json.Unmarshal(nodes, &list); err != nil {
		return nil, err
	}
	exclusions := map[string]bool{}
	for _, node := range list.Items {
		if len(node.Spec.PodCIDRs) == 0 {
			return nil, fmt.Errorf("node Pod CIDRs are missing; channel exclusions cannot be discovered")
		}
		for _, cidr := range node.Spec.PodCIDRs {
			prefix, err := netip.ParsePrefix(cidr)
			if err != nil {
				return nil, err
			}
			exclusions[prefix.Masked().String()] = true
		}
		for _, item := range node.Status.Addresses {
			if address, err := netip.ParseAddr(item.Address); err == nil {
				exclusions[netip.PrefixFrom(address, address.BitLen()).String()] = true
			}
		}
	}
	ranges, err := r.output(ctx, "kubectl", "get", "servicecidrs", "-o", "json")
	if err != nil {
		return nil, fmt.Errorf("discover Service CIDRs for channel exclusions: %w", err)
	}
	var services struct {
		Items []struct {
			Spec struct {
				CIDRs []string `json:"cidrs"`
			} `json:"spec"`
		} `json:"items"`
	}
	if err := json.Unmarshal(ranges, &services); err != nil {
		return nil, err
	}
	if len(list.Items) == 0 || len(services.Items) == 0 {
		return nil, fmt.Errorf("node or Service CIDR discovery is incomplete")
	}
	for _, service := range services.Items {
		if len(service.Spec.CIDRs) == 0 {
			return nil, fmt.Errorf("Service CIDRs are missing")
		}
		for _, cidr := range service.Spec.CIDRs {
			prefix, err := netip.ParsePrefix(cidr)
			if err != nil {
				return nil, err
			}
			exclusions[prefix.Masked().String()] = true
		}
	}
	cidrs := make([]string, 0, len(exclusions))
	for cidr := range exclusions {
		cidrs = append(cidrs, cidr)
	}
	sort.Strings(cidrs)
	egress["excludedCidrs"] = cidrs
	egress["enabled"] = true
	installationPath := filepath.Join(state.directory, "installation.yaml")
	data, err = os.ReadFile(installationPath)
	if err != nil {
		return nil, err
	}
	var installation map[string]any
	if err := yaml.Unmarshal(data, &installation); err != nil {
		return nil, err
	}
	compute := installation["drivers"].(map[string]any)["compute"].(map[string]any)["configuration"].(map[string]any)
	settings := map[string]any{"gatewayNamespace": state.PlatformNamespace}
	for _, field := range []string{"gatewayName", "envoyNamespace", "serviceName", "listenerPortStart", "listenerPortEnd", "occListenerPort", "inspectionPort", "excludedCidrs"} {
		settings[field] = egress[field]
	}
	compute["runtime"].(map[string]any)["channelEgress"] = settings
	data, err = yaml.Marshal(installation)
	if err != nil {
		return nil, err
	}
	if err := replaceDevelopmentFile(installationPath, data); err != nil {
		return nil, err
	}
	return egress, nil
}

// verifyDevelopmentChannelEgress mirrors `scripts/setup-channel-egress check`
// in Go so local Kubernetes startup does not require python3 or yq on PATH.
func (r *runner) verifyDevelopmentChannelEgress(ctx context.Context, state *developmentState, values map[string]any, timeout time.Duration) error {
	if timeout < time.Second {
		timeout = time.Second
	}
	timeoutSeconds := int((timeout + time.Second - 1) / time.Second)
	waitTimeout := channelEgressWaitTimeout(time.Duration(timeoutSeconds) * time.Second)
	timeoutFlag := fmt.Sprintf("--timeout=%ds", timeoutSeconds)

	var egress map[string]any
	if raw, exists := values["channelEgress"]; exists {
		var ok bool
		egress, ok = raw.(map[string]any)
		if !ok {
			return fmt.Errorf("use explicit rendered channel settings")
		}
	}
	enabled, ok := egress["enabled"].(bool)
	if !ok {
		return fmt.Errorf("use explicit rendered channel settings")
	}
	if !enabled {
		fmt.Fprintln(r.opts.Out, "Channels disabled; no Envoy dependency or probe changes.")
		return nil
	}

	envoyNamespace := developmentEnvoyNamespace
	if raw, exists := egress["envoyNamespace"]; exists {
		value, ok := raw.(string)
		if !ok || !namespaceName.MatchString(value) || len(value) > 63 {
			return fmt.Errorf("use explicit rendered channel settings")
		}
		envoyNamespace = value
	}
	gatewayClass := "eg"
	if raw, exists := egress["gatewayClassName"]; exists {
		value, ok := raw.(string)
		if !ok || !gatewayClassNamePattern.MatchString(value) || len(value) > 253 {
			return fmt.Errorf("use explicit rendered channel settings")
		}
		gatewayClass = value
	}

	exclusions, ok := stringSliceSetting(egress["excludedCidrs"])
	if !ok || len(exclusions) == 0 {
		return fmt.Errorf("supply explicit complete Pod, Service and node exclusions in the rendered channel values")
	}
	networks := make([]netip.Prefix, 0, len(exclusions))
	for _, value := range exclusions {
		prefix, err := parseStrictPrefix(value)
		if err != nil {
			return err
		}
		networks = append(networks, prefix)
	}

	kubeArgs := []string{
		"--kubeconfig", filepath.Join(state.directory, "kubeconfig"),
		"--context", "k3d-" + state.Cluster,
		"--request-timeout=30s",
	}

	if err := r.verifyChannelEgressExclusions(ctx, kubeArgs, networks); err != nil {
		return err
	}
	if _, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"get", "namespace", envoyNamespace, "--ignore-not-found", "-o", "json"); err != nil {
		return err
	}
	for _, crd := range channelEgressCRDs {
		if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
			"wait", "crd", crd, "--for=condition=Established", timeoutFlag); err != nil {
			return err
		}
	}

	deploymentData, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"-n", envoyNamespace, "get", "deployment", "envoy-gateway", "-o", "json")
	if err != nil {
		return err
	}
	var deployment struct {
		Spec struct {
			Template struct {
				Spec struct {
					Containers []struct {
						Image string `json:"image"`
					} `json:"containers"`
				} `json:"spec"`
			} `json:"template"`
		} `json:"spec"`
	}
	if err := json.Unmarshal(deploymentData, &deployment); err != nil {
		return fmt.Errorf("invalid Envoy controller deployment response")
	}
	expectedImage := "envoyproxy/gateway:" + channelEgressEnvoyVersion
	hasPinnedImage := false
	for _, container := range deployment.Spec.Template.Spec.Containers {
		if strings.TrimPrefix(container.Image, "docker.io/") == expectedImage {
			hasPinnedImage = true
			break
		}
	}
	if !hasPinnedImage {
		return fmt.Errorf("Envoy controller must use the qualified %s image", channelEgressEnvoyVersion)
	}

	configMapData, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"-n", envoyNamespace, "get", "configmap", "envoy-gateway-config", "-o", "json")
	if err != nil {
		return err
	}
	var configMap struct {
		Data map[string]string `json:"data"`
	}
	if err := json.Unmarshal(configMapData, &configMap); err != nil {
		return fmt.Errorf("invalid envoy-gateway-config response")
	}
	rawConfig, ok := configMap.Data["envoy-gateway.yaml"]
	if !ok {
		return fmt.Errorf("envoy-gateway-config is missing envoy-gateway.yaml")
	}
	patchEnabled, err := envoyPatchPolicyEnabled(rawConfig)
	if err != nil {
		return err
	}
	if !patchEnabled {
		return fmt.Errorf("EnvoyPatchPolicy is disabled; the existing controller owner must enable it")
	}

	if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
		"-n", envoyNamespace, "rollout", "status", "deployment/envoy-gateway", timeoutFlag); err != nil {
		return err
	}

	classData, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"get", "gatewayclass", gatewayClass, "--ignore-not-found", "-o", "json")
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(classData)) == 0 {
		return fmt.Errorf("create the selected GatewayClass before checking")
	}
	var class struct {
		Spec struct {
			ControllerName string `json:"controllerName"`
		} `json:"spec"`
	}
	if err := json.Unmarshal(classData, &class); err != nil {
		return fmt.Errorf("invalid GatewayClass response")
	}
	if class.Spec.ControllerName != channelEgressControllerName {
		return fmt.Errorf("GatewayClass belongs to another controller")
	}
	if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
		"wait", "gatewayclass", gatewayClass, "--for=condition=Accepted", timeoutFlag); err != nil {
		return err
	}

	if err := r.probeDevelopmentChannelEgress(ctx, kubeArgs, envoyNamespace, gatewayClass, timeout, timeoutFlag, waitTimeout); err != nil {
		return err
	}
	fmt.Fprintln(r.opts.Out, "Envoy CRDs, pinned controller, GatewayClass and actual patch delivery verified.")
	return nil
}

func (r *runner) verifyChannelEgressExclusions(ctx context.Context, kubeArgs []string, networks []netip.Prefix) error {
	var observed []netip.Prefix
	complete := true
	for _, kind := range []string{"nodes", "servicecidrs"} {
		data, exited, err := r.channelEgressKubectlCall(ctx, channelEgressDiscoveryTimeout, nil, kubeArgs, "get", kind, "-o", "json")
		if err != nil {
			if exited {
				complete = false
				continue
			}
			return err
		}
		if kind == "nodes" {
			var list struct {
				Items []struct {
					Spec struct {
						PodCIDRs []string `json:"podCIDRs"`
					} `json:"spec"`
					Status struct {
						Addresses []struct {
							Type    string `json:"type"`
							Address string `json:"address"`
						} `json:"addresses"`
					} `json:"status"`
				} `json:"items"`
			}
			if err := json.Unmarshal(data, &list); err != nil {
				return fmt.Errorf("invalid cluster range discovery response")
			}
			complete = complete && len(list.Items) > 0
			for _, item := range list.Items {
				complete = complete && len(item.Spec.PodCIDRs) > 0
				for _, cidr := range item.Spec.PodCIDRs {
					prefix, err := parseStrictPrefix(cidr)
					if err != nil {
						return fmt.Errorf("discovered node Pod CIDR is invalid")
					}
					observed = append(observed, prefix)
				}
				for _, address := range item.Status.Addresses {
					if address.Type == "InternalIP" || address.Type == "ExternalIP" {
						ip, err := netip.ParseAddr(address.Address)
						if err != nil || ip.Zone() != "" {
							return fmt.Errorf("discovered node address is invalid")
						}
						observed = append(observed, netip.PrefixFrom(ip, ip.BitLen()))
					}
				}
			}
		} else {
			var list struct {
				Items []struct {
					Spec struct {
						CIDRs []string `json:"cidrs"`
					} `json:"spec"`
				} `json:"items"`
			}
			if err := json.Unmarshal(data, &list); err != nil {
				return fmt.Errorf("invalid cluster range discovery response")
			}
			complete = complete && len(list.Items) > 0
			for _, item := range list.Items {
				complete = complete && len(item.Spec.CIDRs) > 0
				for _, cidr := range item.Spec.CIDRs {
					prefix, err := parseStrictPrefix(cidr)
					if err != nil {
						return fmt.Errorf("discovered Service CIDR is invalid")
					}
					observed = append(observed, prefix)
				}
			}
		}
	}
	for _, network := range observed {
		if !slices.ContainsFunc(networks, func(candidate netip.Prefix) bool {
			return prefixSubnetOf(network, candidate)
		}) {
			return fmt.Errorf("channel exclusions omit a discovered Pod, Service or node range; no dependency changes made")
		}
	}
	if !complete {
		fmt.Fprintln(r.opts.Err, "Cluster range discovery is incomplete; the explicit exclusions must be independently verified by the operator.")
	}
	return nil
}

func (r *runner) probeDevelopmentChannelEgress(ctx context.Context, kubeArgs []string, envoyNamespace, gatewayClass string, timeout time.Duration, timeoutFlag string, waitTimeout time.Duration) (result error) {
	suffix, err := randomChannelEgressHex(6)
	if err != nil {
		return err
	}
	marker, err := randomChannelEgressHex(16)
	if err != nil {
		return err
	}
	name := "oce-channel-probe-" + suffix
	selector := fmt.Sprintf("gateway.envoyproxy.io/owning-gateway-name=%s,gateway.envoyproxy.io/owning-gateway-namespace=%s", name, name)

	fmt.Fprintf(r.opts.Err, "Creating temporary channel probe namespace %s; retain this name if creation has an uncertain outcome.\n", name)
	createdData, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"create", "namespace", name, "-o", "json")
	if err != nil {
		return err
	}
	var created struct {
		Metadata struct {
			UID string `json:"uid"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(createdData, &created); err != nil || created.Metadata.UID == "" {
		return fmt.Errorf("channel probe namespace creation did not return a UID")
	}
	namespaceUID := created.Metadata.UID
	fmt.Fprintf(r.opts.Err, "Temporary channel probe: namespace %s, UID %s\n", name, namespaceUID)

	var policyUID string
	defer func() {
		cleanupBudget := 2*waitTimeout + time.Minute
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupBudget)
		defer cancel()
		if err := r.cleanupChannelEgressProbe(cleanupCtx, kubeArgs, envoyNamespace, name, selector, namespaceUID, policyUID, timeoutFlag, waitTimeout); err != nil {
			result = errors.Join(result, err)
		}
	}()

	policy := map[string]any{
		"apiVersion": "networking.k8s.io/v1",
		"kind":       "NetworkPolicy",
		"metadata":   map[string]any{"name": name, "namespace": envoyNamespace},
		"spec": map[string]any{
			"podSelector": map[string]any{
				"matchLabels": map[string]string{
					"gateway.envoyproxy.io/owning-gateway-name":      name,
					"gateway.envoyproxy.io/owning-gateway-namespace": name,
				},
			},
			"policyTypes": []string{"Ingress", "Egress"},
			"ingress":     []any{},
			"egress": []any{
				map[string]any{
					"to": []any{
						map[string]any{
							"podSelector": map[string]any{
								"matchLabels": map[string]string{"control-plane": "envoy-gateway"},
							},
						},
					},
					"ports": []any{
						map[string]any{"protocol": "TCP", "port": 18000},
					},
				},
				map[string]any{
					"to": []any{
						map[string]any{
							"namespaceSelector": map[string]any{
								"matchLabels": map[string]string{"kubernetes.io/metadata.name": "kube-system"},
							},
							"podSelector": map[string]any{
								"matchLabels": map[string]string{"k8s-app": "kube-dns"},
							},
						},
					},
					"ports": []any{
						map[string]any{"protocol": "UDP", "port": 53},
						map[string]any{"protocol": "TCP", "port": 53},
					},
				},
			},
		},
	}
	policyBytes, err := json.Marshal(policy)
	if err != nil {
		return err
	}
	policyCreatedData, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, policyBytes, kubeArgs,
		"create", "-f", "-", "-o", "json")
	if err != nil {
		return err
	}
	var policyCreated struct {
		Metadata struct {
			UID string `json:"uid"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(policyCreatedData, &policyCreated); err != nil || policyCreated.Metadata.UID == "" {
		return fmt.Errorf("channel probe NetworkPolicy creation did not return a UID")
	}
	policyUID = policyCreated.Metadata.UID

	hcm := map[string]any{
		"name": "envoy.filters.network.http_connection_manager",
		"typed_config": map[string]any{
			"@type":       "type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
			"stat_prefix": "channel_probe",
			"route_config": map[string]any{
				"name": "probe",
				"virtual_hosts": []any{
					map[string]any{
						"name":    "probe",
						"domains": []string{"*"},
						"routes": []any{
							map[string]any{
								"match": map[string]any{"prefix": "/"},
								"direct_response": map[string]any{
									"status": 200,
									"body":   map[string]any{"inline_string": marker},
								},
							},
						},
					},
				},
			},
			"http_filters": []any{
				map[string]any{
					"name": "envoy.filters.http.router",
					"typed_config": map[string]any{
						"@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router",
					},
				},
			},
		},
	}
	resources := map[string]any{
		"apiVersion": "v1",
		"kind":       "List",
		"items": []any{
			map[string]any{
				"apiVersion": "gateway.envoyproxy.io/v1alpha1",
				"kind":       "EnvoyProxy",
				"metadata":   map[string]any{"name": name, "namespace": name},
				"spec": map[string]any{
					"provider": map[string]any{
						"type": "Kubernetes",
						"kubernetes": map[string]any{
							"envoyService": map[string]any{"type": "ClusterIP"},
						},
					},
				},
			},
			map[string]any{
				"apiVersion": "gateway.networking.k8s.io/v1",
				"kind":       "Gateway",
				"metadata":   map[string]any{"name": name, "namespace": name},
				"spec": map[string]any{
					"gatewayClassName": gatewayClass,
					"infrastructure": map[string]any{
						"parametersRef": map[string]any{
							"group": "gateway.envoyproxy.io",
							"kind":  "EnvoyProxy",
							"name":  name,
						},
					},
					"listeners": []any{
						map[string]any{"name": "probe", "protocol": "HTTP", "port": 18080},
					},
				},
			},
			map[string]any{
				"apiVersion": "gateway.envoyproxy.io/v1alpha1",
				"kind":       "EnvoyPatchPolicy",
				"metadata":   map[string]any{"name": name, "namespace": name},
				"spec": map[string]any{
					"type": "JSONPatch",
					"targetRef": map[string]any{
						"group": "gateway.networking.k8s.io",
						"kind":  "Gateway",
						"name":  name,
					},
					"jsonPatches": []any{
						map[string]any{
							"type": "type.googleapis.com/envoy.config.listener.v3.Listener",
							"name": fmt.Sprintf("%s/%s/probe", name, name),
							"operation": map[string]any{
								"op":    "replace",
								"path":  "/default_filter_chain",
								"value": map[string]any{"filters": []any{hcm}},
							},
						},
					},
				},
			},
		},
	}
	resourcesBytes, err := json.Marshal(resources)
	if err != nil {
		return err
	}
	if _, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, resourcesBytes, kubeArgs, "create", "-f", "-"); err != nil {
		return err
	}
	if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
		"-n", name, "wait", "gateway", name, "--for=condition=Programmed", timeoutFlag); err != nil {
		return err
	}
	if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
		"-n", envoyNamespace, "wait", "pod", "-l", selector, "--for=condition=Ready", timeoutFlag); err != nil {
		return err
	}
	podsData, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"-n", envoyNamespace, "get", "pods", "-l", selector, "-o", "json")
	if err != nil {
		return err
	}
	var pods struct {
		Items []struct {
			Metadata struct {
				Name string `json:"name"`
			} `json:"metadata"`
		} `json:"items"`
	}
	if err := json.Unmarshal(podsData, &pods); err != nil {
		return fmt.Errorf("invalid channel probe pod list response")
	}
	if len(pods.Items) != 1 || pods.Items[0].Metadata.Name == "" {
		return fmt.Errorf("probe expected exactly one owned Envoy Pod")
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("allocate local port for channel egress probe: %w", err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		return fmt.Errorf("release local port for channel egress probe: %w", err)
	}

	pfCtx, pfCancel := context.WithCancel(ctx)
	pfArgs := append(slices.Clone(kubeArgs),
		"-n", envoyNamespace, "port-forward", "pod/"+pods.Items[0].Metadata.Name,
		fmt.Sprintf("%d:18080", port), "--address=127.0.0.1")
	pfCmd := r.command(pfCtx, "kubectl", pfArgs...)
	pfCmd.WaitDelay = 10 * time.Second
	if err := pfCmd.Start(); err != nil {
		pfCancel()
		if errors.Is(err, exec.ErrNotFound) {
			return fmt.Errorf("kubectl is required on PATH")
		}
		return fmt.Errorf("kubectl failed; inspect selected Envoy resources with the operator tools")
	}
	pfDone := make(chan struct{})
	go func() {
		_ = pfCmd.Wait()
		close(pfDone)
	}()
	defer func() {
		pfCancel()
		<-pfDone
	}()

	transport := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	probeURL := fmt.Sprintf("http://127.0.0.1:%d/", port)
	pollCtx, pollCancel := context.WithTimeout(ctx, timeout)
	defer pollCancel()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("actual Envoy patch delivery probe canceled: %w", ctx.Err())
		case <-pfDone:
			if ctx.Err() != nil {
				return fmt.Errorf("actual Envoy patch delivery probe canceled: %w", ctx.Err())
			}
			return fmt.Errorf("probe port-forward stopped")
		default:
		}
		req, err := http.NewRequestWithContext(pollCtx, http.MethodGet, probeURL, nil)
		if err != nil {
			return err
		}
		resp, err := client.Do(req)
		if err == nil {
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1025))
			resp.Body.Close()
			if readErr == nil && resp.StatusCode == http.StatusOK && string(body) == marker {
				return nil
			}
		}
		timer := time.NewTimer(channelEgressProbePollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("actual Envoy patch delivery probe canceled: %w", ctx.Err())
		case <-pfDone:
			timer.Stop()
			if ctx.Err() != nil {
				return fmt.Errorf("actual Envoy patch delivery probe canceled: %w", ctx.Err())
			}
			return fmt.Errorf("probe port-forward stopped")
		case <-pollCtx.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return fmt.Errorf("actual Envoy patch delivery probe canceled: %w", ctx.Err())
			}
			return fmt.Errorf("actual Envoy patch delivery probe timed out")
		case <-timer.C:
		}
	}
}

// Deletion is UID-conditioned through the Kubernetes API, so a replaced
// namespace or NetworkPolicy is never deleted merely because it reused the probe name.
func (r *runner) cleanupChannelEgressProbe(ctx context.Context, kubeArgs []string, envoyNamespace, name, selector, namespaceUID, policyUID, timeoutFlag string, waitTimeout time.Duration) error {
	directory, err := os.MkdirTemp("", "oce-probe-cleanup-")
	if err != nil {
		return fmt.Errorf("create channel probe cleanup directory: %w", err)
	}
	defer os.RemoveAll(directory)

	nsDeletePath := filepath.Join(directory, "namespace-delete.json")
	nsDeleteBody, err := json.Marshal(map[string]any{
		"apiVersion":    "v1",
		"kind":          "DeleteOptions",
		"preconditions": map[string]string{"uid": namespaceUID},
	})
	if err != nil {
		return err
	}
	if err := exclusiveWrite(nsDeletePath, nsDeleteBody, 0o600); err != nil {
		return err
	}
	if _, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
		"delete", "--raw", "/api/v1/namespaces/"+name, "-f", nsDeletePath); err != nil {
		return fmt.Errorf("delete channel probe namespace %s: %w", name, err)
	}
	// Keep the NetworkPolicy in place until every owned Envoy Pod is gone.
	if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
		"-n", envoyNamespace, "wait", "pods", "-l", selector, "--for=delete", timeoutFlag); err != nil {
		return fmt.Errorf("wait for channel probe pods deletion in %s: %w", envoyNamespace, err)
	}
	var cleanupErr error
	if policyUID != "" {
		policyDeletePath := filepath.Join(directory, "networkpolicy-delete.json")
		policyDeleteBody, err := json.Marshal(map[string]any{
			"apiVersion":    "v1",
			"kind":          "DeleteOptions",
			"preconditions": map[string]string{"uid": policyUID},
		})
		if err != nil {
			cleanupErr = errors.Join(cleanupErr, err)
		} else if err := exclusiveWrite(policyDeletePath, policyDeleteBody, 0o600); err != nil {
			cleanupErr = errors.Join(cleanupErr, err)
		} else if _, err := r.channelEgressKubectl(ctx, defaultChannelEgressCommandTimeout, nil, kubeArgs,
			"delete", "--raw", "/apis/networking.k8s.io/v1/namespaces/"+envoyNamespace+"/networkpolicies/"+name, "-f", policyDeletePath); err != nil {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("delete channel probe networkpolicy %s: %w", name, err))
		}
	}
	if _, err := r.channelEgressKubectl(ctx, waitTimeout, nil, kubeArgs,
		"wait", "namespace", name, "--for=delete", timeoutFlag); err != nil {
		cleanupErr = errors.Join(cleanupErr, fmt.Errorf("wait for channel probe namespace %s deletion: %w", name, err))
	}
	return cleanupErr
}

func (r *runner) channelEgressKubectl(ctx context.Context, cmdTimeout time.Duration, stdin []byte, kubeArgs []string, extraArgs ...string) ([]byte, error) {
	out, _, err := r.channelEgressKubectlCall(ctx, cmdTimeout, stdin, kubeArgs, extraArgs...)
	return out, err
}

func (r *runner) channelEgressKubectlCall(ctx context.Context, cmdTimeout time.Duration, stdin []byte, kubeArgs []string, extraArgs ...string) ([]byte, bool, error) {
	callCtx, cancel := context.WithTimeout(ctx, cmdTimeout)
	defer cancel()
	args := make([]string, 0, len(kubeArgs)+len(extraArgs))
	args = append(args, kubeArgs...)
	args = append(args, extraArgs...)
	cmd := r.command(callCtx, "kubectl", args...)
	cmd.Stderr = io.Discard
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	out, err := cmd.Output()
	if err == nil {
		return out, false, nil
	}
	if errors.Is(err, exec.ErrNotFound) {
		return nil, false, fmt.Errorf("kubectl is required on PATH")
	}
	if ctx.Err() != nil {
		return nil, false, fmt.Errorf("kubectl failed: %w", ctx.Err())
	}
	if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
		return nil, false, fmt.Errorf("kubectl timed out after %ds; inspect selected Envoy resources with the operator tools", int(cmdTimeout/time.Second))
	}
	var exitErr *exec.ExitError
	return nil, errors.As(err, &exitErr), fmt.Errorf("kubectl failed; inspect selected Envoy resources with the operator tools")
}

func channelEgressWaitTimeout(timeout time.Duration) time.Duration {
	return max(defaultChannelEgressCommandTimeout, timeout+30*time.Second)
}

func stringSliceSetting(raw any) ([]string, bool) {
	switch value := raw.(type) {
	case []string:
		return value, true
	case []any:
		out := make([]string, 0, len(value))
		for _, item := range value {
			text, ok := item.(string)
			if !ok {
				return nil, false
			}
			out = append(out, text)
		}
		return out, true
	default:
		return nil, false
	}
}

func parseStrictPrefix(raw string) (netip.Prefix, error) {
	prefix, err := netip.ParsePrefix(raw)
	if err != nil || prefix != prefix.Masked() {
		return netip.Prefix{}, fmt.Errorf("channel exclusions must use canonical CIDR notation")
	}
	return prefix, nil
}

func prefixSubnetOf(network, candidate netip.Prefix) bool {
	if network.Addr().Is4() != candidate.Addr().Is4() {
		return false
	}
	return candidate.Bits() <= network.Bits() && candidate.Contains(network.Addr())
}

func envoyPatchPolicyEnabled(raw string) (bool, error) {
	decoder := yaml.NewDecoder(strings.NewReader(raw))
	var config map[string]any
	if err := decoder.Decode(&config); err != nil {
		if errors.Is(err, io.EOF) {
			return false, nil
		}
		return false, fmt.Errorf("envoy-gateway-config contains invalid YAML")
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return false, fmt.Errorf("envoy-gateway-config contains invalid YAML")
	}
	extensions, ok := config["extensionApis"].(map[string]any)
	if !ok {
		return false, nil
	}
	enabled, ok := extensions["enableEnvoyPatchPolicy"].(bool)
	return ok && enabled, nil
}

func randomChannelEgressHex(size int) (string, error) {
	data := make([]byte, size)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return hex.EncodeToString(data), nil
}
