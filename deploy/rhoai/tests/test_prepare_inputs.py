"""Offline proof of the merged Installation shape; no cluster or registry access."""

import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

RHOAI = Path(__file__).resolve().parents[1]
REPOSITORY = RHOAI.parents[1]
CONTROLLER_IMAGE = "registry.example.test/oce/controller@sha256:" + "a" * 64
RUNTIME_IMAGE = "registry.example.test/oce/runtime@sha256:" + "b" * 64
OPENSHELL_SERVICE_IP = "10.128.0.10"

# Dispatches prepare-inputs' six discovery calls; anything else fails loudly.
OC_STUB = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["OC_TEST_LOG"], "a") as log:
    log.write(json.dumps(sys.argv[1:]) + "\\n")
arguments = sys.argv[1:]
if "infrastructure.config.openshift.io" in arguments:
    print("cluster-test")
elif "openclaw-postgres" in arguments:
    print(json.dumps({"items": [{"status": {"podIP": "10.128.0.5"}}]}))
elif "service" in arguments and "kubernetes" in arguments:
    print(json.dumps({"spec": {"clusterIP": "172.30.0.1"}}))
elif "endpointslices" in arguments:
    print(json.dumps({"items": [{
        "endpoints": [{"addresses": ["10.0.0.1", "10.0.0.2"]}],
        "ports": [{"protocol": "TCP", "port": 6443}],
    }]}))
elif "openshift-ingress" in arguments:
    print(json.dumps({"items": [{"status": {"podIP": "10.128.0.9"}}]}))
else:
    sys.exit("unexpected oc call: " + " ".join(arguments))
"""

# Dispatches grant-tenant-access' tenant discovery and RoleBinding calls. The
# apply stub drains the piped manifest so the script's create|apply chain runs.
GRANT_OC_STUB = """#!/usr/bin/env python3
import json, os, sys
arguments = sys.argv[1:]
with open(os.environ["OC_TEST_LOG"], "a") as log:
    log.write(json.dumps(arguments) + "\\n")
namespace = os.environ["OCC_NAMESPACE"]
if arguments[:2] == ["get", "namespaces"]:
    print(json.dumps({"items": [{"metadata": {"name": "tenant-test"}}]}))
elif arguments[:2] == ["get", "namespace"]:
    print(json.dumps({"metadata": {
        "labels": {"openclaw.dev/namespace": namespace},
        "annotations": {"openclaw.dev/namespace-id": namespace},
    }}))
elif "create" in arguments:
    print("apiVersion: rbac.authorization.k8s.io/v1")
    print("kind: RoleBinding")
elif "apply" in arguments:
    sys.stdin.read()
    print("rolebinding.rbac.authorization.k8s.io applied")
else:
    sys.exit("unexpected oc call: " + " ".join(arguments))
