import assert from "node:assert/strict";
import { ConfigurationFailure } from "../../apps/controller/src/drivers/compute/configuration-failure.ts";
import type { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type {
  AgentRevision,
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
  RevisionHarnessDescriptor,
  SecretBindings,
} from "../../packages/contracts/src/index.ts";
import { tenant } from "../helpers/kubernetes-routed-scenarios.mjs";
import {
  unboundReferenceRefusal,
  unreadableSlackTokenRefusal,
  unsubstitutedFallbackRefusal,
  unsubstitutedReferenceRefusal,
} from "../helpers/refusal-text.mjs";

type AdmissionRevision = Pick<AgentRevision, "harnessAuth"> & {
  readonly harness: RevisionHarnessDescriptor;
};

export function checkChannelBindings(driver: KubernetesComputeDriver, revision: AdmissionRevision) {
  const envBinding = (id: string) =>
    ({
      source: { kind: "credential_source", namespaceId: tenant.id, id },
      delivery: { type: "env" },
    }) satisfies SecretBindings[string];
  const secretBindings = Object.freeze({
    SLACK_APP_TOKEN: envBinding("cs_00000000-0000-4000-8000-000000000001"),
    SLACK_BOT_TOKEN: envBinding("cs_00000000-0000-4000-8000-000000000002"),
  });

  const slack = (settings: OpenClawConfigurationDocument) => ({
    agents: { defaults: { model: "codex/gpt-5" } },
    channels: { slack: settings },
  });
  const slackAccount = (account: OpenClawConfigurationDocument) =>
    slack({ accounts: { ops: account } });
  const slackToken = (botToken: OpenClawConfigurationValue) =>
    slack({ appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" }, botToken });
  const slackConfig = slackToken({ source: "env", provider: "default", id: "SLACK_BOT_TOKEN" });
  const appBinding = { SLACK_APP_TOKEN: secretBindings.SLACK_APP_TOKEN };

  const validateChannelAuth = (
    configuration: OpenClawConfigurationDocument,
    bindings: SecretBindings | null,
  ) => driver.validateHarnessAuth(revision.harness, revision.harnessAuth, configuration, bindings);

  const missingBotBinding = {
    name: "ConfigurationHarnessError",
    message: unboundReferenceRefusal("channels.slack.botToken", "SLACK_BOT_TOKEN"),
  };
  assert.throws(
    () => validateChannelAuth(slackConfig, appBinding),
    // A row stored before Configuration save checked it: admission names the setting and the
    // missing binding, as save does.
    missingBotBinding,
  );
  assert.throws(
    () => validateChannelAuth(slackConfig, { SLACK_BOT_TOKEN: secretBindings.SLACK_BOT_TOKEN }),
    {
      name: "ConfigurationHarnessError",
      message: unboundReferenceRefusal("channels.slack.appToken", "SLACK_APP_TOKEN"),
    },
  );
  validateChannelAuth(slackConfig, secretBindings);
  // Agent save passes null bindings: OCC's Configuration save runs the channel binding rule.
  validateChannelAuth(slackConfig, null);
  // A binding name is an own key (an inherited one such as "constructor" binds nothing), and an
  // env SecretRef id that is not a plain name, or is longer than 32 characters, is quoted and
  // shortened, so the message keeps its 256-character cap.
  const unboundId = `constructor ${"x".repeat(300)}`;
  for (const [id, shown] of [
    ["constructor", "constructor"],
    [unboundId, `"constructor ${"x".repeat(19)}…"`],
    ["slack-bot", '"slack-bot"'],
    ["SLACK_BOT_TOKEN_FOR_THE_WORKSPACE_ACCOUNT", '"SLACK_BOT_TOKEN_FOR_THE_WORKSPA…"'],
  ] as const) {
    const values = slackAccount({ botToken: { source: "env", provider: "default", id } });
    validateChannelAuth(values, null);
    assert.throws(
      () => validateChannelAuth(values, {}),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "ConfigurationHarnessError");
        // A long name shortens the setting path to fit the cap.
        assert.match(error.message, /^Configuration setting channels\.slack\.accounts/);
        assert.ok(
          error.message.endsWith(
            ` references ${shown} without a Credential Source binding: bind ${shown} to a Credential Source in secretBindings, or remove the reference.`,
          ),
          error.message,
        );
        assert.ok(error.message.length <= 256, error.message);
        return true;
      },
    );
  }
  // Admission reads a string as the runtime substitutes it (finding 2475): a reference anywhere
  // in the text, or with a `:-fallback`, still needs a binding, since the fallback would replace
  // the unset name. The `$${NAME}` escape is literal text.
  // In a secret-input field such as botToken, a whole `$NAME` is an environment SecretRef too
  // (finding 2476).
  for (const botToken of [
    "xoxb-${SLACK_BOT_TOKEN}",
    "${SLACK_BOT_TOKEN:-}",
    "${SLACK_APP_TOKEN}${SLACK_BOT_TOKEN:-xoxb-fallback}",
    " $SLACK_BOT_TOKEN ",
  ]) {
    assert.throws(
      () => validateChannelAuth(slackToken(botToken), appBinding),
      missingBotBinding,
      botToken,
    );
  }
  for (const botToken of ["xoxb-$${SLACK_BOT_TOKEN}", "$SLACK_APP_TOKEN"]) {
    validateChannelAuth(slackToken(botToken), appBinding);
  }
  // A `${` the runtime does not substitute would reach Slack as written: a secret-input field
  // refuses it whatever the bindings hold (finding 2477). That text may be the token itself, so
  // the message shows it only as a plain `${name}`, or only the name of `${NAME-text}`; the
  // message is also the deployment diagnostic.
  const token = "xoxb-1234567890-0987654321-AbCdEfGhIjKl";
  const tokenForm = unsubstitutedReferenceRefusal("channels.slack.botToken");
  for (const [botToken, message] of [
    ["${slack_bot}", unsubstitutedReferenceRefusal("channels.slack.botToken", "${slack_bot}")],
    [
      "${SLACK_BOT_TOKEN-xoxb-fallback}",
      unsubstitutedFallbackRefusal("channels.slack.botToken", "SLACK_BOT_TOKEN"),
    ],
    [`\${${token}}`, tokenForm],
    [`\${${token}`, tokenForm],
    // An identifier-shaped token: only a lowercase name is shown (finding 2485).
    ["${Zr9kq2LmP4xT7vB1nW3c}", tokenForm],
    ["${Zr9kq2LmP4xT7vB1n1234567890}", tokenForm],
  ] as const) {
    assert.throws(
      () =>
        validateChannelAuth(slackToken(botToken), {
          ...appBinding,
          slack_bot: secretBindings.SLACK_BOT_TOKEN,
          SLACK_BOT_TOKEN: secretBindings.SLACK_BOT_TOKEN,
        }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "ConfigurationHarnessError");
        assert.equal(error.message, message, botToken);
        assert.equal(error.message.includes("1234567890"), false, botToken);
        return true;
      },
    );
  }
  // Named Slack accounts have the same secret-input fields, nested `relay.authToken` included.
  assert.throws(() => validateChannelAuth(slackAccount({ botToken: "$OPS_BOT" }), {}), {
    name: "ConfigurationHarnessError",
    message: unboundReferenceRefusal("channels.slack.accounts.ops.botToken", "OPS_BOT"),
  });
  assert.throws(() => validateChannelAuth(slackAccount({ relay: { authToken: "${relay}" } }), {}), {
    name: "ConfigurationHarnessError",
    message: unsubstitutedReferenceRefusal(
      "channels.slack.accounts.ops.relay.authToken",
      "${relay}",
    ),
  });
  // Admission refuses a Slack token SecretRef the Slack Channel Driver cannot read, as save does
  // (finding 2514).
  assert.throws(
    () =>
      validateChannelAuth(
        slackAccount({ botToken: { source: "file", provider: "default", id: "/run/slack/bot" } }),
        {},
      ),
    {
      name: "ConfigurationHarnessError",
      message: unreadableSlackTokenRefusal("channels.slack.accounts.ops.botToken", "secretRef"),
    },
  );
  // Outside a secret-input field the runtime keeps `$NAME` and other `${` text as written, and a
  // `:-fallback` fills an unset name, so none of them needs a binding.
  for (const name of ["$OPS", "${x}", "${OPS_NAME:-ops}"]) {
    validateChannelAuth(slackAccount({ name }), {});
  }

  // PATH is reserved. Admission checks the whole map only when a channel reads a reference.
  const invalidBindings = { ...secretBindings, PATH: secretBindings.SLACK_APP_TOKEN };
  validateChannelAuth(slackAccount({ name: "ops" }), invalidBindings);
  const referenced = slackAccount({ name: "${SLACK_APP_TOKEN}" });
  validateChannelAuth(referenced, secretBindings);
  assert.throws(
    () => validateChannelAuth(referenced, invalidBindings),
    (error: unknown) =>
      error instanceof ConfigurationFailure &&
      error.message === "AgentRevision Secret bindings are invalid.",
  );
}
