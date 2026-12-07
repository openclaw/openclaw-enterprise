#!/usr/bin/env python3
"""Check OCC Deployments and verify qualified runtime identities."""

import json
import re
import sys
from pathlib import Path


def load(path):
    with open(path, encoding="utf-8") as source:
        return json.load(source)


def require(condition):
    if not condition:
        raise ValueError("deployed identity mismatch")


def controller_owner(value, kind):
    owners = [owner for owner in value.get("metadata", {}).get("ownerReferences", [])
              if owner.get("controller") is True]
    require(len(owners) == 1 and owners[0].get("kind") == kind)
    return owners[0]


def container(pod, name):
    specifications = [(entry, "containerStatuses") for entry in pod["spec"].get("containers", [])
                      if entry.get("name") == name]
    specifications += [(entry, "initContainerStatuses") for entry in pod["spec"].get("initContainers", [])
                       if entry.get("name") == name]
    require(len(specifications) == 1)
    specification, status_field = specifications[0]
    if status_field == "initContainerStatuses":
        require(name == "worker" and specification.get("restartPolicy") == "Always")
    statuses = [entry for entry in pod["status"].get(status_field, []) if entry.get("name") == name]
    require(len(statuses) == 1)
    status = statuses[0]
    require(status.get("ready") is True and isinstance(status.get("state", {}).get("running"), dict))
    require(isinstance(status.get("restartCount"), int) and status["restartCount"] >= 0)
    require(isinstance(status.get("containerID"), str) and bool(status["containerID"]))
    return specification, status


def check_image(pod, name, image):
    specification, status = container(pod, name)
    # Callers supply only the validated component or fixed broker name.
    # Report the check, never the evidence or a caught exception.
    if specification.get("image") != image["image"]:
        sys.exit(f"{name}: Pod declared image reference does not match qualified image")
    match = re.search(r"sha256:[a-f0-9]{64}$", status.get("imageID", ""))
    if not (match is not None and match.group(0) in {
        image["rootDigest"], image["manifestDigest"], image["configDigest"]
    }):
        sys.exit(f"{name}: running CRI image ID does not match any qualified OCI root/manifest/config digest")
    return {"containerId": status["containerID"], "imageId": status["imageID"],
            "restartCount": status["restartCount"]}


def available_deployment(deployment, component, release):
    metadata = deployment["metadata"]
    require(metadata.get("deletionTimestamp") is None)
    labels = metadata.get("labels", {})
    require(labels.get("app.kubernetes.io/instance") == release)
    require(labels.get("app.kubernetes.io/component") == component)
    require(isinstance(metadata.get("uid"), str) and bool(metadata["uid"]))
    generation = metadata.get("generation")
    require(type(generation) is int and generation > 0)
    status = deployment["status"]
    require(type(status.get("observedGeneration")) is int and status["observedGeneration"] == generation)
    counts = (deployment["spec"]["replicas"], status["replicas"],
              status["updatedReplicas"], status["availableReplicas"])
    require(all(type(count) is int and count == 1 for count in counts))
    return metadata["uid"], generation


def verify_completion(evidence, namespace, release):
    target = "the OCC Deployments"
    try:
        items = load(evidence / "after-workloads.json")["items"]
        for component in ("api", "worker"):
            name = f"openclaw-enterprise-{component}"
            target = f"{namespace}/{name}"
            rollout = load(evidence / f"after-{component}-deployment.json")["metadata"]
            require(rollout["namespace"] == namespace and rollout["name"] == name)
            matches = [item for item in items
                       if item.get("kind") == "Deployment" and item.get("apiVersion") == "apps/v1"
                       and item["metadata"]["namespace"] == namespace and item["metadata"]["name"] == name]
            require(len(matches) == 1)
            # Status updates can change resourceVersion. A new UID or generation
            # invalidates the image and configuration checks from this rollout.
            identity = available_deployment(matches[0], component, release)
            require(identity == (rollout["uid"], rollout["generation"]))
    except (OSError, AttributeError, KeyError, TypeError, ValueError):
        sys.exit(f"Cannot confirm the rollout identity and one available replica for {target}. "
                 "Privately save after-workloads.json, after-api-deployment.json and after-worker-deployment.json. "
                 "Reconcile the Deployments before you resume with the same evidence directory.")


def main():
    if len(sys.argv) == 5 and sys.argv[1] == "completion":
        verify_completion(Path(sys.argv[2]), sys.argv[3], sys.argv[4])
        return
    if len(sys.argv) != 8:
        raise ValueError("expected component and deployment evidence")
    component, deployment_path, replicasets_path, pods_path, nodes_path, proof_path, release = sys.argv[1:]
    require(component in ("api", "worker"))
    deployment = load(deployment_path)
    replicasets = load(replicasets_path)["items"]
    pods = load(pods_path)["items"]
    nodes = load(nodes_path)["nodes"]
    proof = load(proof_path)
    uid, generation = available_deployment(deployment, component, release)
    require(len(pods) == 1)
    pod = pods[0]
    pod_metadata = pod["metadata"]
    require(not pod_metadata.get("deletionTimestamp"))
    require(isinstance(pod_metadata.get("uid"), str) and bool(pod_metadata["uid"]))
    require(isinstance(pod_metadata.get("name"), str) and bool(pod_metadata["name"]))
    require(pod["status"].get("phase") == "Running")
    require(any(condition.get("type") == "Ready" and condition.get("status") == "True"
                for condition in pod["status"].get("conditions", [])))
    owner = controller_owner(pod, "ReplicaSet")
    matches = [item for item in replicasets if item["metadata"].get("uid") == owner.get("uid")
               and item["metadata"].get("name") == owner.get("name")]
    require(len(matches) == 1)
    parent = controller_owner(matches[0], "Deployment")
    require(parent.get("uid") == uid and parent.get("name") == deployment["metadata"].get("name"))
    node_name = pod["spec"].get("nodeName")
    require(sum(node.get("name") == node_name and node.get("platform") == proof["controller"]["platform"]
                for node in nodes) == 1)
    controller = check_image(pod, component, proof["controller"])
    broker = check_image(pod, "repository-credentials", proof["broker"]) if component == "worker" else None
    print(json.dumps({"component": component, "deploymentUid": uid,
                      "deploymentGeneration": generation, "replicaSetUid": owner["uid"],
                      "podUid": pod_metadata["uid"], "podName": pod_metadata["name"],
                      "nodeName": node_name, "controller": controller, "broker": broker}, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
        print("deployed controller or broker identity verification failed", file=sys.stderr)
        sys.exit(1)