"""


class PrepareInputsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.inputs = self.directory / "inputs"
        self.inputs.mkdir()
        commands = self.directory / "commands"
        commands.mkdir()
        self.log = self.directory / "oc.jsonl"
        oc = commands / "oc"
        oc.write_text(OC_STUB)
        oc.chmod(0o700)
        self.env = dict(
            os.environ,
            PATH=str(commands) + os.pathsep + os.environ["PATH"],
            OCE_CHECKOUT=str(REPOSITORY),
            OCC_INPUT_DIRECTORY=str(self.inputs),
            OC_TEST_LOG=str(self.log),
            OCC_CONSOLE_HOST="console.apps.example.test",
            OCC_ADMIN_EMAIL="admin@example.test",
            CONTROLLER_IMAGE=CONTROLLER_IMAGE,
            RUNTIME_IMAGE=RUNTIME_IMAGE,
        )

    def run_command(self, *arguments, environment=None):
        return subprocess.run(
            arguments,
            env=environment or self.env,
            text=True,
            capture_output=True,
        )

    def prepare(self):
        result = self.run_command(str(RHOAI / "scripts/prepare-inputs"), "bootstrap")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_tag_only_image_refuses_before_discovery(self):
        # A mutable tag must never reach the Helm values or the Installation:
        # the refusal has to fire before any oc discovery runs, so the stub's
        # call log stays empty.
        mutable = "registry.example.test/oce/controller:latest"
        result = self.run_command(
            str(RHOAI / "scripts/prepare-inputs"),
            "bootstrap",
            environment=dict(self.env, CONTROLLER_IMAGE=mutable),
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("CONTROLLER_IMAGE", result.stderr)
        self.assertFalse(
            self.log.exists() and self.log.read_text(),
            "oc discovery ran before the image refusal",
        )

    def test_grant_tenant_access_omits_removed_workspace_writer_grant(self):
        # Operator mode granted the oce-openshell-workspace-writer ClusterRole,
        # which service mode removed. Kubernetes accepts a RoleBinding whose
        # roleRef resolves to nothing, so a leftover grant would create a dead
        # binding silently. Run the script against a stub oc and assert the
        # exact ClusterRole set it grants.
        (self.directory / "commands/oc").write_text(GRANT_OC_STUB)
        environment = dict(self.env, OCC_NAMESPACE="ns_0123456789abcdef")
        result = self.run_command(
            str(RHOAI / "scripts/grant-tenant-access"), environment=environment
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = [
            json.loads(line) for line in self.log.read_text().splitlines()
        ]
        creates = [
            call for call in calls
            if "create" in call and "rolebinding" in call
        ]
        grants = {
            call[call.index("rolebinding") + 1]: next(
                argument.split("=", 1)[1] for argument in call
                if argument.startswith("--clusterrole=")
            )
            for call in creates
        }
        self.assertEqual(
            grants,
            {
                "openclaw-enterprise-worker": "oce-openclaw-tenant-worker",
                "openclaw-enterprise-api-observer":
                    "oce-openclaw-gateway-observer",
                "openclaw-enterprise-api-secrets":
                    "oce-openclaw-tenant-api",
                "openclaw-enterprise-api-configuration":
                    "oce-openclaw-tenant-configuration",
            },
        )

    def merge_fragment(self):
        """Apply the README section 4 merge steps to the bootstrap Installation."""
        environment = dict(
            self.env,
            OPEN_SHELL_FRAGMENT=str(
                RHOAI / "manifests/openshift/openshell-installation-fragment.yaml"
            ),
            OPENSHELL_SERVICE_IP=OPENSHELL_SERVICE_IP,
        )
        for expression in [
            ". *= load(strenv(OPEN_SHELL_FRAGMENT))",
            ".drivers.compute.configuration.network.providerHarness.address = "
            "strenv(OPENSHELL_SERVICE_IP)",
        ]:
            result = self.run_command(
                "yq", "-i", expression, str(self.inputs / "installation.yaml"),
                environment=environment,
            )
            self.assertEqual(result.returncode, 0, result.stderr)

    def installation(self):
        result = self.run_command(
            "yq", "-o=json", str(self.inputs / "installation.yaml")
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def yaml_document(self, path):
        result = self.run_command("yq", "-o=json", ".", str(path))
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_merged_installation_selects_default_gateway_profile(self):
        self.prepare()
        self.merge_fragment()
        installation = self.installation()
        self.assertEqual(
            installation["backend"][0]["drivers"], {"sandbox": "openshell-sandbox"}
        )
        # The retired credential-gateway driver must not return. The backend
        # admits only the sandbox driver above, and the merged Installation
        # defines no driver block beyond the production set; the release
        # loader refuses a reintroduced selection, so drift also fails at
        # load time. Assert the exact key set instead of naming the retired
        # term, which must stay out of deploy/rhoai entirely.
        self.assertEqual(
            set(installation["drivers"]),
            {
                "plugin",
                "configuration",
                "iam",
                "compute",
                "secret",
                "sandbox",
                "token_service",
            },
        )
        token_service = installation["drivers"]["token_service"]
        self.assertEqual(token_service["id"], "occ")
        self.assertEqual(token_service["configuration"], {})
        self.assertEqual(
            installation["drivers"]["compute"]["configuration"]["network"]
            ["providerHarness"]["address"],
            OPENSHELL_SERVICE_IP,
        )
        self.assertEqual(
            installation["sandboxNetworkPolicyCeiling"][0]["id"],
            "codex-model-egress",
        )

    def test_merged_installation_admits_source_control_egress_binaries(self):
        self.prepare()
        self.merge_fragment()
        policies = self.installation()["drivers"]["sandbox"]["configuration"][
            "policy"
        ]["networkPolicies"]
        source_control = [
            policy for policy in policies if policy["name"] == "source-control"
        ]
        self.assertEqual(len(source_control), 1)
        # gh and the git HTTP helpers carry the HTTPS Git and GitHub traffic
        # the sandbox admits; gh also resolves API operations against
        # api.github.com. The helpers live under /usr/lib/git-core on
        # Debian-based images and /usr/libexec/git-core on RPM-based runtimes,
        # and both locations are admitted, as the controller's own policy does.
        # Dropping any entry here silently removes egress for Agents.
        self.assertEqual(
            source_control[0]["binaries"],
            [
                {"path": "/usr/bin/git"},
                {"path": "/usr/local/bin/gh"},
                {"path": "/usr/lib/git-core/git-remote-http"},
                {"path": "/usr/lib/git-core/git-remote-https"},
                {"path": "/usr/libexec/git-core/git-remote-http"},
                {"path": "/usr/libexec/git-core/git-remote-https"},
            ],
        )
        self.assertEqual(
            [endpoint["host"] for endpoint in source_control[0]["endpoints"]],
            ["github.com", "api.github.com"],
        )

    def test_merged_installation_delegates_codex_model_egress(self):
        self.prepare()
        self.merge_fragment()
        ceiling = [
            entry for entry in self.installation()["sandboxNetworkPolicyCeiling"]
            if entry["id"] == "codex-model-egress"
        ]
        self.assertEqual(len(ceiling), 1)
        # The delegated ceiling must name the Codex binary the runtime image
        # ships. A version bump that skips this path leaves the per-Agent
        # model-egress addition unmatched and api.openai.com unreachable.
        dockerfile = (REPOSITORY / "deploy/runtime/Dockerfile").read_text()
        version = re.search(
            r"^ENV OPENAI_CODEX_VERSION=(\S+)$", dockerfile, re.MULTILINE
        )
        self.assertIsNotNone(
            version, "deploy/runtime/Dockerfile pins no OPENAI_CODEX_VERSION"
        )
        binary = (
            "/app/node_modules/openclaw/node_modules/.pnpm/"
            f"@openai+codex@{version.group(1)}-linux-x64/node_modules/@openai/codex/"
            "vendor/x86_64-unknown-linux-musl/bin/codex"
        )
        self.assertEqual(
            ceiling[0],
            {
                "id": "codex-model-egress",
                "binary": binary,
                "host": "api.openai.com",
                "ports": [{"from": 443, "to": 443}],
            },
        )
        # The agents guide tells operators to save this exact binary on the Agent.
        guide = (RHOAI / "manifests/agents/README.md").read_text()
        exported = re.search(
            r"^export CODEX_BINARY='([^']+)'$", guide, re.MULTILINE
        )
        self.assertIsNotNone(exported, "agents guide exports no CODEX_BINARY")
        self.assertEqual(exported.group(1), binary)
        # The controller's approved Codex binaries are a separate pin: deployment
        # admission intersects them with the ceiling and refuses anything else,
        # so the ceiling path must be an exact array member, not a substring.
        artifacts = (
            REPOSITORY
            / "apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts"
        ).read_text()
        block = re.search(
            r"OPEN_SHELL_CODEX_BINARIES = \[(.*?)\] as const", artifacts, re.DOTALL
        )
        self.assertIsNotNone(
            block, "controller pins no OPEN_SHELL_CODEX_BINARIES array"
        )
        approved = re.findall(r'"([^"]+)"', block.group(1))
        # A controller refactor that stops writing quoted paths inline (hoisted
        # constants, template literals) empties this extraction; fail with the
        # file to update rather than a bare membership error.
        self.assertTrue(
            approved,
            "extract no paths from OPEN_SHELL_CODEX_BINARIES; update this "
            "extraction for the current openshell/codex-artifacts.ts",
        )
        self.assertIn(binary, approved)

    def test_merged_installation_carries_no_credential_proxy(self):
        self.prepare()
        self.merge_fragment()
        # The plaintext HTTP token service replaces the credential proxy; a
        # reintroduced driver selection is refused by the release loader.
        for name in ["values", "installation"]:
            self.assertNotIn(
                "credential_proxy", (self.inputs / f"{name}.yaml").read_text()
            )

    def test_merged_installation_selects_service_mode(self):
        self.prepare()
        self.merge_fragment()
        configuration = self.installation()["drivers"]["sandbox"]["configuration"]
        # OpenShell owns the workspace in service mode. The schema requires the
        # gateway key, and the loader refuses any operator key beside it.
        self.assertEqual(configuration["integrationMode"], "service")
        self.assertEqual(configuration["gateway"], {})
        self.assertEqual(
            configuration["kubernetes"]["sandboxDataMount"],
            {
                "subPath": "workspace",
                "mountPath": "/sandbox/oce/workspace",
                "readOnly": False,
            },
        )
        self.assertNotIn("sandboxNamePrefix", configuration)
        self.assertEqual(
            configuration["kubernetes"]["serviceAccount"]["mode"],
            "gatewayConfigured",
        )
        source_control = [
            policy for policy in configuration["policy"]["networkPolicies"]
            if policy["name"] == "source-control"
        ]
        self.assertEqual(len(source_control), 1)
        for retired in (
            "operatorNamespaceLabels",
            "operatorWorkspaceResources",
            "networkPolicyResources",
        ):
            self.assertNotIn(retired, configuration["gateway"])

    def test_gateway_values_select_managed_workspace_mode(self):
        values = self.yaml_document(
            RHOAI / "manifests/openshift/openshell-gateway-values.yaml"
        )
        kubernetes = values["server"]["drivers"]["kubernetes"]
        self.assertEqual(kubernetes["workspaceMode"], "managed")
        # The gateway ignores operator-mode keys in managed mode; assert their
        # absence as profile hygiene so no stale selector survives a repin.
        self.assertNotIn("operatorNamespaceLabel", kubernetes)
        self.assertNotIn("allowDriverConfig", kubernetes)
        # Managed Sandbox templates send these labels; the gateway refuses
        # unlisted keys.
        self.assertIn(
            "openclaw.dev/*",
            values["gatewayConfig"]["openshell.drivers.kubernetes"]
            ["allowed_pod_labels"],
        )
        # An unset StorageClass silently takes the cluster default; the profile
        # assumes gp3-csi like its OCE gateway PVC.
        self.assertEqual(values["server"]["workspaceStorageClass"], "gp3-csi")
        self.assertFalse(
            (RHOAI / "manifests/openshift/openshell-workspace-values.yaml").exists()
        )

    def test_network_policies_admit_managed_supervisors(self):
        gateway = self.yaml_document(
            RHOAI / "manifests/openshift/base/openshell/"
            "openshell-gateway-network-policy.yaml"
        )
        routing = self.yaml_document(
            RHOAI / "manifests/openshift/base/routing/"
            "openshell-managed-supervisor-ingress.yaml"
        )
        supervisor_peer = {
            "namespaceSelector": {
                "matchLabels": {
                    "openshell.ai/managed-by": "openshell",
                    "openshell.ai/gateway-id": "openshell-gateway",
                }
            },
            "podSelector": {
                "matchLabels": {"openshell.ai/boundary-role": "supervisor"}
            },
        }
        # The gateway policy carries the supervisor peer on the API port.
        self.assertEqual(gateway["metadata"]["namespace"], "openshell-system")
        gateway_rules = [
            rule for rule in gateway["spec"]["ingress"]
            if supervisor_peer in rule["from"]
        ]
        self.assertEqual(len(gateway_rules), 1)
        self.assertIn(
            {"protocol": "TCP", "port": 8080}, gateway_rules[0]["ports"]
        )
        # The Envoy policy mirrors the chart-rendered data-plane selector and
        # admits the same peer on the HTTPS target port.
        self.assertEqual(routing["metadata"]["namespace"], "envoy-gateway-system")
        self.assertEqual(
            routing["spec"]["podSelector"]["matchLabels"],
            {
                "app.kubernetes.io/component": "proxy",
                "app.kubernetes.io/managed-by": "envoy-gateway",
                "app.kubernetes.io/name": "envoy",
                "gateway.envoyproxy.io/owning-gateway-namespace": "openclaw-system",
                "gateway.envoyproxy.io/owning-gateway-name": "oce-agent-gateways",
            },
        )
        self.assertEqual(
            routing["spec"]["ingress"],
            [{"from": [supervisor_peer],
              "ports": [{"protocol": "TCP", "port": 10443}]}],
        )
        # Service mode refuses operatorWorkspaceResources, so the worker never
        # writes the workspace roles named by this ClusterRole.
        self.assertFalse(
            (RHOAI / "manifests/openshift/base/openshell/"
             "openshell-workspace-writer-clusterrole.yaml").exists()
        )
        kustomization = self.yaml_document(
            RHOAI / "manifests/openshift/base/openshell/kustomization.yaml"
        )
        self.assertNotIn(
            "openshell-workspace-writer-clusterrole.yaml",
            kustomization["resources"],
        )

    def test_routing_kustomization_registers_managed_supervisor_ingress(self):
        kustomization = self.yaml_document(
            RHOAI / "manifests/openshift/base/routing/kustomization.yaml"
        )
        # overlays/test resolves routing only through this base, so a resource
        # missing from this list never reaches any kustomize apply: managed
        # supervisors cannot enroll through Envoy and provisioning hangs closed
        # while the direct-file policy checks and the render check stay green.
        self.assertIn(
            "openshell-managed-supervisor-ingress.yaml",
            kustomization["resources"],
        )
        overlay = self.yaml_document(
            RHOAI / "manifests/openshift/overlays/test/routing/kustomization.yaml"
        )
        self.assertIn("../../../base/routing", overlay["resources"])
        # Render the full example to prove inheritance carries the policy, not
        # only that the base's own build accepts the file.
        executable = shutil.which("kustomize", path=self.env["PATH"])
        command = [executable, "build"]
        if executable is None:
            kubectl = shutil.which("kubectl", path=self.env["PATH"])
            if kubectl is None:
                self.skipTest("Install kustomize or kubectl to render the overlay.")
            command = [kubectl, "kustomize"]
        command.append(str(RHOAI / "manifests/openshift/overlays/test"))
        result = self.run_command(*command)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(
            "name: openshell-managed-supervisor-ingress", result.stdout
        )

    def test_openshell_git_admits_managed_supervisors(self):
        fragment = self.yaml_document(
            RHOAI / "manifests/openshift/openshell-git/oce.fragment.yaml"
        )
        managed = [
            client for client in fragment["openshellGit"]["clients"]
            if (client.get("podSelector") or {}).get("matchLabels", {}).get(
                "openshell.ai/boundary-role"
            ) == "supervisor"
        ]
        self.assertEqual(len(managed), 1)
        # Managed supervisors live in OpenShell-created namespaces; the
        # operator-mode openshell.ai/openclaw-workspace label matches none of
        # them, so a reverted selector silently cuts off the prepared Git
        # service on 8445.
        self.assertEqual(
            managed[0]["namespaceSelector"],
            {"matchLabels": {
                "openshell.ai/managed-by": "openshell",
                "openshell.ai/gateway-id": "openshell-gateway",
            }},
        )
        self.assertEqual(
            managed[0]["podSelector"],
            {"matchLabels": {
                "openshell.ai/managed-by": "openshell",
                "openshell.ai/boundary-role": "supervisor",
                "openshell.ai/gateway-id": "openshell-gateway",
            }},
        )
        self.assertEqual(fragment["openshellGit"]["port"], 8445)
        self.assertNotIn(
            "openshell.ai/openclaw-workspace",
            json.dumps(fragment["openshellGit"]["clients"]),
        )
        # The operator-mode egress rule is gone. It was never registered in a
        # kustomization, so no render check catches its return.
        self.assertFalse(
            (RHOAI / "manifests/openshift/openshell-git/"
             "supervisor-egress.yaml").exists()
        )

    def test_chart_renders_openshift_dns_peer_selector(self):
        helm = shutil.which("helm")
        if helm is None:
            # A silent skip would drop the null k8s-app guard in CI, where
            # nothing re-checks it; fail there so the lane stays honest.
            if os.environ.get("CI"):
                self.fail("helm is not on PATH; the chart render guard cannot run")
            self.skipTest("Install helm on PATH to render the chart's DNS peers.")
        self.prepare()
        result = self.run_command(
            helm, "template", "oce",
            str(REPOSITORY / "deploy/helm/openclaw-enterprise"),
            "--namespace", "openclaw-system",
            "-f", str(self.inputs / "values.yaml"),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        rendered = self.directory / "rendered.yaml"
        rendered.write_text(result.stdout)
        result = self.run_command(
            "yq", "eval-all", "-o=json", "-I=0",
            '[select(.kind == "NetworkPolicy")]', str(rendered),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        selectors = [
            peer["podSelector"]["matchLabels"]
            for policy in json.loads(result.stdout)
            for rule in policy.get("spec", {}).get("egress") or []
            for peer in rule.get("to") or []
            if (peer.get("namespaceSelector") or {}).get("matchLabels", {}).get(
                "kubernetes.io/metadata.name"
            ) == "openshift-dns"
        ]
        self.assertTrue(selectors, "chart rendered no OpenShift DNS egress peers")
        # prepare-inputs deletes the chart's inherited k8s-app: kube-dns via the
        # null podLabels idiom; without it matchLabels ANDs in kube-dns and the
        # peers select no OpenShift DNS Pod.
        for selector in selectors:
            self.assertEqual(
                selector.get("dns.operator.openshift.io/daemonset-dns"), "default"
            )
            self.assertNotIn("k8s-app", selector)

    def test_envoy_supervisor_ingress_matches_chart_render(self):
        helm = shutil.which("helm")
        if helm is None:
            # A silent skip would hide a wrong hand-copied Envoy selector in CI,
            # where no cluster check catches it.
            if os.environ.get("CI"):
                self.fail("helm is not on PATH; the chart render guard cannot run")
            self.skipTest("Install helm on PATH to render the Envoy policy.")
        self.prepare()
        # Render as the README routing section enables private routing: the same
        # release name (oce) and namespace, plus the four gatewayRouting keys.
        routing_values = self.inputs / "routing-values.yaml"
        shutil.copyfile(self.inputs / "values.yaml", routing_values)
        result = self.run_command(
            "yq", "-i",
            '.gatewayRouting.enabled = true | '
            '.gatewayRouting.gatewayClassName = "eg" | '
            '.gatewayRouting.private.apiKeySecretName = "occ-private-gateway-key" | '
            '.gatewayRouting.private.hostname = '
            '"occ-gateway-000000000000.envoy-gateway-system.svc.cluster.local"',
            str(routing_values),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        result = self.run_command(
            helm, "template", "oce",
            str(REPOSITORY / "deploy/helm/openclaw-enterprise"),
            "--namespace", "openclaw-system",
            "-f", str(routing_values),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        rendered = self.directory / "routing-rendered.yaml"
        rendered.write_text(result.stdout)
        result = self.run_command(
            "yq", "eval-all", "-o=json", "-I=0",
            '[select(.kind == "NetworkPolicy" and '
            '.metadata.namespace == "envoy-gateway-system")]',
            str(rendered),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        policies = [
            policy for policy in json.loads(result.stdout)
            if policy["spec"]["podSelector"].get("matchLabels", {}).get(
                "app.kubernetes.io/component"
            ) == "proxy"
        ]
        self.assertEqual(len(policies), 1, "chart rendered no Envoy data-plane policy")
        chart = policies[0]
        static = self.yaml_document(
            RHOAI / "manifests/openshift/base/routing/"
            "openshell-managed-supervisor-ingress.yaml"
        )
        # One wrong hand-copied label selects no Pods, supervisors cannot enroll
        # through Envoy, and provisioning hangs fail-closed while every other
        # offline check still passes.
        chart_labels = chart["spec"]["podSelector"]["matchLabels"]
        static_labels = static["spec"]["podSelector"]["matchLabels"]
        self.assertEqual(static_labels, chart_labels)
        supervisor_rule = next(
            rule for rule in chart["spec"]["ingress"]
            if any(
                (peer.get("podSelector") or {}).get("matchLabels", {}).get(
                    "openshell.ai/boundary-role"
                ) == "supervisor"
                for peer in rule.get("from") or []
            )
        )
        chart_supervisor = next(
            peer for peer in supervisor_rule["from"]
            if (peer.get("podSelector") or {}).get("matchLabels", {}).get(
                "openshell.ai/boundary-role"
            ) == "supervisor"
        )
        # The chart's own supervisor peer selects only OCE tenant namespaces,
        # proving the additive managed-namespace policy is required.
        chart_namespaces = chart_supervisor["namespaceSelector"]["matchLabels"]
        self.assertEqual(set(chart_namespaces), {"openclaw-enterprise.io/gateway"})
        self.assertFalse(
            any(key.startswith("openshell.ai/") for key in chart_namespaces)
        )
        static_peer = {
            "namespaceSelector": {
                "matchLabels": {
                    "openshell.ai/managed-by": "openshell",
                    "openshell.ai/gateway-id": "openshell-gateway",
                }
            },
            "podSelector": {
                "matchLabels": {"openshell.ai/boundary-role": "supervisor"}
            },
        }
        self.assertEqual(
            static["spec"]["ingress"],
            [{"from": [static_peer],
              "ports": [{"protocol": "TCP", "port": 10443}]}],
        )
        # The static port tracks the chart's private Envoy HTTPS listener. The
        # prepared values do not override it, so the chart default applies, and
        # Envoy adds 10000 to listener ports below 1024.
        chart_defaults = self.yaml_document(
            REPOSITORY / "deploy/helm/openclaw-enterprise/values.yaml"
        )["gatewayRouting"]
        overrides = self.yaml_document(routing_values)["gatewayRouting"]
        listener_port = overrides.get("private", {}).get(
            "listenerPort", chart_defaults["private"]["listenerPort"]
        )
        target_port = listener_port + 10000 if listener_port < 1024 else listener_port
        self.assertEqual(target_port, 10443)
        self.assertEqual(
            supervisor_rule["ports"],
            [{"protocol": "TCP", "port": target_port}],
        )
        self.assertEqual(
            static["spec"]["ingress"][0]["ports"][0]["port"], target_port
        )
        # Selector halves that derive from names must match their sources:
        # gateway-id from fullnameOverride and owning-gateway-name from the
        # `oce` release name the README helm commands use.
        gateway_policy = self.yaml_document(
            RHOAI / "manifests/openshift/base/openshell/"
            "openshell-gateway-network-policy.yaml"
        )
        gateway_peer = next(
            peer for rule in gateway_policy["spec"]["ingress"]
            for peer in rule["from"]
            if (peer.get("podSelector") or {}).get("matchLabels", {}).get(
                "openshell.ai/boundary-role"
            ) == "supervisor"
        )
        fullname = self.yaml_document(
            RHOAI / "manifests/openshift/openshell-gateway-values.yaml"
        )["fullnameOverride"]
        for peer in (gateway_peer, static_peer):
            self.assertEqual(
                peer["namespaceSelector"]["matchLabels"][
                    "openshell.ai/gateway-id"
                ],
                fullname,
            )
        self.assertEqual(
            chart_labels["gateway.envoyproxy.io/owning-gateway-name"],
            "oce-agent-gateways",
        )
        self.assertEqual(
            static_labels["gateway.envoyproxy.io/owning-gateway-name"],
            chart_labels["gateway.envoyproxy.io/owning-gateway-name"],
        )

    def test_image_pins_overlay_matches_gateway_values(self):
        # The dashboard and mTLS procedures pass openshell-image-pins.yaml over
        # a saved gateway values snapshot; the overlay must carry exactly the
        # three reviewed image references and nothing else, or it would pin an
        # image from the wrong repository or an unreviewed component. yq parses
        # the YAML: the documented workstation tools include no Python YAML
        # module.
        def images(path):
            rendered = subprocess.run(
                ["yq", "-o=json", ".", str(path)],
                check=True,
                capture_output=True,
                text=True,
            )
            return json.loads(rendered.stdout)

        values = images(RHOAI / "manifests/openshift/openshell-gateway-values.yaml")
        pins = images(RHOAI / "manifests/openshift/openshell-image-pins.yaml")
        self.assertEqual(sorted(pins), ["gateway", "sandboxRuntime", "supervisor"])
        for component in ("gateway", "sandboxRuntime", "supervisor"):
            self.assertEqual(values[component]["image"], pins[component]["image"])


if __name__ == "__main__":
    unittest.main()
