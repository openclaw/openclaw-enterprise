#!/usr/bin/env python3
"""Keep Helm submissions distinct and verify a same-candidate recovery."""

import hashlib
import json
import os
import re
from pathlib import Path
import stat
import subprocess
import sys
import uuid


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077,
            "Helm evidence must be a private regular file")
    return path.read_bytes()


def load(path):
    return json.loads(read(path))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write(path, data):
    with path.open("xb") as target:
        os.chmod(path, 0o600)
        target.write(data)
        target.flush()
        os.fsync(target.fileno())
    sync_directory(path.parent)


def write_json(path, value):
    write(path, (json.dumps(value, sort_keys=True) + "\n").encode())


def stage_json(path, value, conflict="staged Helm submission intent changed"):
    # A crash before publication may leave this immutable write complete.
    # Reuse only identical private evidence; never infer that Helm was sent.
    try:
        write_json(path, value)
    except FileExistsError:
        require(load(path) == value, conflict)
        with path.open("rb") as staged:
            os.fsync(staged.fileno())
        sync_directory(path.parent)


def command(args, failure_path=None, **kwargs):
    try:
        return subprocess.check_output(args, stderr=subprocess.PIPE, **kwargs)
    except subprocess.CalledProcessError as error:
        if failure_path is not None:
            write(failure_path, (error.stdout or b"") + (error.stderr or b""))
            print(f"Helm preparation failed; inspect {failure_path}", file=sys.stderr)
            raise SystemExit(error.returncode if error.returncode > 0 else 128 - error.returncode) from error
        raise


def documents(data):
    converted = command(["yq", "-p=yaml", "-o=json", ".", "-"], input=data).decode()
    result = []
    decoder = json.JSONDecoder()
    while converted.strip():
        value, end = decoder.raw_decode(converted.lstrip())
        converted = converted.lstrip()[end:]
        require(isinstance(value, dict), "Helm YAML must contain mappings")
        result.append(value)
    require(result, "Helm YAML must not be empty")
    return result


def without_attempt(value):
    result = json.loads(json.dumps(value))
    result.setdefault("installation", {}).pop("upgradeAttemptId", None)
    if not result["installation"]:
        result.pop("installation")
    return result


def attempt(directory, nonce=None):
    if nonce is None:
        if (directory / "helm-started").exists():
            try:
                submission = load(directory / "helm-started")
            except json.JSONDecodeError as error:
                raise ValueError("Helm submission intent is missing or invalid") from error
            require(isinstance(submission, dict) and isinstance(submission.get("attempt"), dict),
                    "Helm submission intent has no upgrade-attempt binding")
            nonce = submission["attempt"].get("nonce")
        else:
            nonce = load(directory / "prepared-helm-attempt.json")["nonce"]
    try:
        valid_nonce = isinstance(nonce, str) and str(uuid.UUID(nonce)) == nonce
    except ValueError:
        valid_nonce = False
    require(valid_nonce, "Helm submission intent has no valid upgrade-attempt binding")
    root = directory / "helm-attempts" / nonce
    record = load(root / "attempt.json")
    expected_record = {"nonce": nonce, "valuesSha256": sha(read(root / "values.yaml")),
                       "renderedSha256": sha(read(root / "rendered.yaml"))}
    if (root / "archive-claim.json").exists():
        expected_record["archiveClaimSha256"] = sha(read(root / "archive-claim.json"))
    require(record == expected_record,
            "Helm attempt evidence changed")
    if (directory / "helm-started").exists():
        submission = load(directory / "helm-started")
        require(submission["attempt"] == record and load(root / "intent.json") == submission
                and type(submission.get("previousRevision")) is int and submission["previousRevision"] > 0
                and type(submission.get("expectedRevision")) is int
                and submission["expectedRevision"] == submission["previousRevision"] + 1
                and submission["predecessor"]["version"] == submission["previousRevision"],
                "Helm submission intent does not match its immutable attempt")
    else:
        require(load(directory / "prepared-helm-attempt.json") == record,
                "prepared Helm attempt changed")
    values = documents(read(root / "values.yaml"))[0]
    require(values.get("installation", {}).get("upgradeAttemptId") == nonce,
            "Helm values do not identify this attempt")
    selected = without_attempt(values)
    candidate = without_attempt(documents(read(directory / "candidate-values.yaml"))[0])
    if "archiveClaimSha256" in record:
        validate_archive_receipt(directory, load(root / "archive-claim.json"))
        require(candidate.get("auditArchive", {}).get("_provisionClaim") is True
                and selected.get("auditArchive", {}).get("_provisionClaim") is False,
                "archive retry provisioning transition is invalid")
        selected["auditArchive"]["_provisionClaim"] = True
    require(selected == candidate,
            "Helm attempt changes the prepared candidate")
    return root, record


def validate_archive_transition(baseline, candidate):
    before = documents(read(baseline))[0].get("auditArchive")
    after = documents(read(candidate))[0].get("auditArchive")
    require(before is None or isinstance(before, dict), "installed archive settings are invalid")
    require(isinstance(after, dict) and type(after.get("enabled")) is bool,
            "archive transitions require an explicit boolean enabled setting")
    allowed = {"enabled", "locationId", "size", "storageClass", "existingClaim", "_provisionClaim"}
    require(not (set(after) - allowed), "archive transition contains unknown settings")
    require(after.get("_provisionClaim") == (before or {}).get("_provisionClaim"),
            "archive provisioning evidence cannot be changed by an operator candidate")
    if after["enabled"] is False:
        require({key: value for key, value in after.items() if key != "enabled"} ==
                {key: value for key, value in (before or {}).items() if key != "enabled"},
                "disabling archive storage may change only enabled")
    else:
        require((before or {}).get("enabled", "auto") in (False, "auto"),
                "archive settings on an enabled installation are protected")

ARCHIVE_NAME = "openclaw-enterprise-audit-archive"


def archive_get(kind, kubeconfig, context, namespace):
    raw = command(["kubectl", "--kubeconfig", kubeconfig, "--context", context,
                   "--namespace", namespace, "get", f"{kind}/{ARCHIVE_NAME}",
                   "--ignore-not-found", "--output=json"])
    return json.loads(raw) if raw.strip() else None


def check_live_archive_record(record, release, kubeconfig, context, namespace):
    live = archive_get("configmap", kubeconfig, context, namespace)
    metadata = (live or {}).get("metadata", {})
    labels = metadata.get("labels", {})
    require(live and not metadata.get("deletionTimestamp")
            and labels.get("app.kubernetes.io/instance") == release
            and labels.get("app.kubernetes.io/component") == "audit-archive"
            and labels.get("app.kubernetes.io/managed-by") == "Helm"
            and live.get("data") == record.get("data"),
            "live archive identity differs from the deployed predecessor")


