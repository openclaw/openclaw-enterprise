{{/* Envoy Gateway v1.6.7 shifts privileged Service ports on the proxy Pod.
     Compute and NetworkPolicy must use the same Pod port. */}}
{{- define "openclaw.gatewayRouting.privateTargetPort" -}}
{{- $port := int .Values.gatewayRouting.private.listenerPort -}}
{{- if lt $port 1024 -}}{{- add 10000 $port -}}{{- else -}}{{- $port -}}{{- end -}}
{{- end -}}

{{/* The check Job, API and worker read this same value from their Pod templates.
     A change to effective routing rolls both Deployments. Omit automatic hostnames
     so Compute can distinguish Service DNS from an explicit two-cluster endpoint. */}}
{{- define "openclaw.gatewayRouting.controllerInput" -}}
{{- $routing := .Values.gatewayRouting -}}
{{- if not $routing.enabled -}}
{"enabled":false}
{{- else -}}
{{- $private := $routing.private -}}
{{- $public := default dict $routing.public -}}
{{- $input := dict
    "enabled" true
    "tenantGatewayPort" (int $routing.tenantGatewayPort)
    "gatewayName" (include "openclaw.gatewayRouting.gatewayName" .)
    "gatewayNamespace" .Release.Namespace
    "envoyNamespace" $routing.envoyNamespace
    "endpointPort" (int (default $private.listenerPort $private.endpointPort))
    "envoyHttpsTargetPort" (include "openclaw.gatewayRouting.privateTargetPort" . | int)
    "public" (dict "domains" (default list $public.domains) "externalPort" (int (default 443 $public.externalPort))) -}}
{{- if $private.hostname -}}{{- $_ := set $input "hostname" $private.hostname -}}{{- end -}}
{{- mustToJson $input -}}
{{- end -}}
{{- end -}}

{{/* cert-manager requests DNS SANs. Even a canonical IPv4 address cannot verify
     against one. Numeric and hexadecimal final labels also trigger address parsing. */}}
{{- define "openclaw.gatewayRouting.dns" -}}
{{- if or (gt (len .value) 253) (not (regexMatch "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$" .value)) -}}
{{- fail (printf "%s must be a DNS hostname without a port or path" .name) -}}
{{- end -}}
{{- if regexMatch "(^|\\.)(?:0x[0-9a-f]*|[0-9]+)$" .value -}}
{{- fail (printf "%s must be a DNS hostname without a numeric or 0x last label. Use a DNS name that the TLS certificate covers." .name) -}}
{{- end -}}
{{- end -}}

{{/* Index only validated names. Check the pair after reading both entries so
     the reserved preview namespace cannot depend on list order. */}}
{{- define "openclaw.gatewayRouting.purposes" -}}
{{- $public := default dict .Values.gatewayRouting.public -}}
{{- $purposes := dict -}}
{{- range $i, $entry := $public.domains -}}
{{- $path := printf "gatewayRouting.public.domains[%d]" $i -}}
{{- if or (not (kindIs "map" $entry)) (ne (len $entry) 2) (not (kindIs "string" $entry.hostname)) (not (has $entry.purpose (list "sandbox" "channels"))) -}}
{{- fail (printf "%s requires only hostname and purpose (sandbox or channels)" $path) -}}
{{- end -}}
{{- if hasKey $purposes $entry.purpose -}}{{- fail (printf "%s repeats purpose %s" $path $entry.purpose) -}}{{- end -}}
{{- $name := $entry.hostname -}}
{{- if eq $entry.purpose "sandbox" -}}
{{- $name = trimPrefix "*." $name -}}
{{- if or (eq $name $entry.hostname) (not (contains "." $name)) -}}{{- fail (printf "%s.hostname must be a DNS hostname with a leading *. and a multi-label suffix" $path) -}}{{- end -}}
{{- if gt (len $name) 214 -}}{{- fail (printf "%s.hostname suffix must not exceed 214 characters, leaving room for the agent-<32 hex>. prefix" $path) -}}{{- end -}}
{{- end -}}
{{- include "openclaw.gatewayRouting.dns" (dict "name" (printf "%s.hostname" $path) "value" $name) -}}
{{- $_ := set $purposes $entry.purpose $name -}}
{{- end -}}
{{- if and $purposes.sandbox $purposes.channels -}}
{{- $suffix := printf ".%s" $purposes.sandbox -}}
{{- if and (hasSuffix $suffix $purposes.channels) (regexMatch "^agent-[0-9a-f]{32}$" (trimSuffix $suffix $purposes.channels)) -}}
{{- fail "gatewayRouting.public.domains reserves Agent preview hostnames for sandbox" -}}
{{- end -}}
{{- end -}}
{{- mustToJson $purposes -}}
{{- end -}}

