{
  "fullnameOverride": "openshell-gateway",
  "service": {
    "type": "ClusterIP"
  },
  "serviceAccount": {
    "name": "openshell-gateway"
  },
  "sandboxServiceAccount": {
    "name": "openshell-sandbox"
  },
  "workspaceResources": {
    "enabled": false
  },
  "nodeSelector": {
    "oce-role": "control"
  },
  "podSecurityContext": {
    "seccompProfile": {
      "type": "RuntimeDefault"
    }
  },
  "gateway": {
    "image": {
      "registry": $registry,
      "repository": $repository,
      "digest": "sha256:b8bdb87b1c01ba8d62a9ff1baa33a58479dc6efdbe87474347c356294c56011a",
      "pullPolicy": "IfNotPresent"
    }
  },
  "sandboxRuntime": {
    "image": {
      "registry": $registry,
      "repository": $repository,
      "digest": "sha256:9bb61496904121175ac50d377fe4dcfed6db8a17c3c5a8c0a9e5efc93c764c5e",
      "pullPolicy": "IfNotPresent"
    }
  },
  "supervisor": {
    "image": {
      "registry": $registry,
      "repository": $repository,
      "digest": "sha256:fef5d88fb2470540ef803d9e14f0999eee80aa97b7ab7782f165993a6822aa92",
      "pullPolicy": "IfNotPresent"
    }
  },
  "pkiInitJob": {
    "enabled": true,
    "serverDnsNames": [
      "openshell-gateway.oce-system.svc",
      ("openshell-gateway.oce-system.svc." + $clusterDomain),
      "openshell.localhost",
      "*.openshell.localhost"
    ]
  },
  "server": {
    "sandboxUid": 10001,
    "sandboxGid": 10001,
    "disableTls": false,
    "auth": {
      "allowUnauthenticatedUsers": false
    },
    "tls": {
      "enableMtls": true,
      "certSecretName": "openshell-server-tls",
      "clientTlsSecretName": "openshell-client-tls"
    },
    "sandboxJwt": {
      "signingSecretName": "openshell-jwt-signing-key",
      "gatewayId": "openshell-gateway"
    },
    "workspaceStorageClass": $workspaceStorageClass,
    "extraEnv": [{"name": "OPENSHELL_ENABLE_SANDBOX_UPDATES", "value": "true"}],
    "dataStorageClass": $storageClass,
    "dataStorageSize": "1Gi",
    "drivers": {
      "kubernetes": {
        "allowDriverConfig": false,
        "resourceAdmission": {
          "enabled": false
        },
        "workspaceMode": "managed"
      }
    }
  },
  "gatewayConfig": {
    "openshell.gateway": {
      "enable_gateway_service_routing": true,
      "mutation_admission_limit_per_caller": 5000
    },
    "openshell.drivers.kubernetes": {
      "allowed_pod_labels": [
        "openclaw.dev/*",
        "app.kubernetes.io/name",
        "app.kubernetes.io/managed-by"
      ]
    }
  }
}