def verify_archive_identity(directory, candidate, release, namespace, kubeconfig, context):
    archive = documents(read(candidate))[0].get("auditArchive", {})
    if archive.get("enabled") is not True:
        return
    before = load(directory / "before-helm-status.json")
    manifest = before.get("manifest", "")
    records = [item for item in (documents(manifest.encode()) if manifest.strip() else []) if item.get("kind") == "ConfigMap"
               and item.get("metadata", {}).get("name") == ARCHIVE_NAME]
    require(len(records) <= 1, "archive predecessor contains duplicate identities")
    receipt_path = candidate.parent / "archive-claim.json"
    receipt = load(receipt_path) if receipt_path.exists() else None
    if receipt:
        desired = validate_archive_receipt(directory, receipt)
        check_archive_claim(desired, receipt["sourceNonce"], release, kubeconfig, context, namespace, receipt["uid"])
    if records:
        check_live_archive_record(records[0], release, kubeconfig, context, namespace)
    else:
        live = archive_get("configmap", kubeconfig, context, namespace)
        if live:
            require(receipt is not None, "an unexpected live archive identity appeared")
            verify_partial_archive_identity(directory, receipt, live, release, namespace)


def verify_partial_archive_identity(directory, receipt, live, release, namespace):
    source = directory / "helm-attempts" / receipt["sourceNonce"]
    original = [item for item in documents(read(source / "rendered.yaml"))
                if item.get("kind") == "ConfigMap" and item.get("metadata", {}).get("name") == ARCHIVE_NAME]
    require(len(original) == 1, "original archive candidate identity is unconfirmed")
    current = load(directory / "current-helm-status.json")
    nonce = current.get("config", {}).get("installation", {}).get("upgradeAttemptId")
    require(isinstance(nonce, str) and re.fullmatch(r"[0-9a-f-]{36}", nonce),
            "partial archive identity has no submitted Helm attempt")
    root = directory / "helm-attempts" / nonce
    record, intent = load(root / "attempt.json"), load(root / "intent.json")
    require(record.get("nonce") == nonce and intent.get("attempt") == record
            and record.get("valuesSha256") == sha(read(root / "values.yaml"))
            and record.get("renderedSha256") == sha(read(root / "rendered.yaml"))
            and current.get("version") == intent.get("expectedRevision")
            and current.get("info", {}).get("status") in ("failed", "pending-upgrade"),
            "partial archive identity is not bound to an interrupted submitted candidate")
    ordinary, _ = candidate_release_matches(current, root / "rendered.yaml", root / "values.yaml", release, namespace)
    selected = [item for item in ordinary if item.get("kind") == "ConfigMap"
                and item.get("metadata", {}).get("name") == ARCHIVE_NAME]
    metadata = live.get("metadata", {})
    annotations = metadata.get("annotations", {})
    require(selected == original and metadata.get("uid") and not metadata.get("deletionTimestamp")
            and metadata.get("namespace") == namespace
            and annotations.get("meta.helm.sh/release-name") == release
            and annotations.get("meta.helm.sh/release-namespace") == namespace
            and contains(metadata.get("labels", {}), original[0].get("metadata", {}).get("labels", {}))
            and live.get("data") == original[0].get("data"),
            "partial archive identity differs from the original release-owned candidate")