{{- define "openclaw.gatewayRouting.validatePublic" -}}
{{- $routing := .Values.gatewayRouting -}}
{{- $public := $routing.public -}}
{{- $purposes := include "openclaw.gatewayRouting.purposes" . | fromJson -}}
{{- $privateHost := include "openclaw.gatewayRouting.hostname" . -}}
{{- $admin := .Values.agentNativeAdmin -}}
{{- $console := trimSuffix "." (lower (urlParse (trim .Values.auth.baseUrl)).hostname) -}}
{{- $cookie := include "openclaw.sharedCookieDomain" . -}}
{{- range $purpose, $name := $purposes -}}
{{- $wildcardPrivate := eq (regexReplaceAll "^[^.]+[.]" $privateHost "") $name -}}
{{- if or (eq $privateHost $name) (and (eq $purpose "sandbox") $wildcardPrivate) -}}
{{- fail "gatewayRouting.public.domains must exclude the private Gateway hostname" -}}
{{- end -}}
{{- if eq $admin.sessionMode "host-only-exchange" -}}
{{- if eq $purpose "sandbox" -}}{{- fail "agentNativeAdmin host-only-exchange does not support sandbox preview" -}}{{- end -}}
{{- if or (eq $name $console) (eq $name $admin.domain) (hasSuffix (printf ".%s" $admin.domain) $name) -}}
{{- fail "gatewayRouting.public.domains must exclude Console and native admin hosts" -}}
{{- end -}}
{{- else if or (eq $name $cookie) (hasSuffix (printf ".%s" $cookie) $name) (and (eq $purpose "sandbox") (hasSuffix (printf ".%s" $name) $cookie)) -}}
{{- fail "gatewayRouting.public.domains must stay outside the OCE shared session cookie domain" -}}
{{- end -}}
{{- end -}}
{{- if $purposes.sandbox -}}
{{- if ge (int $routing.tenantGatewayPort) 65535 -}}{{- fail "gatewayRouting.tenantGatewayPort must leave room for the adjacent sandbox port" -}}{{- end -}}
{{- if eq (add1 $routing.tenantGatewayPort) 18791 -}}{{- fail "gatewayRouting.tenantGatewayPort cannot be 18790 with sandbox because the adjacent port is the reserved runtime status port 18791" -}}{{- end -}}
{{- end -}}
{{- if not $public.tlsSecretName -}}{{- fail "gatewayRouting.public.tlsSecretName must reference a certificate Secret covering all public names" -}}{{- end -}}
{{- $port := int $public.listenerPort -}}
{{- if or (lt $port 1024) (eq $port (include "openclaw.gatewayRouting.privateTargetPort" . | int)) -}}
{{- fail "gatewayRouting.public.listenerPort must be an integer unprivileged port distinct from private Envoy HTTPS listener and target ports" -}}
{{- end -}}
{{- if or (not (kindIs "slice" $public.ingressPeers)) (not $public.ingressPeers) -}}
{{- fail "gatewayRouting.public.ingressPeers must explicitly select public ingress sources" -}}
{{- end -}}
{{- range $index, $peer := $public.ingressPeers -}}
{{- $name := printf "gatewayRouting.public.ingressPeers[%d]" $index -}}
{{- include "openclaw.networkPolicy.peer" (dict "name" $name "value" $peer) -}}
{{- if $peer.ipBlock -}}
{{- include "openclaw.gatewayRouting.restrictCidr" (dict "name" $name "value" $peer.ipBlock.cidr) -}}
{{- else -}}
{{- /* A negative expression can match every unlabeled source. Every Namespace
     has its name label, so Exists on that label alone is also an open rule. */ -}}
{{- $restricted := false -}}
{{- range $kind := list "namespaceSelector" "podSelector" -}}
{{- $selector := default dict (index $peer $kind) -}}
{{- if $selector.matchLabels -}}{{- $restricted = true -}}{{- end -}}
{{- range $expr := $selector.matchExpressions -}}
{{- $universal := and (eq $kind "namespaceSelector") (eq $expr.key "kubernetes.io/metadata.name") -}}
{{- if or (eq $expr.operator "In") (and (eq $expr.operator "Exists") (not $universal)) -}}{{- $restricted = true -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- if not $restricted -}}{{- fail (printf "%s requires a positive namespace or Pod selector" $name) -}}{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* IPv4-mapped IPv6 /96 can normalize to IPv4 /0. Compare bits so compressed,
     dotted and expanded spellings receive the same check. */}}
{{- define "openclaw.gatewayRouting.restrictCidr" -}}
{{- $cidr := splitList " " (include "openclaw.networkPolicy.cidrBits" .) -}}
{{- $mapped := printf "%s%s" (repeat 80 "0") (repeat 16 "1") -}}
{{- if or (eq (first $cidr) "0") (and (eq (first $cidr) "96") (hasPrefix $mapped (last $cidr))) -}}
{{- fail (printf "%s must not allow every address" .name) -}}
{{- end -}}
{{- end -}}

