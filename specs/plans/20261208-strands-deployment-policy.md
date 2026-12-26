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

The [renewal flow](../../docs/flows/strands-box-companion.md#renewal-after-release)
keeps one version per Source. OCC records pending delivery on the Source.
Each Box has its own refresh Secret. On retry the Driver checks access and the
original Pod again. It skips a copy that already matches. Stop or withdrawal
can leave a copy behind until the Worker confirms removal.

PostgreSQL and controlled Kubernetes checks cover admission, withdrawal,
static replacement and delivery retries. Complete AC-1, AC-3, AC-6, AC-7
and AC-8 with two running Boxes.

### Qualify two Boxes

Use one disposable cluster, one tenant and two Agents. Limit the run to two
renewals and one restart. Record the commit, image digests, Box version,
node profiles and Pod UIDs. Verify the [launch guard](../../docs/flows/strands-box-companion.md#self-managed-admission)
before enabling the exception. Use approved test accounts and a controlled
HTTPS service that records the caller and accepted credential version.
Keep credential values out of the evidence.

1. Deploy both Agents concurrently with a shared static model Source and
   a renewable API Source. Confirm separate Pods and an authenticated
   request from each through its admitted route. Record one issuance.
2. Fail one refresh write to A. Verify that B uses the next version.
   Restore delivery and restart OCC. Verify that A catches up without
   another exchange or a duplicate update to B.
3. Withdraw A’s access before the next renewal. Verify that B advances
   and A gets no new version, including on retry. After the old token
   expires, require a refused call from A. Distinguish expiry from the
   earlier refusal to deliver. Check upstream receipts.
4. With separate Git grants, verify an allowed read and a denied operation.
   Use a disposable repository and obtain approval before any remote
   write. Record an untested write separately.
5. Stop A. Confirm removal of its Pod and copies, continued service for B
   and refusal of static replacement. Stop B, verify cleanup, then replace
   the static value. Revoke test grants, retire the Sources and remove the
   cluster. Record missing evidence if any prerequisite fails.

## 2. Keep launch approval and credential selection separate

[Guarded launch](https://github.com/openclaw/openclaw-enterprise/pull/8410)
uses the same per-revision permissions as
[managed Box](../../docs/reference/drivers/strands-box.md#use-a-managed-openai-source).
The [startup amendment](https://github.com/openclaw/openclaw-enterprise/pull/8572)
relies on restricted writes to the startup Secret in place of an independent
digest. Keep Namespace identity, Pod admission and launch checks.

Installed verification remains open. Deploy two Agents in the same guarded
Namespace. Check independent approval, stale receipt and cross-Box approval
refusal, post-Stop Proxy removal refusal and recovery, and local-only routes
(AC-4 / [#8572](https://github.com/openclaw/openclaw-enterprise/pull/8572)).
Stop one Agent and confirm the other still serves a new request.

Check [additional model endpoints and Codex renewal](https://github.com/openclaw/openclaw-enterprise/pull/8191)
with two Agents. Keep executable-only grants unavailable on Box. Verify
[direct Source delivery](https://github.com/openclaw/openclaw-enterprise/pull/8233)
under the [development restriction](https://github.com/openclaw/openclaw-enterprise/pull/8460)
on each deployment. The receiver, stock interceptor and managed Proxy now
use Sources. Verify the saved placement on retry. A required Proxy failure
must block launch. Complete AC-2 before retiring the dedicated interceptor.

## 3. Enforce selected MCP tools

Keep managed Plugins unavailable until the Harness can use the selected
tools and the Box Driver can enforce their admitted routes. Translate the
shared policy into both HTTP and MCP restrictions. Reject a combination
if hostname grouping, an alternate path or a protocol exemption would let
a denied call through. Complete AC-5 against a controlled server and repeat
the common admission cases with OpenShell (AC-6).