def resolve_archive(directory, candidate, release, namespace, kubeconfig, context):
    values = documents(read(candidate))[0]
    configured = values.get("auditArchive")
    if configured is not None:
        require(isinstance(configured, dict), "archive candidate settings are not a map")
    before = load(directory / "before-helm-status.json")
    manifest = before.get("manifest", "")
    require(isinstance(manifest, str), "archive predecessor has no release manifest")
    objects = documents(manifest.encode()) if manifest.strip() else []
    records = [item for item in objects if item.get("kind") == "ConfigMap"
               and item.get("metadata", {}).get("name") == "openclaw-enterprise-audit-archive"]
    deployments = [item for item in objects if item.get("kind") == "Deployment"
                   and item.get("metadata", {}).get("name") == "openclaw-enterprise-audit-archive"]
    require(len(records) + len(deployments) <= 1, "archive predecessor contains duplicate identities")
    active = records[0] if records else deployments[0] if deployments else None
    if configured is None and active is None:
        return  # An untouched legacy release stays disabled, including --reuse-values.
    archive = dict(configured or {})
    mode = archive.get("enabled", "auto")
    require(mode in (True, False, "auto"), "archive candidate mode is invalid")
    if mode is False:
        return
    require(before.get("name") == release and before.get("namespace") == namespace
            and before.get("info", {}).get("status") == "deployed", "archive predecessor is not the selected deployed release")
    if active:
        labels = active["metadata"].get("labels", {})
        require(labels.get("app.kubernetes.io/instance") == release
                and labels.get("app.kubernetes.io/component") == "audit-archive"
                and labels.get("app.kubernetes.io/managed-by") == "Helm",
                "archive predecessor ownership is unconfirmed")
        if records:
            identity = active.get("data", {})
            check_live_archive_record(active, release, kubeconfig, context, namespace)
        else:
            annotations = active["metadata"].get("annotations", {})
            pod = active["spec"]["template"]["spec"]
            volumes = [volume for volume in pod.get("volumes", []) if volume.get("name") == "archive"]
            writers = [container for container in pod.get("containers", []) if container.get("name") == "writer"]
            require(len(volumes) == 1 and len(writers) == 1, "archive predecessor writer or claim is unconfirmed")
            locations = [entry.get("value") for entry in writers[0].get("env", [])
                         if entry.get("name") == "OCC_AUDIT_ARCHIVE_LOCATION_ID"]
            require(len(locations) == 1, "archive predecessor location is unconfirmed")
            identity = {"claim": volumes[0].get("persistentVolumeClaim", {}).get("claimName"),
                        "locationId": locations[0], "managed": annotations.get("openclaw.dev/archive-claim-managed"),
                        "size": annotations.get("openclaw.dev/archive-size"),
                        "storageClass": annotations.get("openclaw.dev/archive-storage-class")}
        claim, location = identity.get("claim"), identity.get("locationId")
        managed, size, storage_class = identity.get("managed"), identity.get("size"), identity.get("storageClass")
        require(isinstance(claim, str) and re.fullmatch(r"[a-z0-9]([-a-z0-9.]*[a-z0-9])?", claim)
                and isinstance(location, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", location)
                and managed in ("true", "false") and isinstance(size, str) and size
                and isinstance(storage_class, str), "archive predecessor settings are unconfirmed")
        require(managed != "true" or claim == "openclaw-enterprise-audit-archive",
                "archive predecessor managed claim identity is unsupported")
        require(not archive.get("existingClaim") or archive["existingClaim"] == claim,
                "archive candidate changes the active claim")
        require(not archive.get("storageClass") or archive["storageClass"] == storage_class
                or archive["storageClass"] == "-" and storage_class == "",
                "archive candidate changes the active StorageClass")
        require(archive.get("size", "10Gi") in ("10Gi", size), "archive candidate changes the active claim size")
        require(archive.get("locationId", "primary") in ("primary", location),
                "archive candidate changes the active location")
        archive.update(enabled=True, existingClaim="" if managed == "true" else claim,
                       size=size, storageClass=storage_class, locationId=location, _provisionClaim=False)
    elif mode == "auto":
        archive["enabled"] = False
    elif archive.get("existingClaim") == ARCHIVE_NAME:
        raise ValueError("the managed archive claim name is reserved; omit existingClaim to validate the retained claim")
    elif not archive.get("existingClaim"):
        claim = archive_get("persistentvolumeclaim", kubeconfig, context, namespace)
        if claim:
            labels = claim.get("metadata", {}).get("labels", {})
            location = claim.get("metadata", {}).get("annotations", {}).get("openclaw.dev/archive-location-id")
            spec = claim.get("spec", {})
            size = spec.get("resources", {}).get("requests", {}).get("storage")
            storage_class = spec.get("storageClassName") or ""
            require(labels.get("app.kubernetes.io/instance") == release
                    and labels.get("app.kubernetes.io/component") == "audit-archive"
                    and labels.get("app.kubernetes.io/managed-by") == "Helm"
                    and not claim["metadata"].get("deletionTimestamp")
                    and isinstance(location, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", location)
                    and isinstance(size, str) and size and isinstance(storage_class, str),
                    "retained archive claim release or location identity is unconfirmed")
            require(archive.get("locationId", "primary") in ("primary", location), "archive candidate changes the retained location")
            requested_size = archive.get("size", "10Gi")
            require(requested_size == "10Gi" or resource_quantities_equal([[requested_size, size]]),
                    "archive candidate changes the retained claim size")
            require(not archive.get("storageClass") or archive["storageClass"] == storage_class
                    or archive["storageClass"] == "-" and storage_class == "",
                    "archive candidate changes the retained StorageClass")
            archive.update(locationId=location, size=size, storageClass=storage_class, existingClaim="")
        archive["_provisionClaim"] = not bool(claim)
    output = command(["yq", '.auditArchive = env(OCE_RESOLVED_ARCHIVE)', str(candidate)],
                     env={**os.environ, "OCE_RESOLVED_ARCHIVE": json.dumps(archive)})
    staged = candidate.with_name(candidate.name + ".resolved")
    write(staged, output)
    os.replace(staged, candidate)
    sync_directory(candidate.parent)


def new_attempt(directory, release, values_path, helm_args):
    receipt = None
    if (directory / "helm-started").exists():
        receipt = reconcile_archive_retry(directory, release, helm_args)
    nonce = str(uuid.uuid4())
    root = directory / "helm-attempts" / nonce
    root.mkdir(parents=True, mode=0o700)
    # Persist both the UUID entry and a newly created helm-attempts entry before
    # any prepared/submission pointer can name this attempt.
    sync_directory(root.parent)
    sync_directory(directory)
    # These exact bytes are also written back to the operator's values file.
    output_format = ["-o=json"] if values_path.suffix.lower() == ".json" else []
    expression = '.installation.upgradeAttemptId = strenv(OCE_UPGRADE_ATTEMPT)'
    if receipt:
        expression += ' | .auditArchive._provisionClaim = false'
    values = command(["yq", *output_format, expression,
                      str(directory / "candidate-values.yaml")],
                     env={**os.environ, "OCE_UPGRADE_ATTEMPT": nonce})
    write(root / "values.yaml", values)
    if receipt:
        write_json(root / "archive-claim.json", receipt)
    chart = "deploy/helm/openclaw-enterprise"
    write(root / "rendered.yaml", command(["helm", "template", release, chart, *helm_args,
                                           "--is-upgrade", "--values", str(root / "values.yaml")],
                                          failure_path=root / "render-error.log"))
    write(root / "server-dry-run.txt", command(["helm", "upgrade", "--install", release, chart,
                                               *helm_args, "--values", str(root / "values.yaml"),
                                               "--dry-run=server", "--hide-secret"],
                                              failure_path=root / "server-dry-run-error.log"))
    record = {"nonce": nonce, "valuesSha256": sha(values),
              "renderedSha256": sha(read(root / "rendered.yaml"))}
    if receipt:
        record["archiveClaimSha256"] = sha(read(root / "archive-claim.json"))
    write_json(root / "attempt.json", record)
    if not (directory / "prepared-helm-attempt.json").exists():
        write_json(directory / "prepared-helm-attempt.json", record)
    print(nonce)


def record_submission(directory, nonce):
    root = directory / "helm-attempts" / nonce
    record = load(root / "attempt.json")
    current = load(directory / "before-helm-submission.json")
    version = current["version"]
    require(type(version) is int and version > 0, "invalid prior Helm revision")
    intent = {"previousRevision": version, "expectedRevision": version + 1,
              "attempt": record, "predecessor": current}
    stage_json(root / "intent.json", intent)
    staged = root / "helm-started.tmp"
    stage_json(staged, intent)
    destination = directory / "helm-started"
    if destination.exists() or destination.is_symlink():
        read(destination)
    os.replace(staged, destination)
    sync_directory(directory)


def predecessor_matches(directory):
    attempt(directory)
    predecessor = load(directory / "helm-started")["predecessor"]
    require(predecessor == load(directory / "current-helm-status.json")
            and predecessor["config"] == documents(read(directory / "current-live-values.yaml"))[0],
            "live Helm values do not match the exact recorded predecessor")


ATTEMPT_ANNOTATION = "openclaw.dev/upgrade-attempt"


def provisioner(root, nonce, release):
    hooks = [item for item in documents(read(root / "rendered.yaml"))
             if item.get("kind") == "PersistentVolumeClaim"]
    require(len(hooks) == 1, "original archive provisioning hook is unconfirmed")
    desired = hooks[0]
    metadata = desired.get("metadata", {})
    annotations = metadata.get("annotations", {})
    labels = metadata.get("labels", {})
    require(desired.get("apiVersion") == "v1" and metadata.get("name") == ARCHIVE_NAME
            and labels.get("app.kubernetes.io/instance") == release
            and labels.get("app.kubernetes.io/component") == "audit-archive"
            and labels.get("app.kubernetes.io/managed-by") == "Helm"
            and annotations.get(ATTEMPT_ANNOTATION) == nonce
            and annotations.get("helm.sh/hook") == "pre-upgrade"
            and annotations.get("helm.sh/hook-delete-policy") == "hook-failed"
            and annotations.get("helm.sh/resource-policy") == "keep"
            and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", annotations.get("openclaw.dev/archive-location-id", "")),
            "original archive provisioning hook identity is invalid")
    return desired


def validate_archive_receipt(directory, receipt):
    nonce = receipt.get("sourceNonce")
    require(isinstance(nonce, str) and str(uuid.UUID(nonce)) == nonce and receipt.get("uid"),
            "archive claim receipt has no original attempt or UID")
    root = directory / "helm-attempts" / nonce
    record = load(root / "attempt.json")
    intent = load(root / "intent.json")
    require(intent.get("attempt") == record and receipt.get("sourceIntentSha256") == sha(read(root / "intent.json"))
            and record.get("nonce") == nonce and record.get("valuesSha256") == sha(read(root / "values.yaml"))
            and record.get("renderedSha256") == sha(read(root / "rendered.yaml"))
            and documents(read(root / "values.yaml"))[0].get("auditArchive", {}).get("_provisionClaim") is True,
            "original archive provisioning evidence changed")
    observed = root / "observed-archive-claim.json"
    if observed.exists() or observed.is_symlink():
        require(load(observed) == receipt, "original archive claim observation changed")
    return provisioner(root, nonce, intent["predecessor"]["name"])


def check_archive_claim(desired, nonce, release, kubeconfig, context, namespace, uid=None, allow_absent=False):
    actual = archive_get("persistentvolumeclaim", kubeconfig, context, namespace)
    if actual is None and allow_absent:
        return None
    require(actual is not None, "previously provisioned archive claim is absent")
    verify_hook(desired, actual, nonce, [])
    require(actual["metadata"].get("labels", {}).get("app.kubernetes.io/instance") == release
            and (uid is None or actual["metadata"]["uid"] == uid),
            "previously provisioned archive claim identity changed")
    return actual


def check_receipted_archive_claim(directory, root, record, release, kubeconfig, context, namespace):
    inherited = "archiveClaimSha256" in record
    path = root / ("archive-claim.json" if inherited else "observed-archive-claim.json")
    if not inherited and not (path.exists() or path.is_symlink()):
        return None
    receipt = load(path)
    require((receipt.get("sourceNonce") != record["nonce"]) if inherited
            else receipt.get("sourceNonce") == record["nonce"],
            "archive claim receipt does not identify the selected provisioning attempt")
    desired = validate_archive_receipt(directory, receipt)
    actual = check_archive_claim(desired, receipt["sourceNonce"], release, kubeconfig, context, namespace, receipt["uid"])
    return desired, actual


def reconcile_archive_retry(directory, release, helm_args):
    baseline = documents(read(directory / "candidate-values.yaml"))[0].get("auditArchive", {})
    if baseline.get("_provisionClaim") is not True:
        return None
    root, record = attempt(directory)
    def flag(name):
        require(name in helm_args and helm_args.index(name) + 1 < len(helm_args), "archive retry target is incomplete")
        return helm_args[helm_args.index(name) + 1]
    kubeconfig, context, namespace = flag("--kubeconfig"), flag("--kube-context"), flag("--namespace")
    if "archiveClaimSha256" in record:
        receipt = load(root / "archive-claim.json")
        desired = validate_archive_receipt(directory, receipt)
        check_archive_claim(desired, receipt["sourceNonce"], release, kubeconfig, context, namespace, receipt["uid"])
        return receipt
    desired = provisioner(root, record["nonce"], release)
    observed = root / "observed-archive-claim.json"
    receipt = load(observed) if observed.exists() or observed.is_symlink() else None
    if receipt is not None:
        validate_archive_receipt(directory, receipt)
    actual = check_archive_claim(desired, record["nonce"], release, kubeconfig, context, namespace,
                                 receipt["uid"] if receipt is not None else None, allow_absent=receipt is None)
    if actual is None:
        current = load(directory / "current-helm-status.json")
        intent = load(root / "intent.json")
        if current.get("version") != intent.get("previousRevision"):
            matches = [hook for hook in current.get("hooks", []) if hook.get("name") == ARCHIVE_NAME]
            require(len(matches) == 1 and matches[0].get("last_run", {}).get("phase") not in ("Running", "Succeeded")
                    and matches[0].get("last_run", {}).get("phase") in ("Failed", ""),
                    "archive provisioning outcome is unconfirmed; the claim is absent")
        return None
    receipt = {"sourceNonce": record["nonce"], "sourceIntentSha256": sha(read(root / "intent.json")),
               "uid": actual["metadata"]["uid"]}
    # Bind the first confirmed UID to its submitted provisioning attempt before
    # preparing another attempt. A failed render or interrupted preparation must
    # not discard this observation or alter the original hashed manifest.
    stage_json(observed, receipt, "original archive claim observation changed")
    return receipt


def resource_key(value, namespace=""):
    metadata = value["metadata"]
    return value["apiVersion"], value["kind"], metadata.get("namespace", namespace), metadata["name"]


def resource_map(values):
    result = {resource_key(value): value for value in values}
    require(len(result) == len(values), "duplicate Helm resources")
    return result


def predecessor_only(submission, candidate, namespace):
    previous = documents(submission["predecessor"]["manifest"].encode())
    current = documents(candidate["manifest"].encode())
    current_keys = {resource_key(item, namespace) for item in current}
    return [item for item in previous if resource_key(item, namespace) not in current_keys]


def get_resource(resource, kubeconfig, context, namespace):
    result = json.loads(command([
        "kubectl", "--kubeconfig", kubeconfig, "--context", context,
        "--namespace", resource["metadata"].get("namespace", namespace),
        "get", "--filename", "-", "--output", "json",
    ], input=json.dumps(resource).encode()))
    require(result.get("kind") == "List" and len(result.get("items", [])) == 1,
            "expected exactly one live recovery resource")
    return result["items"][0]


def require_absent(resources, kubeconfig, context, namespace):
    for resource in resources:
        output = command([
            "kubectl", "--kubeconfig", kubeconfig, "--context", context,
            "--namespace", resource["metadata"].get("namespace", namespace),
            "get", "--filename", "-", "--ignore-not-found", "--output", "name",
        ], input=json.dumps(resource).encode())
        require(not output.strip(),
                "a predecessor-only resource still exists; reconcile its removal before recovery")


def changed_custom_specs(submission, candidate, namespace):
    previous = {resource_key(item, namespace): item for item in
                documents(submission["predecessor"]["manifest"].encode())}
    # These are the chart's native groups. Unknown groups fail closed: Helm's
    # unstructured two-way patch cannot reconcile arbitrary live spec drift.
    native_groups = {"v1", "apps", "batch", "networking.k8s.io", "rbac.authorization.k8s.io"}
    return [item for item in documents(candidate["manifest"].encode())
            if item["apiVersion"].split("/")[0] not in native_groups
            and resource_key(item, namespace) in previous
            and item.get("spec") != previous[resource_key(item, namespace)].get("spec")]


def verify_custom_specs(resources, kubeconfig, context, namespace):
    for resource in resources:
        actual = get_resource(resource, kubeconfig, context, namespace)
        # Deliberately exact, including admission-added defaults. This recovery
        # path does not claim schema-aware custom-resource normalization.
        require(actual.get("spec") == resource.get("spec"),
                "changed custom-resource spec is not reconciled to the candidate")


def workload_changes(submission, candidate, namespace):
    previous = {resource_key(item, namespace): item for item in
                documents(submission["predecessor"]["manifest"].encode())}
    changes = []
    for resource in documents(candidate["manifest"].encode()):
        old = previous.get(resource_key(resource, namespace), {})
        for field in ("containers", "initContainers"):
            old_containers = old.get("spec", {}).get("template", {}).get("spec", {}).get(field, [])
            new_containers = resource.get("spec", {}).get("template", {}).get("spec", {}).get(field, [])
            for container in old_containers:
                if not any(item["name"] == container["name"] for item in new_containers):
                    changes.append((resource, field, container["name"], None))
            for container in new_containers:
                prior = next((item for item in old_containers if item["name"] == container["name"]), None)
                if prior is None:
                    continue
                before = {item["name"]: item for item in prior.get("env", [])}
                after = {item["name"]: item for item in container.get("env", [])}
                require(len(before) == len(prior.get("env", []))
                        and len(after) == len(container.get("env", [])), "duplicate environment selections")
                selected = {name: after.get(name) for name in before.keys() | after.keys()
                            if before.get(name) != after.get(name)}
                if selected:
                    changes.append((resource, field, container["name"], selected))
    return changes


def verify_workload_changes(changes, kubeconfig, context, namespace, retired_only=False):
    for resource, field, container_name, selections in changes:
        selected = None if selections is None else {
            name: value for name, value in selections.items() if not retired_only or value is None}
        if selected == {}:
            continue
        actual_resource = get_resource(resource, kubeconfig, context, namespace)
        containers = actual_resource.get("spec", {}).get("template", {}).get("spec", {}).get(field, [])
        matches = [item for item in containers if item["name"] == container_name]
        if selected is None:
            require(not matches, "retired container placement still exists; reconcile before recovery")
            continue
        require(len(matches) == 1, "changed environment container is missing or ambiguous")
        entries = matches[0].get("env", [])
        actual = {item["name"]: item for item in entries}
        require(len(actual) == len(entries), "duplicate live environment selections")
        require(all(actual.get(name) == value for name, value in selected.items()),
                "live environment differs from a changed candidate selection; reconcile before recovery")


def contains(actual, expected):
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(key in actual and contains(actual[key], value)
                                               for key, value in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and len(actual) == len(expected) and all(
            contains(left, right) for left, right in zip(actual, expected))
    return actual == expected


def same_security_context(actual, expected):
    # Kubernetes defaults an absent Pod context to {}; preserve every supplied
    # setting and refuse admission rewrites, even equivalent inherited settings.
    left, right = actual.get("securityContext"), expected.get("securityContext")
    return ({} if left is None else left) == ({} if right is None else right)


def resource_quantities_equal(quantities):
    if not quantities:
        return True
    # Reuse the existing Kubernetes fixed-point comparator, including native
    # precision and capping, rather than maintaining a second quantity parser.
    comparator = Path(__file__).resolve().parents[1] / "apps/controller/src/drivers/compute/kubernetes/resource-quantities.ts"
    equal = command(["node", "--input-type=module", "--eval", """
import { readFileSync } from "node:fs";
const { compareResourceQuantities } = await import(process.argv[1]);
process.stdout.write(JSON.stringify(JSON.parse(readFileSync(0, "utf8")).map(
  ([actual, expected]) => typeof actual === "string" && typeof expected === "string" && compareResourceQuantities(actual, expected) === 0
)));
""", comparator.as_uri()], input=json.dumps(quantities).encode(), timeout=15)
    compared = json.loads(equal)
    return isinstance(compared, list) and len(compared) == len(quantities) and all(value is True for value in compared)


def pod_matches(actual, expected):
    if not same_security_context(actual, expected):
        return False
    normalized = json.loads(json.dumps(expected))
    normalized.pop("securityContext", None)
    quantities = []
    # The API defaults omitted fields, but admission must not change execution.
    for field in ("containers", "initContainers"):
        left, right = actual.get(field, []), normalized.get(field, [])
        if len(left) != len(right):
            return False
        for live, candidate in zip(left, right):
            if not same_security_context(live, candidate):
                return False
            candidate.pop("securityContext", None)
            # These fields are not harmless API defaults: additions change
            # executed code, its inputs, filesystem or execution location.
            for key in ("command", "args", "env", "envFrom", "volumeMounts", "volumeDevices",
                        "workingDir", "lifecycle", "livenessProbe", "readinessProbe", "startupProbe"):
                if live.get(key) != candidate.get(key):
                    return False
            for section in ("requests", "limits"):
                for resource, quantity in candidate.get("resources", {}).get(section, {}).items():
                    observed = live.get("resources", {}).get(section, {}).get(resource)
                    quantities.append([str(observed), str(quantity)])
                    candidate["resources"][section][resource] = observed
    return resource_quantities_equal(quantities) and contains(actual, normalized)


def candidate_release_matches(state, rendered, values, release, namespace):
    require(state["name"] == release and state["namespace"] == namespace,
            "Helm candidate identifies another release")
    require(state.get("config", {}) == documents(read(values))[0],
            "Helm candidate values differ from the selected attempt")
    expected = documents(read(rendered))
    ordinary = [item for item in expected if not item.get("metadata", {}).get("annotations", {}).get("helm.sh/hook")]
    require(resource_map(documents(state["manifest"].encode())) == resource_map(ordinary),
            "Helm candidate manifest differs from the selected attempt")
    hooks = state.get("hooks", [])
    expected_hooks = [item for item in expected if item not in ordinary]
    actual_hooks = [documents(item["manifest"].encode())[0] for item in hooks]
    require(resource_map(actual_hooks) == resource_map(expected_hooks),
            "Helm candidate hook set differs from the selected attempt")
    return ordinary, actual_hooks


def release_matches(state, rendered, values, release, namespace, recovered_running=()):
    ordinary, actual_hooks = candidate_release_matches(state, rendered, values, release, namespace)
    hooks = state.get("hooks", [])
    require(sum(item["kind"] == "Job" for item in actual_hooks) == 1
            and sum(item["kind"] == "PersistentVolumeClaim" for item in actual_hooks) <= 1
            and all(item["kind"] in ("Job", "ServiceAccount", "NetworkPolicy", "PersistentVolumeClaim") for item in actual_hooks),
            "recovery requires one initializer Job and only approved companion hooks")
    for hook, item in zip(hooks, actual_hooks):
        if item["kind"] != "PersistentVolumeClaim":
            continue
        metadata = item.get("metadata", {})
        annotations = metadata.get("annotations", {})
        labels = metadata.get("labels", {})
        require(item.get("apiVersion") == "v1" and metadata.get("name") == "openclaw-enterprise-audit-archive"
                and labels.get("app.kubernetes.io/instance") == release
                and labels.get("app.kubernetes.io/component") == "audit-archive"
                and labels.get("app.kubernetes.io/managed-by") == "Helm"
                and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", annotations.get("openclaw.dev/archive-location-id", ""))
                and annotations.get("helm.sh/hook") == "pre-upgrade"
                and annotations.get("helm.sh/hook-delete-policy") == "hook-failed"
                and annotations.get("helm.sh/resource-policy") == "keep"
                and hook.get("events") == ["pre-upgrade"]
                and (hook.get("last_run", {}).get("phase") == "Succeeded"
                     or (state.get("info", {}).get("status") == "pending-upgrade" or metadata.get("name") in recovered_running)
                     and hook.get("last_run", {}).get("phase") == "Running"),
                "archive claim hook is not the confirmed retained pre-upgrade provisioner")
    require(hooks and all(set(item.get("events", [])) <= {"pre-install", "pre-upgrade"}
                          and "pre-upgrade" in item.get("events", []) for item in hooks),
            "recovery requires only completed pre-upgrade hooks; other hook events are unsupported")
    return ordinary, actual_hooks


def verify_hook(desired, actual, nonce, kube):
    metadata = actual["metadata"]
    require(metadata.get("uid") and not metadata.get("deletionTimestamp"),
            "an initialization hook is missing or being deleted")
    require(metadata.get("annotations", {}).get(ATTEMPT_ANNOTATION) == nonce,
            "hook does not identify the original upgrade attempt")
    expected_hook = json.loads(json.dumps(desired))
    if desired["kind"] == "Job":
        # Pod comparison below understands API quantity normalization.
        expected_hook["spec"]["template"]["spec"] = {}
    elif desired["kind"] == "PersistentVolumeClaim":
        requested = expected_hook.get("spec", {}).get("resources", {}).get("requests", {})
        observed = actual.get("spec", {}).get("resources", {}).get("requests", {}).get("storage")
        require(resource_quantities_equal([[observed, requested.get("storage")]]),
                "live archive claim storage quantity differs from its candidate")
        requested["storage"] = observed
    require(contains(actual, expected_hook), "live hook specification differs from its candidate")
    if desired["kind"] == "Job":
        require(pod_matches(actual["spec"]["template"]["spec"], desired["spec"]["template"]["spec"]),
                "initializer Job execution differs from its candidate")
        require(any(item.get("type") == "Complete" and item.get("status") == "True"
                    for item in actual.get("status", {}).get("conditions", []))
                and not actual.get("status", {}).get("active", 0)
                and not actual.get("status", {}).get("failed", 0),
                "initializer Job has not completed successfully")
        pods = json.loads(command([*kube, "--namespace", metadata["namespace"],
                                   "get", "pods", "--selector",
                                   f"batch.kubernetes.io/controller-uid={metadata['uid']}",
                                   "--output", "json"]))["items"]
        require(len(pods) == 1, "initializer must retain exactly one successful Pod")
        pod = pods[0]
        require(not pod["metadata"].get("deletionTimestamp")
                and pod["metadata"].get("annotations", {}).get(ATTEMPT_ANNOTATION) == nonce
                and any(owner.get("uid") == metadata["uid"] and owner.get("controller") is True
                        and owner.get("kind") == "Job" for owner in pod["metadata"].get("ownerReferences", []))
                and pod.get("status", {}).get("phase") == "Succeeded"
                and pod_matches(pod["spec"], desired["spec"]["template"]["spec"]),
                "initializer Pod identity, specification or completion differs")
        for field, spec_field in (("initContainerStatuses", "initContainers"),
                                  ("containerStatuses", "containers")):
            statuses = pod.get("status", {}).get(field, [])
            require({item["name"] for item in statuses} ==
                    {item["name"] for item in pod["spec"].get(spec_field, [])}
                    and all(item.get("state", {}).get("terminated", {}).get("exitCode") == 0
                            for item in statuses),
                    "initializer container did not exit successfully")
        return pod
    return None


def recover(directory, release, kubeconfig, context, namespace, check_only=False):
    root, record = attempt(directory)
    submission = load(directory / "helm-started")
    require(load(root / "intent.json") == submission
            and type(submission.get("previousRevision")) is int and submission["previousRevision"] > 0
            and type(submission.get("expectedRevision")) is int
            and submission["expectedRevision"] == submission["previousRevision"] + 1,
            "original Helm submission intent changed")
    helm_args = ["--kubeconfig", kubeconfig, "--kube-context", context, "--namespace", namespace]
    kube = ["kubectl", "--kubeconfig", kubeconfig, "--context", context]

    def status():
        return json.loads(command(["helm", "status", release, *helm_args, "--output", "json"]))

    def get(manifest):
        return get_resource(manifest, kubeconfig, context, namespace)

    before = status()
    require(before["version"] == submission["expectedRevision"]
            and before["info"]["status"] in ("pending-upgrade", "failed"),
            "only the original interrupted candidate can be recovered")
    ordinary, hooks = release_matches(before, root / "rendered.yaml", root / "values.yaml", release, namespace)
    removed = predecessor_only(submission, before, namespace)
    changed_workloads = workload_changes(submission, before, namespace)
    custom_specs = changed_custom_specs(submission, before, namespace)
    require_absent(removed, kubeconfig, context, namespace)
    verify_custom_specs(custom_specs, kubeconfig, context, namespace)
    verify_workload_changes(changed_workloads, kubeconfig, context, namespace, retired_only=True)
    observed = []
    receipted_claim = check_receipted_archive_claim(directory, root, record, release, kubeconfig, context, namespace)
    if receipted_claim:
        claim, actual_claim = receipted_claim
        claim_key = resource_key(claim, namespace)
        claim_hooks = [hook for hook in hooks if resource_key(hook, namespace) == claim_key]
        claim_ordinary = [item for item in ordinary if resource_key(item, namespace) == claim_key]
        original_hook = claim["metadata"]["annotations"][ATTEMPT_ANNOTATION] == record["nonce"]
        require(not claim_ordinary and ((len(claim_hooks) == 1 and claim_hooks[0] == claim)
                                        if original_hook else not claim_hooks),
                "archive claim is not the selected original hook or an inherited claim")
        if not original_hook:
            observed.append(receipted_claim)
    for desired in [*ordinary, *hooks]:
        actual = get(desired)
        metadata = actual["metadata"]
        require(metadata.get("uid") and not metadata.get("deletionTimestamp"),
                "a recovery resource is missing or being deleted")
        if receipted_claim and resource_key(desired, namespace) == claim_key:
            require(metadata["uid"] == actual_claim["metadata"]["uid"],
                    "previously provisioned archive claim identity changed")
        if desired in hooks:
            pod = verify_hook(desired, actual, record["nonce"], kube)
            if pod is not None:
                observed.append((pod, pod))
        else:
            annotations = metadata.get("annotations", {})
            require(annotations.get("meta.helm.sh/release-name") == release
                    and annotations.get("meta.helm.sh/release-namespace") == namespace,
                    "a recovery target is not owned by this release")
            for component in ("api", "worker"):
                if desired["kind"] == "Deployment" and metadata["name"] == f"openclaw-enterprise-{component}":
                    previous = load(directory / f"quiescence-{component}-deployment.json")
                    require(metadata["uid"] == previous["metadata"]["uid"],
                            "an OCC Deployment was replaced after quiescence")
        observed.append((desired, actual))
    # The Installation is not owned by Helm. Keep its original identity and exact
    # selected content, including unrelated data, across recovery admission.
    versioned = installation_switch_secrets(directory, kubeconfig, context, namespace)
    if versioned:
        observed.extend(versioned)
    else:
        secret = load(directory / "current-live-installation-secret.json")
        observed.append((secret, secret))
    target = directory / "helm-recovery"
    require(not target.exists() and not target.is_symlink(), "Helm recovery already started; never replay")
    if check_only:
        # Admission before application preflight creates anything. The dispatch
        # call repeats every check against the same immutable original attempt.
        print(record["nonce"])
        return
    target.mkdir(mode=0o700)
    # The exclusive marker's parent entry must survive a host crash too.
    sync_directory(directory)
    intent = {"submissionSha256": sha(read(root / "intent.json")), "attempt": record,
              "expectedRevision": submission["expectedRevision"] + 1,
              "release": release, "namespace": namespace,
              "beforeSha256": sha(json.dumps(before, sort_keys=True).encode()),
              "observedResources": [{"key": resource_key(actual), "uid": actual["metadata"]["uid"],
                                     "resourceVersion": actual["metadata"]["resourceVersion"]}
                                    for _, actual in observed]}
    write_json(target / "before.json", before)
    write_json(target / "intent.json", intent)
    require(status() == before, "Helm changed during recovery admission")
    for desired, actual in observed:
        current = get(desired)
        require(current["metadata"]["uid"] == actual["metadata"]["uid"]
                and current["metadata"]["resourceVersion"] == actual["metadata"]["resourceVersion"]
                and not current["metadata"].get("deletionTimestamp"),
                "a recovery resource changed during admission; reconcile without replay")
    require_absent(removed, kubeconfig, context, namespace)
    verify_custom_specs(custom_specs, kubeconfig, context, namespace)
    verify_workload_changes(changed_workloads, kubeconfig, context, namespace, retired_only=True)
    installation_switch_secrets(directory, kubeconfig, context, namespace)
    check_receipted_archive_claim(directory, root, record, release, kubeconfig, context, namespace)
    # Stock rollback runs rollback-event hooks only. release_matches refused
    # those events, so this exact candidate has no hooks to suppress or rerun.
    with (target / "rollback.log").open("xb") as output:
        os.chmod(target / "rollback.log", 0o600)
        result = subprocess.run(["helm", "rollback", release, str(submission["expectedRevision"]),
                                 *helm_args, "--wait", "--timeout", "5m", "--history-max", "0"],
                                stdout=output, stderr=subprocess.STDOUT)
    write_json(target / "command-result.json", {"exitCode": result.returncode})
    require(result.returncode == 0,
            "Helm recovery outcome is unresolved; preserve evidence and reconcile manually, never replay")
    after = status()
    require(after["version"] == intent["expectedRevision"] and after["info"]["status"] == "deployed"
            and after["info"].get("description") == f"Rollback to {submission['expectedRevision']}"
            and all(after.get(key) == before.get(key) for key in ("manifest", "config", "hooks")),
            "acknowledged Helm recovery does not match the original candidate")
    for desired, actual in observed:
        current = get(desired)
        require(current["metadata"]["uid"] == actual["metadata"]["uid"]
                and not current["metadata"].get("deletionTimestamp"),
                "a recovery resource was replaced; reconcile manually")
    require_absent(removed, kubeconfig, context, namespace)
    verify_custom_specs(custom_specs, kubeconfig, context, namespace)
    verify_workload_changes(changed_workloads, kubeconfig, context, namespace)
    installation_switch_secrets(directory, kubeconfig, context, namespace)
    check_receipted_archive_claim(directory, root, record, release, kubeconfig, context, namespace)
    write_json(target / "acknowledged.json", {"intentSha256": sha(read(target / "intent.json")),
                                               "release": after})


def verify_installation_mount(spec, component, secret, key):
    containers = [item for field in ("containers", "initContainers")
                  for item in spec.get(field, []) if item["name"] == component]
    require(len(containers) == 1, "Installation consumer is missing or ambiguous")
    container = containers[0]
    config = "/etc/openclaw/installation/installation.yaml"
    require([item for item in container.get("env", []) if item["name"] == "OCC_CONFIG_PATH"]
            == [{"name": "OCC_CONFIG_PATH", "value": config}],
            "Installation consumer selects another configuration path")
    # A second mount covering the file can hide the selected Secret. Refuse
    # subPath and other rewrites instead of guessing which data is mounted.
    covering = [item for item in container.get("volumeMounts", [])
                if config == os.path.normpath("/" + item["mountPath"].lstrip("/"))
                or config.startswith(os.path.normpath("/" + item["mountPath"].lstrip("/")).rstrip("/") + "/")]
    require(covering == [{"name": "installation-startup", "mountPath": "/etc/openclaw/installation",
                          "readOnly": True}], "Installation consumer mount differs")
    volumes = [item for item in spec.get("volumes", []) if item["name"] == "installation-startup"]
    require(len(volumes) == 1 and set(volumes[0]) == {"name", "secret"}
            and volumes[0]["secret"].get("secretName") == secret
            and volumes[0]["secret"].get("items") == [{"key": key, "path": "installation.yaml"}],
            "Installation consumer volume differs")


def verify_installation_consumers(directory, release, kubeconfig, context, namespace):
    root, record = attempt(directory)
    current = json.loads(command(["helm", "status", release, "--kubeconfig", kubeconfig,
                                  "--kube-context", context, "--namespace", namespace, "--output", "json"]))
    expected_revision = load(directory / "helm-started")["expectedRevision"]
    acknowledged = directory / "helm-recovery" / "acknowledged.json"
    if acknowledged.exists():
        require(current == load(acknowledged)["release"], "Helm recovery changed before Installation verification")
        expected_revision += 1
    require(current["version"] == expected_revision and current["info"]["status"] == "deployed",
            "Installation consumers require the exact deployed candidate revision")
    candidate_release_matches(current, root / "rendered.yaml", root / "values.yaml", release, namespace)
    secret = read(directory / "installation-secret-name").decode().strip()
    key = read(directory / "installation-secret-key").decode().strip()
    for component in ("api", "worker"):
        deployment = load(directory / f"after-{component}-deployment.json")
        verify_installation_mount(deployment["spec"]["template"]["spec"], component, secret, key)
        pods = [pod for pod in load(directory / f"after-{component}-installation-pods.json")["items"]
                if not pod["metadata"].get("deletionTimestamp")
                and pod.get("status", {}).get("phase") not in ("Succeeded", "Failed")]
        require(pods, "Installation consumer has no serving Pods")
        for pod in pods:
            require(any(item.get("type") == "Ready" and item.get("status") == "True"
                        for item in pod.get("status", {}).get("conditions", [])),
                    "Installation consumer Pod is not ready")
            verify_installation_mount(pod["spec"], component, secret, key)
    jobs = [item for item in documents(read(root / "rendered.yaml")) if item["kind"] == "Job"
            and "pre-upgrade" in item.get("metadata", {}).get("annotations", {}).get("helm.sh/hook", "").split(",")]
    require(len(jobs) == 1, "expected exactly one candidate initialization Job")
    job = get_resource(jobs[0], kubeconfig, context, namespace)
    kube = ["kubectl", "--kubeconfig", kubeconfig, "--context", context]
    pod = verify_hook(jobs[0], job, record["nonce"], kube)
    for spec in (job["spec"]["template"]["spec"], pod["spec"]):
        # The migration/bootstrap containers use database inputs; only this
        # init container reads the Installation in the production chart.
        verify_installation_mount(spec, "installation-check", secret, key)
    stage_json(directory / "installation-initializer.json",
               {"attempt": record["nonce"], "jobUid": job["metadata"]["uid"],
                "podUid": pod["metadata"]["uid"]})


def installation_switch_secrets(directory, kubeconfig, context, namespace):
    successor = directory / "before-candidate-installation-secret.json"
    if not successor.exists():
        return []
    observed = []
    for path in (directory / "before-live-installation-secret.json", successor):
        expected = load(path)
        actual = get_resource(expected, kubeconfig, context, namespace)
        require(actual["metadata"]["uid"] == expected["metadata"]["uid"]
                and actual["metadata"]["name"] == expected["metadata"]["name"]
                and actual["metadata"].get("namespace") == namespace
                and not actual["metadata"].get("deletionTimestamp")
                and actual.get("immutable") is True
                and actual["metadata"].get("annotations", {}).get("openclaw.dev/installation-id")
                    == expected["metadata"]["annotations"]["openclaw.dev/installation-id"]
                and actual.get("type") == expected.get("type")
                and actual.get("data") == expected.get("data"),
                "a versioned Installation Secret identity or data changed")
        observed.append((expected, actual))
    return observed


def verify_recovery(directory, release, kubeconfig, context, namespace):
    root, record = attempt(directory)
    target = directory / "helm-recovery"
    intent = load(target / "intent.json")
    before = load(target / "before.json")
    acknowledged = load(target / "acknowledged.json")
    submission = load(directory / "helm-started")
    require(load(root / "intent.json") == submission
            and intent["submissionSha256"] == sha(read(root / "intent.json"))
            and intent["attempt"] == record and intent["release"] == release and intent["namespace"] == namespace
            and intent["expectedRevision"] == submission["expectedRevision"] + 1
            and intent["beforeSha256"] == sha(json.dumps(before, sort_keys=True).encode())
            and acknowledged["intentSha256"] == sha(read(target / "intent.json")),
            "Helm recovery evidence does not bind to the original submission")
    current = json.loads(command(["helm", "status", release, "--kubeconfig", kubeconfig,
                                  "--kube-context", context, "--namespace", namespace, "--output", "json"]))
    require(current == acknowledged["release"] and current["version"] == intent["expectedRevision"]
            and current["info"]["status"] == "deployed",
            "live Helm revision differs from the acknowledged recovery")
    release_matches(before, root / "rendered.yaml", root / "values.yaml", release, namespace)
    release_matches(current, root / "rendered.yaml", root / "values.yaml", release, namespace,
                    recovered_running={hook.get("name") for hook in before.get("hooks", [])
                                       if before.get("info", {}).get("status") == "pending-upgrade"
                                       and hook.get("last_run", {}).get("phase") == "Running"})
    check_receipted_archive_claim(directory, root, record, release, kubeconfig, context, namespace)
    installation_switch_secrets(directory, kubeconfig, context, namespace)
    require_absent(predecessor_only(submission, before, namespace), kubeconfig, context, namespace)
    verify_workload_changes(workload_changes(submission, before, namespace), kubeconfig, context, namespace)
    verify_custom_specs(changed_custom_specs(submission, before, namespace), kubeconfig, context, namespace)
    for observed in intent["observedResources"]:
        api_version, kind, resource_namespace, name = observed["key"]
        manifest = {"apiVersion": api_version, "kind": kind,
                    "metadata": {"name": name, "namespace": resource_namespace or namespace}}
        actual = get_resource(manifest, kubeconfig, context, namespace)
        require(actual["metadata"]["uid"] == observed["uid"]
                and not actual["metadata"].get("deletionTimestamp"),
                "a recovery resource identity changed after acknowledgement")
    print(current["version"])


def main():
    action, location, *args = sys.argv[1:]
    directory = Path(location)
    if action == "validate-archive-transition":
        validate_archive_transition(Path(args[0]), Path(args[1]))
    elif action == "resolve-archive":
        resolve_archive(directory, Path(args[0]), *args[1:])
    elif action == "verify-archive":
        verify_archive_identity(directory, Path(args[0]), *args[1:])
    elif action == "new":
        new_attempt(directory, args[0], Path(args[1]), args[2:])
    elif action == "select":
        print(attempt(directory)[1]["nonce"])
    elif action == "predecessor":
        predecessor_matches(directory)
    elif action == "record":
        record_submission(directory, args[0])
    elif action == "check-recovery":
        recover(directory, *args, check_only=True)
    elif action == "recover":
        recover(directory, *args)
    elif action == "verify-recovery":
        verify_recovery(directory, *args)
    elif action == "verify-installation":
        verify_installation_consumers(directory, *args)
    else:
        raise ValueError("unsupported Helm evidence operation")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # Native command output can contain protected values; retain the operation,
        # not its stdout/stderr or argument vector, in the public diagnostic.
        message = "Helm evidence command failed" if isinstance(error, subprocess.SubprocessError) else str(error)
        print(f"upgrade-helm-state: {message}", file=sys.stderr)
        sys.exit(1)
