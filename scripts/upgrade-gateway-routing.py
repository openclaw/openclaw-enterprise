"""Project equivalent settings for the production upgrade comparisons."""

from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re
import subprocess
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
    require(isinstance(value, dict), "expected upgrade settings to be mappings")
    return value


def equal(left, right):
    # A boolean does not authorize the corresponding integer, including in peer rules.
    return json.dumps(left, sort_keys=True, allow_nan=False) == json.dumps(right, sort_keys=True, allow_nan=False)


def helm_port(value, name):
    # Both charts accept --set-string for these ports. Keep Compute strictly typed.
    require(re.fullmatch(r"[1-9][0-9]{0,4}", str(value)) and int(value) <= 65535,
            f"gatewayRouting.{name} must be a decimal TCP port")
    return int(value)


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
    # The old private listener was fixed at 443. Envoy maps it to 10443.
    # The new chart derives this port, so it cannot retain a different override.
    require(helm_port(chart.pop("envoyHttpsTargetPort", 10443), "envoyHttpsTargetPort") == 10443,
            "cannot convert gatewayRouting.envoyHttpsTargetPort other than 10443")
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
    require(equal(routing.get("envoyHttpsTargetPort", 10443), 10443),
            "cannot convert Compute envoyHttpsTargetPort other than 10443")
    name = chart.get("gatewayName") or f"{release}-agent-gateways"[:63].removesuffix("-")
    envoy = chart.get("envoyNamespace", "envoy-gateway-system")
    tenant_port = helm_port(chart.get("tenantGatewayPort", 8080), "tenantGatewayPort")
    suffix = hashlib.sha256(f"{namespace}/{name}".encode()).hexdigest()[:12]
    automatic = f"occ-gateway-{suffix}.{envoy}.svc"
    require(private.get("apiKeySecretName") and chart.get("gatewayClassName")
            and routing.get("gatewayName") == name and routing.get("gatewayNamespace") == namespace
            and routing.get("envoyNamespace") == envoy
            and (routing.get("hostname") or automatic) == (private.get("hostname") or automatic)
            and equal(mapping(configuration.get("network")).get("gatewayPort"), tenant_port),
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
    if "tenantGatewayPort" in chart:
        chart["tenantGatewayPort"] = helm_port(chart["tenantGatewayPort"], "tenantGatewayPort")
    private = mapping(chart.get("private", {}))
    chart["private"] = {
        "hostname": "", "apiKeySecretName": "", "tlsSecretName": "", "remoteNodeCidrs": [],
        "caSecretName": "", "caSecretKey": "", "listenerPort": 443, "endpointPort": 443,
        **private,
        "issuerRef": {"name": "", "kind": "ClusterIssuer", "group": "cert-manager.io",
                      **mapping(private.get("issuerRef", {}))},
    }
    chart["public"] = {
        "domains": [], "externalPort": 443, "listenerPort": 8443, "tlsSecretName": "",
        "ingressPeers": [], **mapping(chart.get("public", {})),
    }
    public = chart["public"]
    if isinstance(public["listenerPort"], str):
        public["listenerPort"] = helm_port(public["listenerPort"], "public.listenerPort")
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
                "gatewayRouting.private, omit envoyHttpsTargetPort and move enabled sandbox "
                "to public.domains. Preserve peers, TLS and advertised ports")
        converted["gatewayRouting"] = candidate
    return converted, stripped


def names_existing_box_proxy(before, candidate):
    # Only the bundled staged launcher already selected this shared registration.
    # Candidate startup validates the full Driver configuration and retained owner.
    proxy = {"id": "strands-box-sandbox", "implementation": "strands-box"}
    drivers = mapping(before.get("drivers", {}))
    if "credential_proxy" in drivers or "credential_proxy" not in mapping(candidate.get("drivers", {})):
        return False
    if not equal({**before, "drivers": {**drivers, "credential_proxy": proxy}}, candidate):
        return False
    if drivers.get("token_service") != {"id": "occ", "configuration": {}}:
        return False
    compute = compute_driver(before)
    sandbox = mapping(drivers.get("sandbox", {}))
    if (not isinstance(compute.get("id"), str) or not compute["id"] or compute["id"] == "compute-ssh"
            or "package" in compute or sandbox.get("id") != proxy["id"] or "package" in sandbox):
        return False
    config = mapping(sandbox.get("configuration", {}))
    kubernetes = mapping(config.get("kubernetes", {}))
    launcher = mapping(kubernetes.get("stockLauncher", {}))
    grants = launcher.get("agentGrants")
    if (not isinstance(launcher.get("namespace"), str) or not launcher["namespace"]
            or not isinstance(grants, list) or len(grants) != 1):
        return False
    grant = mapping(grants[0])
    return (grant.get("profile") == "openai-responses"
            and all(isinstance(grant.get(k), str) and grant[k] for k in ("agentId", "sourceId"))
            and isinstance(grant.get("allowRepositoryAccess", False), bool))


