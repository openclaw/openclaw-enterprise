{
  "occ": {
    "cluster": $cluster
  },
  "backend": [
    {
      "id": "openshell",
      "type": "openshell",
      "configuration": {
        "endpoint": "https://openshell-gateway.oce-system.svc:8080",
        "rootCertificatePath": "/etc/openclaw/openshell/ca.crt",
        "requestTimeoutMs": 30000,
        "auth": {
          "mode": "mtls",
          "certificatePath": "/etc/openclaw/openshell/tls.crt",
          "privateKeyPath": "/etc/openclaw/openshell/tls.key"
        }
      },
      "drivers": {
        "sandbox": "openshell-sandbox"
      }
    },
    {
      "id": "github-primary",
      "type": "github",
      "configuration": {},
      "drivers": {
        "repo": "repository-credentials"
      }
    }
  ],
  "repository": {
    "id": "repository-credentials",
    "configuration": {
      "sessionDurationSeconds": 600
    }
  },
  "presets": {
    "includeDefaults": true
  },
  "drivers": {
    "plugin": [
      {
        "id": "codex-plugin",
        "configuration": {
          "catalogSource": "hosted"
        }
      }
    ],
    "configuration": {
      "id": "config-kubernetes",
      "configuration": {
        "authentication": {
          "mode": "inCluster"
        }
      }
    },
    "iam": {
      "id": "native-iam",
      "configuration": {}
    },
    "compute": {
      "id": "compute-kubernetes",
      "configuration": {
        "authentication": {
          "mode": "inCluster"
        },
        "images": {
          "gateway": $runtime,
          "agent": $runtime,
          "requireImmutableDigest": true
        },
        "resources": {
          "gateway": {
            "requests": {
              "cpu": "100m",
              "memory": "2560Mi"
            },
            "limits": {
              "cpu": "4",
              "memory": "4Gi"
            }
          },
          "agent": {
            "requests": {
              "cpu": "100m",
              "memory": "768Mi"
            },
            "limits": {
              "cpu": "4",
              "memory": "6Gi"
            }
          },
          "namespace": {
            "quota": {
              "pods": "20"
            },
            "containerDefaults": {
              "requests": {
                "cpu": "100m",
                "memory": "128Mi"
              },
              "limits": {
                "cpu": "4",
                "memory": "2Gi"
              }
            }
          }
        },
        "network": {
          "excludedCidrs": $excludedCidrs,
          "dns": {
            "namespace": "kube-system",
            "podLabels": {
              "k8s-app": "kube-dns"
            }
          },
          "gatewayPort": 8080,
          "gatewayTrustedProxyCidrs": $proxyCidrs,
          "providerHarness": {
            "namespace": "oce-system",
            "podLabels": {
              "app.kubernetes.io/name": "openshell",
              "app.kubernetes.io/instance": "openshell-gateway"
            },
            "address": $openshellIP,
            "port": 8080
          }
        },
        "servicePrincipalCredentials": {
          "mode": "disabled"
        },
        "runtime": {
          "gatewayStorageClassName": $storageClass,
          "nativeOpenClawSessionCapacity": 8,
          "nodeSelector": {
            "oce-role": "agents"
          },
          "gatewayNodeSelector": {
            "oce-role": "control"
          },
          "transportSecretPrefix": "openclaw-agent-transport"
        }
      }
    },
    "secret": {
      "id": "secret-kubernetes",
      "configuration": {
        "authentication": {
          "mode": "inCluster"
        }
      }
    },
    "sandbox": {
      "id": "openshell-sandbox",
      "configuration": {
        "gateway": {},
        "kubernetes": {
          "userNamespaces": false,
          "agentResources": {
            "requests": {
              "cpu": "100m",
              "memory": "768Mi"
            },
            "limits": {
              "cpu": "4",
              "memory": "6Gi"
            }
          },
          "serviceAccount": {
            "mode": "gatewayConfigured"
          },
          "sandboxDataMount": {
            "subPath": "workspace",
            "mountPath": "/sandbox/oce/workspace",
            "readOnly": false
          }
        },
        "policy": {
          "filesystem": { "readWrite": ["/sandbox"] },
          "process": {
            "runAsUser": "10001",
            "runAsGroup": "10001"
          },
          "networkPolicies": [
            {
              "name": "codex-plugin-artifacts",
              "binaries": [
                {
                  "path": "/app/node_modules/openclaw/node_modules/.pnpm/@openai+codex@0.164.0-linux-x64/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex"
                },
                {
                  "path": "/app/node_modules/openclaw/node_modules/.pnpm/@openai+codex@0.164.0-linux-arm64/node_modules/@openai/codex/vendor/aarch64-unknown-linux-musl/bin/codex"
                }
              ],
              "endpoints": [
                {
                  "host": "sdmntprsouthcentralus.oaiusercontent.com",
                  "ports": [
                    443
                  ],
                  "protocol": "rest",
                  "enforcement": "enforce",
                  "access": "read_only"
                },
                {
                  "host": "sdmntprwestcentralus.oaiusercontent.com",
                  "ports": [
                    443
                  ],
                  "protocol": "rest",
                  "enforcement": "enforce",
                  "access": "read_only"
                },
                {
                  "host": "sdmntprcentralus.oaiusercontent.com",
                  "ports": [
                    443
                  ],
                  "protocol": "rest",
                  "enforcement": "enforce",
                  "access": "read_only"
                },
                {
                  "host": "sdmntprwestus.oaiusercontent.com",
                  "ports": [
                    443
                  ],
                  "protocol": "rest",
                  "enforcement": "enforce",
                  "access": "read_only"
                },
                {
                  "host": "sdmntprbrazilsouth.oaiusercontent.com",
                  "ports": [
                    443
                  ],
                  "protocol": "rest",
                  "enforcement": "enforce",
                  "access": "read_only"
                },
                {
                  "host": "sdmntprwestus2.oaiusercontent.com",
                  "ports": [
                    443
                  ],
                  "protocol": "rest",
                  "enforcement": "enforce",
                  "access": "read_only"
                }
              ]
            }
          ]
        }
      }
    },
    "credential_proxy": {
      "id": "openshell-sandbox",
      "implementation": "openshell"
    },
    "token_service": {
      "id": "occ",
      "configuration": {}
    }
  }
}
