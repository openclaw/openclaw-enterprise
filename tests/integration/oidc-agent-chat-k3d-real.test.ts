import test from "node:test";

import { runOidcAgentChatScenario } from "../helpers/native-admin-browser.mjs";
import { requiresNativeAdminRouting } from "../helpers/harness-topology-k3d-real.mjs";

// The parent verifies grant withdrawal and regrant. Its required outcome tests
// share the enrolled users and live Agent through Gateway replacement.
test(
  "OIDC owner creates an Agent and a shared operator chats without administrative access",
  { ...requiresNativeAdminRouting, timeout: 1_200_000 },
  (context) =>
    runOidcAgentChatScenario(context, {
      // A diagnostic --test-name run needs a single top-level result. It
      // executes the same checks inline and cannot satisfy Advisory evidence.
      reportOutcomes: !process.execArgv.some((arg) => /^--test-name-pattern(?:=|$)/.test(arg)),
    }),
);