def upgrade_baseline(before_values, before_installation, values, installation, namespace, release):
    # The separate channel transition permits Gateway conversion only.
    chart, original = validated_baseline(
        before_values, before_installation, values, installation, namespace, release
    )
    converting_box = names_existing_box_proxy(original, installation)
    return chart, installation if converting_box else original, converting_box


def require_box_projection(contents):
    # yq can collapse distinct Kubernetes labels, including values as well as
    # keys. Compare every original document with what the controller will load.
    check = """
        import { readFileSync } from 'node:fs';
        import { isDeepStrictEqual } from 'node:util';
        import { loadYaml } from '@kubernetes/client-node';
        for (const [source, projection] of JSON.parse(readFileSync(0, 'utf8'))) {
            if (!isDeepStrictEqual(loadYaml(source), JSON.parse(projection))) process.exit(1);
        }
    """
    try:
        inputs = []
        for content in contents:
            projected = subprocess.check_output(["yq", "-p=yaml", "-o=json", ".", "-"],
                                                input=content, stderr=subprocess.DEVNULL)
            inputs.append((content.decode(), projected.decode()))
        subprocess.run(["node", "--input-type=module", "-e", check], check=True,
                       cwd=Path(__file__).resolve().parents[1] / "apps/controller",
                       input=json.dumps(inputs).encode(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, UnicodeError, subprocess.CalledProcessError):
        raise ValueError("Cannot match the controller startup YAML to the upgrade comparison. "
                         "Run pnpm install --frozen-lockfile in the candidate checkout and quote "
                         "ambiguous keys and values in the Installation inputs.") from None


def canonical(document):
    encoded = json.dumps(document, allow_nan=False).encode()
    return subprocess.check_output(["jq", "-S", "."], input=encoded)


def update_guards(directory, namespace, release):
    # Read only the projected comparison files. Keep live inputs and recovery
    # evidence intact. jq reads all documents in order, just as the guards do.
    names = ("values", "installation", "candidate-values", "candidate-installation")
    paths = [directory / f"{name}-guard.json" for name in names]
    documents = [json.loads(subprocess.check_output(["jq", "-s", ".", path])) for path in paths]
    if any(len(stream) != 1 for stream in documents):
        values, installation, candidate_values, candidate_installation = documents
        # A stream must never introduce a selector through the later plugin comparison.
        def selectors(stream):
            drivers = (mapping(doc.get("drivers", {})) for doc in stream)
            return [{"credential_proxy": d["credential_proxy"]} if "credential_proxy" in d else {}
                    for d in drivers]

        before, after = selectors(installation), selectors(candidate_installation)
        if any(before) or any(after):
            require(equal(before, after),
                    "Credential Proxy conversion requires one mapping in each upgrade input")
        require(all(documents)
                and not any(FLAT_FIELDS.intersection(mapping(doc.get("gatewayRouting", {})))
                            for doc in values + candidate_values)
                and not any("gatewayRouting" in mapping(compute_driver(doc).get("configuration", {}))
                            for doc in installation + candidate_installation),
                "Gateway conversion requires one mapping in each values and Installation file")
        return

    inputs = [stream[0] for stream in documents]
    *baselines, converting_box = upgrade_baseline(*inputs, namespace, release)
    for path, original, converted in zip(paths[:2], inputs[:2], baselines):
        if not equal(original, converted):
            # jq can preserve decimals more precisely than Python. Never let a
            # lossy round trip hide an unrelated edit in a protected setting.
            require(canonical(original) == path.read_bytes(), "cannot safely convert protected settings")
            path.write_bytes(canonical(converted))
    if converting_box:
        (directory / "box-proxy-conversion").touch(exist_ok=False)


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["--box-projection"]:
            require_box_projection(Path(path).read_bytes() for path in sys.argv[2:])
        else:
            directory, namespace, release = sys.argv[1:]
            update_guards(Path(directory), namespace, release)
    except (OSError, TypeError, json.JSONDecodeError, RecursionError, subprocess.CalledProcessError):
        sys.exit("Cannot compare settings in the protected upgrade inputs.")
    except ValueError as error:
        sys.exit(str(error))
