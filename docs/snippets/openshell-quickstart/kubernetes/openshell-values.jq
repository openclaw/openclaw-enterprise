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
      "digest": "sha256:ef142dbc8a5dbfdbf16645f66b7e71fac90856649e737f50b8dba8f3e3b6445a",
      "pullPolicy": "IfNotPresent"
    }
  },
  "sandboxRuntime": {
    "image": {
      "registry": $registry,
      "repository": $repository,
      "digest": "sha256:132883ef6eafca662b8774c82b747cb56e2a5376abf2727abb94a8b3e8dd2ccc",
      "pullPolicy": "IfNotPresent"
    }
  },
  "supervisor": {
    "image": {
      "registry": $registry,
      "repository": $repository,
      "digest": "sha256:0ba1ba8146511f1a12c132b80c81de812bcf149db08e6686a69b4c7884f34ea6",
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
