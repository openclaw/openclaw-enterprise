---
rfc: ../rfcs/20261208-strands-deployment-policy.md
---

# Use the same Agent deployment policy with Strands Box

[The RFC](../rfcs/20261208-strands-deployment-policy.md) separates three changes.
Each Agent already has its own Box. The first change lets OCC authorize and
update several Boxes in the same Namespace. The next two extend where that
policy can run and what it can enforce.

## 1. Authorize each revision and update each Box

The [managed launcher](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source)
uses the selected Credential Proxy, existing Source permissions and repository
policy. OCC rejects the old Installation list. Adding another Agent requires
no configuration change. A grant covers every process in that Agent’s Box.

The [renewal flow](../../docs/flows/strands-box-companion.md#git-renewal-after-release)
keeps one version per Source. OCC records pending delivery on the Source.
Each Box has its own refresh Secret. On retry the Driver checks access and the
original Pod again. It skips a copy that already matches. Stop or withdrawal
can leave a copy behind until the Worker confirms removal.

PostgreSQL and controlled Kubernetes checks cover admission, withdrawal,
static replacement and delivery retries. Complete AC-1, AC-3, AC-6, AC-7
and AC-8 with running Pods. In particular, restart OCC after one write fails.
Observe both the version and the upstream request from each authorized Box.
Check expiry and verify that a withdrawn Box never receives the replacement.

## 2. Keep launch approval and credential selection separate

The guarded tenant [proposal](https://github.com/openclaw/openclaw-enterprise/pull/8402)
and [implementation](https://github.com/openclaw/openclaw-enterprise/pull/8410)
can reuse the first change. Keep Namespace identity, startup digest, Pod
admission and launch checks. Verify independent approval and retirement for
two Agents in the same tenant, including replay and local-only routes (AC-4).
Until then, OCC rejects managed delivery with that tenant binding.

Check [additional model endpoints and Codex renewal](https://github.com/openclaw/openclaw-enterprise/pull/8191)
with two Agents. Keep executable-only grants unavailable on Box. Verify
[direct Source delivery](https://github.com/openclaw/openclaw-enterprise/pull/8233)
under the [development restriction](https://github.com/openclaw/openclaw-enterprise/pull/8460).
A required Proxy failure must block launch. Complete AC-2 before retiring
the stock launcher’s separate dedicated key setup.

## 3. Enforce selected MCP tools

Keep managed Plugins unavailable until the Harness can use the selected
tools and the Box Driver can enforce their admitted routes. Translate the
shared policy into both HTTP and MCP restrictions. Reject a combination
if hostname grouping, an alternate path or a protocol exemption would let
a denied call through. Complete AC-5 against a controlled server and repeat
the common admission cases with OpenShell (AC-6).