{{- define "openclaw.gatewayRouting.validate" -}}
{{- $routing := .Values.gatewayRouting -}}
{{- if hasKey $routing "envoyImage" -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.envoyImage" "value" $routing.envoyImage) -}}
{{- if $routing.envoyImage -}}
{{- include "openclaw.validateImageReference" (dict "label" "gatewayRouting.envoyImage" "image" $routing.envoyImage) -}}
{{- end -}}
{{- end -}}
{{- if not (kindIs "bool" $routing.enabled) -}}{{- fail "gatewayRouting.enabled must be a boolean" -}}{{- end -}}
{{- range $key, $_ := $routing -}}
{{- if has $key (list "hostname" "apiKeySecretName" "caSecretName" "caSecretKey" "tlsSecretName" "remoteNodeCidrs" "issuerRef") -}}
{{- fail (printf "gatewayRouting.%s is obsolete. Use gatewayRouting.private.%s" $key $key) -}}
{{- else if eq $key "envoyHttpsTargetPort" -}}
{{- fail "Remove obsolete gatewayRouting.envoyHttpsTargetPort. Helm derives the Envoy Pod port from gatewayRouting.private.listenerPort" -}}
{{- else if eq $key "sandbox" -}}
{{- fail "gatewayRouting.sandbox is obsolete. Use gatewayRouting.public.domains, listenerPort, tlsSecretName and ingressPeers" -}}
{{- else if not (has $key (list "enabled" "gatewayClassName" "gatewayName" "envoyNamespace" "envoyImage" "serviceType" "tenantGatewayPort" "envoyGatewayPodLabels" "private" "public")) -}}
{{- fail (printf "unknown gatewayRouting.%s" $key) -}}
{{- end -}}
{{- end -}}
{{- $public := default dict $routing.public -}}
{{- if and (hasKey $routing "private") (not (kindIs "map" $routing.private)) -}}{{- fail "gatewayRouting.private must be a map" -}}{{- end -}}
{{- if and (hasKey $routing "public") (not (kindIs "map" $routing.public)) -}}{{- fail "gatewayRouting.public must be a map" -}}{{- end -}}
{{- range $key, $_ := $public -}}
{{- if not (has $key (list "domains" "tlsSecretName" "listenerPort" "externalPort" "ingressPeers")) -}}{{- fail (printf "unknown gatewayRouting.public.%s" $key) -}}{{- end -}}
{{- end -}}
{{- range $key, $_ := $routing.private -}}
{{- if not (has $key (list "hostname" "apiKeySecretName" "caSecretName" "caSecretKey" "tlsMode" "tlsSecretName" "remoteNodeCidrs" "issuerRef" "listenerPort" "endpointPort" "certificateProfile")) -}}{{- fail (printf "unknown gatewayRouting.private.%s" $key) -}}{{- end -}}
{{- end -}}
{{- $private := default dict $routing.private -}}
{{- if and (hasKey $private "tlsMode") (not (kindIs "invalid" $private.tlsMode)) -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.private.tlsMode" "value" $private.tlsMode) -}}
{{- end -}}
{{- $tlsMode := default "cert-manager" $private.tlsMode -}}
{{- if not (has $tlsMode (list "cert-manager" "existingSecret")) -}}
{{- fail "gatewayRouting.private.tlsMode must be cert-manager or existingSecret" -}}
{{- end -}}
{{- $certificateProfile := "" -}}
{{- if hasKey $routing.private "certificateProfile" -}}
{{- $certificateProfile = $routing.private.certificateProfile -}}
{{- end -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.private.certificateProfile" "value" $certificateProfile) -}}
{{- if not (has $certificateProfile (list "" "ecdsa-p384-sha384-v1")) -}}{{- fail "gatewayRouting.private.certificateProfile must be empty or ecdsa-p384-sha384-v1" -}}{{- end -}}
{{- if and $certificateProfile (or (ne $tlsMode "cert-manager") (not $routing.enabled) (not $routing.private.issuerRef.name) (not $routing.private.caSecretName) (not $routing.private.caSecretKey)) -}}{{- fail "gatewayRouting.private.certificateProfile requires cert-manager TLS mode, enabled private routing, an explicit issuerRef.name and an explicit public CA bundle" -}}{{- end -}}
{{- if and (hasKey $public "domains") (not (kindIs "slice" $public.domains)) -}}{{- fail "gatewayRouting.public.domains must be a list" -}}{{- end -}}
{{- if and $public.domains (not $routing.enabled) -}}{{- fail "gatewayRouting.public.domains requires gatewayRouting.enabled" -}}{{- end -}}
{{- if $routing.enabled -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.private.hostname" "value" $routing.private.hostname) -}}
{{- if $routing.private.hostname -}}
{{- include "openclaw.gatewayRouting.dns" (dict "name" "gatewayRouting.private.hostname" "value" $routing.private.hostname) -}}
{{- else if .Values.executionCluster.enabled -}}
{{- fail "gatewayRouting.private.hostname is required for an execution cluster" -}}
{{- end -}}
{{- if not $routing.gatewayClassName -}}{{- fail "gatewayRouting.gatewayClassName must reference an operator-created GatewayClass" -}}{{- end -}}
{{- include "openclaw.validateResourceName" (dict "label" "gatewayRouting.gatewayClassName" "value" $routing.gatewayClassName) -}}
{{- /* The EnvoyProxy envoyService.type enum. The API server refuses any other value at apply, after the pre-install hooks have run. */ -}}
{{- if not (has $routing.serviceType (list "ClusterIP" "LoadBalancer" "NodePort")) -}}{{- fail "gatewayRouting.serviceType must be ClusterIP, LoadBalancer or NodePort" -}}{{- end -}}
{{- /* Envoy copies the Gateway name into the owning-gateway-name label. */ -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.gatewayName" "value" $routing.gatewayName) -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.private.tlsSecretName" "value" $routing.private.tlsSecretName) -}}
{{- $gatewayName := include "openclaw.gatewayRouting.gatewayName" . -}}
{{- if or (gt (len $gatewayName) 63) (not (regexMatch "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$" $gatewayName)) -}}
{{- fail "gatewayRouting.gatewayName must be a DNS-safe Kubernetes resource name" -}}
{{- end -}}
{{- if not $routing.envoyNamespace -}}{{- fail "gatewayRouting.envoyNamespace must identify the existing Envoy Gateway controller namespace" -}}{{- end -}}
{{- include "openclaw.requireString" (dict "label" "gatewayRouting.envoyNamespace" "value" $routing.envoyNamespace) -}}
{{- if or (gt (len (toString $routing.envoyNamespace)) 63) (not (regexMatch "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$" (toString $routing.envoyNamespace))) -}}
{{- fail "gatewayRouting.envoyNamespace must be a Kubernetes namespace name (a DNS label of at most 63 characters)" -}}
{{- end -}}
{{- if not (kindIs "map" $routing.private.issuerRef) -}}{{- fail "gatewayRouting.private.issuerRef must be configured" -}}{{- end -}}
{{- range $key, $value := $routing.private.issuerRef -}}
{{- if not (has $key (list "name" "kind" "group")) -}}{{- fail (printf "unknown gatewayRouting.private.issuerRef.%s" $key) -}}{{- end -}}
{{- include "openclaw.requireString" (dict "label" (printf "gatewayRouting.private.issuerRef.%s" $key) "value" $value) -}}
{{- end -}}
{{- range $key := list "caSecretName" "caSecretKey" -}}
{{- include "openclaw.requireString" (dict "label" (printf "gatewayRouting.private.%s" $key) "value" (index $routing.private $key)) -}}
{{- end -}}
{{- if eq $tlsMode "existingSecret" -}}
{{- if not $routing.private.tlsSecretName -}}{{- fail "gatewayRouting.private.tlsSecretName is required when gatewayRouting.private.tlsMode is existingSecret" -}}{{- end -}}
{{- if $routing.private.issuerRef.name -}}{{- fail "gatewayRouting.private.issuerRef.name must be empty when gatewayRouting.private.tlsMode is existingSecret" -}}{{- end -}}
{{- else if $routing.private.issuerRef.name -}}
{{- include "openclaw.validateResourceName" (dict "label" "gatewayRouting.private.issuerRef.name" "value" $routing.private.issuerRef.name) -}}
{{- if or (not $routing.private.issuerRef.kind) (not $routing.private.issuerRef.group) -}}{{- fail "gatewayRouting.private.issuerRef kind and group must be set with an external issuer" -}}{{- end -}}
{{- else -}}
{{- if or $routing.private.caSecretName $routing.private.caSecretKey -}}{{- fail "gatewayRouting.private.caSecretName and gatewayRouting.private.caSecretKey require an external issuerRef.name" -}}{{- end -}}
{{- end -}}
{{- if not $routing.private.apiKeySecretName -}}{{- fail "gatewayRouting.private.apiKeySecretName must reference an operator-created Opaque Secret with key 'occ'" -}}{{- end -}}
{{- if and (or $routing.private.caSecretName $routing.private.caSecretKey) (or (not $routing.private.caSecretName) (not $routing.private.caSecretKey)) -}}{{- fail "gatewayRouting.private.caSecretName and gatewayRouting.private.caSecretKey must be set together" -}}{{- end -}}
{{- if $routing.private.caSecretKey -}}{{- include "openclaw.validateSecretKey" (dict "label" "gatewayRouting.private.caSecretKey" "value" $routing.private.caSecretKey) -}}{{- end -}}
{{- $ports := dict "tenantGatewayPort" $routing.tenantGatewayPort "private.listenerPort" $routing.private.listenerPort -}}
{{- if hasKey $routing.private "endpointPort" -}}{{- $_ := set $ports "private.endpointPort" $routing.private.endpointPort -}}{{- end -}}
{{- if hasKey $public "externalPort" -}}{{- $_ := set $ports "public.externalPort" $public.externalPort -}}{{- end -}}
{{- if or $public.domains (hasKey $public "listenerPort") -}}{{- $_ := set $ports "public.listenerPort" $public.listenerPort -}}{{- end -}}
{{- range $name, $port := $ports -}}
{{- if or (not (regexMatch "^[1-9][0-9]*$" (toString $port))) (lt (int $port) 1) (gt (int $port) 65535) -}}
{{- fail (printf "gatewayRouting.%s must be an integer TCP port from 1 to 65535" $name) -}}
{{- end -}}
{{- /* NetworkPolicy must never grant listener peers access to the proxy's
     admin, metrics, shutdown manager or readiness endpoints. */ -}}
{{- if and (has $name (list "private.listenerPort" "public.listenerPort")) (ge (int $port) 19000) (le (int $port) 19003) -}}
{{- fail (printf "gatewayRouting.%s conflicts with Envoy management ports 19000 through 19003" $name) -}}
{{- end -}}
{{- end -}}
{{- /* Compute's PLUGIN_RUNTIME_STATUS_PORT is private on every Gateway Pod. */ -}}
{{- $runtimeStatusPort := 18791 -}}
{{- if eq (int $routing.tenantGatewayPort) $runtimeStatusPort -}}{{- fail (printf "gatewayRouting.tenantGatewayPort cannot use the reserved runtime status port %d" $runtimeStatusPort) -}}{{- end -}}
{{- if not $routing.envoyGatewayPodLabels -}}{{- fail "gatewayRouting.envoyGatewayPodLabels must select the Envoy Gateway control-plane Pods for xDS egress" -}}{{- end -}}
{{- /* An omitted or null list grants no remote-node access. */ -}}
{{- if kindIs "slice" $routing.private.remoteNodeCidrs -}}
{{- range $cidr := $routing.private.remoteNodeCidrs -}}
{{- include "openclaw.gatewayRouting.restrictCidr" (dict "name" "gatewayRouting.private.remoteNodeCidrs" "value" $cidr) -}}
{{- end -}}
{{- else if not (kindIs "invalid" $routing.private.remoteNodeCidrs) -}}
{{- fail "gatewayRouting.private.remoteNodeCidrs must be a list of IPv4 or IPv6 CIDR strings" -}}
{{- end -}}
{{- if $public.domains -}}{{- include "openclaw.gatewayRouting.validatePublic" . -}}{{- end -}}
{{- end -}}
{{- end -}}
