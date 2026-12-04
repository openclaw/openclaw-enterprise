"""Compare the two files of a Gateway migration before the ordinary upgrade guards."""

from copy import deepcopy
import hashlib
import json
import sys


# TODO RFC-20261203-gateway-routing-domains. Remove this conversion and its callers
# when no supported upgrade or recovery starts from flat Gateway settings.
PRIVATE_FIELDS = {
    "hostname", "apiKeySecretName", "tlsSecretName", "remoteNodeCidrs",
    "issuerRef", "caSecretName", "caSecretKey",
}
FLAT_FIELDS = PRIVATE_FIELDS | {"envoyHttpsTargetPort", "sandbox"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def mapping(value):
    require(isinstance(value, dict), "expected Gateway routing settings to be mappings")
    return value


def equal(left, right):
    # A boolean does not authorize the corresponding integer, including in peer rules.
    return json.dumps(left, sort_keys=True, allow_nan=False) == json.dumps(right, sort_keys=True, allow_nan=False)


def compute_driver(installation):
    return mapping(mapping(installation.get("drivers", {})).get("compute", {}))


def convert(values, installation, namespace, release):
    """Return independent comparison copies. Never rewrite the live baselines."""
    values, installation = deepcopy(values), deepcopy(installation)
    chart = mapping(values.get("gatewayRouting", {}))
    driver = compute_driver(installation)
    configuration = mapping(driver.get("configuration", {}))
    has_routing = "gatewayRouting" in configuration
    if not FLAT_FIELDS.intersection(chart) and not has_routing:
        return values, installation

    enabled = chart.get("enabled", True)
    # Composition treats a package-free selection other than compute-ssh as
    # bundled Kubernetes, even if the operator chose a different Driver ID.
    kubernetes = "package" not in driver and driver.get("id") != "compute-ssh"
    require(type(enabled) is bool and (enabled and kubernetes) == has_routing,
            "old chart and Installation disagree on Gateway ownership. Choose direct access, "
            "Helm routing or external management outside Helm before upgrading")
    require("private" not in chart and "public" not in chart,
            "cannot convert mixed flat and nested Gateway settings")
    sandbox = mapping(chart.pop("sandbox", {}))
    require(set(sandbox) <= {"enabled", "domain", "listenerPort", "tlsSecretName", "ingressPeers"}
            and type(sandbox.get("enabled", False)) is bool,
            "unsupported old gatewayRouting.sandbox settings")
    private = {name: chart.pop(name) for name in PRIVATE_FIELDS.intersection(chart)}
    if "envoyHttpsTargetPort" in chart:
        private["targetPort"] = chart.pop("envoyHttpsTargetPort")
    if private:
        chart["private"] = private
    if not enabled:
        require(not sandbox.get("enabled"), "disabled Gateway cannot have enabled previews")
        return values, installation

    if not kubernetes:
        # Other Drivers can coexist with a private chart Gateway. They have no
        # Compute routing to migrate and cannot enable public domains.
        require(not sandbox.get("enabled"), "preview conversion requires bundled Kubernetes Compute")
        return values, installation

    routing = mapping(configuration.pop("gatewayRouting"))
    require(set(routing) <= {"gatewayName", "gatewayNamespace", "envoyNamespace", "hostname",
                             "endpointPort", "envoyHttpsTargetPort", "sandbox"},
            "unsupported old Compute gatewayRouting settings")
    name = chart.get("gatewayName") or f"{release}-agent-gateways"[:63].removesuffix("-")
    envoy = chart.get("envoyNamespace", "envoy-gateway-system")
    suffix = hashlib.sha256(f"{namespace}/{name}".encode()).hexdigest()[:12]
    automatic = f"occ-gateway-{suffix}.{envoy}.svc"
    require(private.get("apiKeySecretName") and chart.get("gatewayClassName")
            and routing.get("gatewayName") == name and routing.get("gatewayNamespace") == namespace
            and routing.get("envoyNamespace") == envoy
            and (routing.get("hostname") or automatic) == (private.get("hostname") or automatic)
            and equal(routing.get("envoyHttpsTargetPort", 10443), private.get("targetPort", 10443))
            and equal(mapping(configuration.get("network")).get("gatewayPort"), chart.get("tenantGatewayPort", 8080)),
            "old Gateway identity, private settings or tenant port disagree")
    if "endpointPort" in routing:
        private["endpointPort"] = routing["endpointPort"]

    require(sandbox.get("enabled", False) == ("sandbox" in routing),
            "old chart and Compute disagree on whether previews are enabled")
    if "sandbox" in routing:
        preview = mapping(routing["sandbox"])
        domain = sandbox.get("domain")
        require(set(preview) <= {"domain", "publicPort"} and isinstance(domain, str) and domain
                and domain == preview.get("domain"), "old preview settings disagree")
        chart["public"] = {
            **{k: sandbox[k] for k in ("listenerPort", "tlsSecretName", "ingressPeers") if k in sandbox},
            "domains": [{"purpose": "sandbox", "hostname": f"*.{domain}"}],
            "externalPort": preview.get("publicPort", 443),
        }
    return values, installation


def comparable(chart):
    # Permit spelling out unchanged defaults in either new section. Preserve
    # all other keys, including unknown keys, in the protected comparison.
    chart = deepcopy(mapping(chart))
    private = mapping(chart.get("private", {}))
    chart["private"] = {
        "hostname": "", "apiKeySecretName": "", "tlsSecretName": "", "remoteNodeCidrs": [],
        "caSecretName": "", "caSecretKey": "", "listenerPort": 443, "endpointPort": 443,
        "targetPort": 10443, **private,
        "issuerRef": {"name": "", "kind": "ClusterIssuer", "group": "cert-manager.io",
                      **mapping(private.get("issuerRef", {}))},
    }
    chart["public"] = {
        "domains": [], "externalPort": 443, "listenerPort": 8443, "tlsSecretName": "",
        "ingressPeers": [], **mapping(chart.get("public", {})),
    }
    return chart


# TODO RFC-20261203-gateway-routing-domains. Remove this validator and its callers
# when no supported upgrade or recovery starts from flat Gateway settings.
def validated_baseline(before_values, before_installation, values, installation, namespace, release):
    converted, stripped = convert(before_values, before_installation, namespace, release)
    if not equal(converted, before_values) or not equal(stripped, before_installation):
        require("gatewayRouting" not in mapping(compute_driver(installation).get("configuration", {})),
                "delete the entire drivers.compute.configuration.gatewayRouting block from "
                "--candidate-installation and move routing to Helm --candidate-values")
        candidate = mapping(values.get("gatewayRouting"))
        require(equal(comparable(converted["gatewayRouting"]), comparable(candidate)),
                "candidate values change a protected setting. Move flat Gateway fields to "
                "gatewayRouting.private, envoyHttpsTargetPort to private.targetPort and enabled "
                "sandbox to public.domains. Preserve peers, TLS and advertised ports")
        converted["gatewayRouting"] = candidate
    return converted, stripped


if __name__ == "__main__":
    try:
        namespace, release = sys.argv[1:]
        documents = json.load(sys.stdin)
        # Ordinary upgrades compare ordered mapping streams. Never pair unrelated
        # documents or discard a later mapping to grant the conversion exception.
        if any(len(stream) != 1 for stream in documents):
            values, installation, candidate_values, candidate_installation = documents
            require(all(documents)
                    and not any(FLAT_FIELDS.intersection(mapping(doc.get("gatewayRouting", {})))
                                for doc in values + candidate_values)
                    and not any("gatewayRouting" in mapping(compute_driver(doc).get("configuration", {}))
                                for doc in installation + candidate_installation),
                    "Gateway conversion requires one mapping in each values and Installation file")
            print("unchanged")
            sys.exit(0)
        inputs = [stream[0] for stream in documents]
        # TODO RFC-20261203-gateway-routing-domains. Remove when no supported
        # upgrade or recovery starts from flat Gateway settings.
        baselines = validated_baseline(*inputs, namespace, release)
        print("converted" if not equal(baselines, inputs[:2]) else "unchanged")
    except (OSError, TypeError, json.JSONDecodeError, RecursionError):
        sys.exit("Cannot compare Gateway settings in the protected upgrade inputs.")
    except ValueError as error:
        sys.exit(str(error))
