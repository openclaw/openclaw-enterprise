# OpenShell Sandbox filesystem policy

The [OpenShell Sandbox Driver](../openshell-sandbox.md) sends a filesystem policy
with each Sandbox. OpenShell enforces it with Landlock when the Sandbox starts.
A path outside the policy is denied, even when Unix permissions allow it.

## Default paths

Omit `policy.filesystem` to use the default policy.

| Access     | Paths                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Read-only  | `/bin`, `/usr`, `/lib`, `/proc`, `/dev/urandom`, `/etc`, `/var/log`, `/app`, `/opt/devtools`, `/sys/fs/cgroup`, and the image bootstrap |
| Read-write | `/tmp`, `/dev/null`, `/sandbox`, `/opt/oce/managed`, and the image workdir                                                              |

Read-only access includes execution, which packaged native tools under
`/opt/devtools` need.

## Set an explicit policy

An explicit `policy.filesystem` replaces both default lists. The Driver still
appends `/sandbox`, `/opt/oce/managed`, `/tmp`, and the read-only image
bootstrap. It adds no other default path, so list each path that the Harness
needs:

```yaml
policy:
  filesystem:
    includeWorkdir: true
    readOnly:
      - /bin
      - /usr
      - /lib
      - /proc
      - /dev/urandom
      - /etc
      - /var/log
      - /app
      - /opt/devtools
      - /sys/fs/cgroup
    readWrite:
      - /tmp
      - /dev/null
```

Include `/opt/devtools` for packaged native tools and `/sys/fs/cgroup` for
[container limit discovery](#container-limit-discovery). Static filesystem
policy comparison is order-sensitive; when setting an explicit policy to match
an existing default-created Sandbox, keep the exact path order shown above
(including `/tmp` before `/dev/null` in `readWrite`), and omit `/sys/fs/cgroup`
from `readOnly` for pre-upgrade Sandboxes created under the prior 9-path
default (use that same 9-path `readOnly` list with `readWrite: [/tmp, /dev/null]`
as the explicit opt-out on nodes without workload-scoped cgroup v2 mounts).

## Container limit discovery

Kubernetes enforces the CPU and memory limits in `kubernetes.agentResources`
through the container's cgroup. Runtimes read `/sys/fs/cgroup` to learn those
limits. Without read access, they size themselves from the node. For example,
the Rust runtime in Dedicated Codex starts one worker thread for each node CPU.
The memory that these threads hold grows with the node's CPU count.

The default policy grants read-only access to `/sys/fs/cgroup` and to no other
path below `/sys`. The grant does not change the limits or their enforcement.

### Visibility boundary

Landlock grants every file below the path. The node's container runtime decides
what `/sys/fs/cgroup` mounts, and OCE does not configure that runtime. Use the
default policy only when each Sandbox container gets a workload-scoped cgroup
v2 mount:

- The node uses cgroup v2 and gives the container a private cgroup namespace.
- The container runtime mounts `/sys/fs/cgroup` from inside that private cgroup
  namespace so the mount root is the container's own leaf cgroup, not the host
  hierarchy.
- The namespace that holds the Sandbox Pods enforces restricted Pod Security
  Admission. This excludes privileged containers and `hostPath` volumes.

A process in such a Sandbox reads `0::/` from `/proc/self/cgroup`, which proves
cgroup namespace root membership alone. To confirm mount scope, `/proc/self/mountinfo`
must show a `cgroup2` mount at `/sys/fs/cgroup` whose root is `/`, the container's
own PID must appear in `/sys/fs/cgroup/cgroup.procs`, and `/sys/fs/cgroup` must
contain zero child cgroup directories. The
[template resource scenario](../../../testing/openshell-managed.md#template-resource-delivery)
checks this mount boundary and the limits on a real cluster.

A container that shares the host cgroup namespace, or mounts the host hierarchy
at `/sys/fs/cgroup` even inside a private cgroup namespace, can see the cgroups
of other workloads on the node. Their names contain Pod and container
identifiers, and their files report usage. The grant stays read-only, but it
does not keep that data private. Verify the prerequisites above **before**
upgrading. On nodes without a workload-scoped cgroup v2 mount, set an explicit
`policy.filesystem` without `/sys/fs/cgroup` before deploying new Agents.
`policy.filesystem` is Installation-wide, and OpenShell rejects removing
filesystem paths in place. To move an existing Agent that already has
`/sys/fs/cgroup` onto an explicit opt-out policy, copy its retained files
while the original Agent runs, create and verify a replacement Agent, and then
delete the original Agent.

## Existing Sandboxes

A Sandbox keeps the filesystem policy from its creation. A changed
`policy.filesystem` or a changed default applies to Sandboxes created later.

OpenShell keeps one retained Sandbox for each Agent. When `policy.filesystem` is
omitted, a retained Sandbox created under the prior default policy (the default
read-only paths above without `/sys/fs/cgroup`) keeps redeploying under its
creation policy. Authorized base `network_policies` changes still reconcile
while stopped. Any other static policy change, including an explicit
`policy.filesystem` change, stops the Sandbox and fails deployment permanently
with `SANDBOX_WORKLOAD_IMMUTABLE` before mutating the Agent's runtime Provider,
policy, or workload. To change static policy without losing retained files, copy
the retained files **before** changing `policy.filesystem` while the original
Agent runs, create and verify a replacement Agent under the desired policy, and
then delete the original Agent (if a changed policy already stopped the Agent,
restore the creation policy and deploy again first to resume it). See
[managed recovery](../kubernetes-openshell-compute.md#lifecycle-and-retained-files).
