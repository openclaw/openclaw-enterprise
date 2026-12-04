import test from "node:test";

import { verifyNativeGitAgent } from "../helpers/openshell-credential-service-git-agent.ts";

test(
  "A Dedicated OpenClaw Agent reads a private repository after OpenShell GitHub App renewal and loses Git access on withdrawal",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_CREDENTIAL_SERVICE_GIT_AGENT_RENEWAL_REAL !== "1" &&
      "requires a prepared OpenShell CredentialService Installation and disposable private repositories",
    // Wait through the first GitHub installation token's one-hour lifetime.
    timeout: 2 * 60 * 60_000,
  },
  (t) => verifyNativeGitAgent(t, "openclaw", "renewal"),
);
