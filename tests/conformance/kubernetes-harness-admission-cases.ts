import assert from "node:assert/strict";
import type { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  admitLoggingConfiguration,
  type AgentRevision,
  type OpenClawConfigurationDocument,
  type OpenClawConfigurationValue,
  type RevisionHarnessDescriptor,
  type SecretBindings,
} from "../../packages/contracts/src/index.ts";
import { ConfigurationHarnessError } from "../../packages/occ/src/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { tenant } from "../helpers/kubernetes-routed-scenarios.mjs";
import {
  unboundReferenceRefusal,
  unreadableSlackTokenRefusal,
  unsubstitutedFallbackRefusal,
  unsubstitutedReferenceRefusal,
} from "../helpers/refusal-text.mjs";

type AdmissionRevision = Pick<AgentRevision, "harnessAuth" | "configuration"> & {
  readonly harness: RevisionHarnessDescriptor;
};
type AgentRoster = OpenClawConfigurationDocument & {
  readonly defaults?: OpenClawConfigurationDocument;
};
type RosterCase = readonly [roster: AgentRoster, message: string];
type ConfigurationCase = readonly [configuration: OpenClawConfigurationDocument, message: string];

function isConfigurationObject(
  value: OpenClawConfigurationValue | undefined,
): value is OpenClawConfigurationDocument {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function configureRoster(base: OpenClawConfigurationDocument) {
  const baseAgents = base.agents;
  assert.ok(isConfigurationObject(baseAgents));
  const baseDefaults = baseAgents.defaults;
  assert.ok(isConfigurationObject(baseDefaults));
  return ({ defaults, ...agents }: AgentRoster): OpenClawConfigurationDocument => ({
    ...base,
    agents: {
      ...baseAgents,
      ...agents,
      defaults: { ...baseDefaults, ...defaults },
    },
  });
}

export function checkDedicatedRosters(
  driver: KubernetesComputeDriver,
  revision: AdmissionRevision,
) {
  const validateRoster = (
    harness: RevisionHarnessDescriptor,
    configuration: OpenClawConfigurationDocument,
  ) => driver.validateHarnessAuth(harness, revision.harnessAuth, configuration);

  assert.doesNotThrow(() => validateRoster(revision.harness, revision.configuration));
  // A model ID may contain slashes: catalog entry `vendor/model` must satisfy `openai/vendor/model`.
  assert.doesNotThrow(() =>
    validateRoster(
      revision.harness,
      admitLoggingConfiguration(createHarnessConfiguration("openclaw", "vendor/model"), "info"),
    ),
  );
  assert.throws(
    () =>
      validateRoster(revision.harness, {
        ...revision.configuration,
        cloudWorkers: { requiredProfile: "user-selected" },
      }),
    {
      name: "ConfigurationHarnessError",
      message:
        "Configuration setting cloudWorkers.requiredProfile must be unset on Dedicated OpenClaw: Kubernetes Compute owns the dedicated-native profile.",
    },
  );
  // OpenClaw's default Agent (sole entry, or a named session store or system owner) keeps its
  // own workspace, while the Gateway, file transfer and workspace files address main.
  const withAgents = configureRoster(revision.configuration);
  const codexConfiguration = admitLoggingConfiguration(
    createHarnessConfiguration("codex", "gpt-5"),
    "info",
  );
  const codexHarness: RevisionHarnessDescriptor = {
    id: "codex",
    version: "1.0.0",
    mode: "dedicated",
  };
  const withCodexAgents = configureRoster(codexConfiguration);
  // A dedicated Codex Gateway binds only main to its Harness workspace node, so a sole
  // non-main Agent would read and write the Gateway's own empty directory (finding 969).
  for (const [harness, configure, topology] of [
    [revision.harness, withAgents, "Dedicated OpenClaw"],
    [codexHarness, withCodexAgents, "Dedicated Codex"],
  ] as const) {
    // Each refusal names the setting and the rule it breaks (finding 885).
    const ownerRefusal = (owner: "sessionStore" | "systemAgent") =>
      `${topology} serves the main Agent: set agents.defaults.${owner}.agentId to main, or remove it.`;
    const rejectedMainOwners: readonly RosterCase[] = [
      [
        { entries: { helper: { workspace: "/home/node/helper" } } },
        `${topology} serves the main Agent: add agents.entries.main, or rename an entry to main.`,
      ],
      // OpenClaw's schema admits a leading underscore, but it is not a canonical id.
      [
        { ownership: "explicit", entries: { main: {}, _main: {} } },
        `${topology} rejects the Agent ID in agents.entries._main: use up to 64 letters, digits, _ or -, starting with a letter or digit.`,
      ],
      [
        {
          ownership: "explicit",
          entries: { main: {}, helper: {} },
          defaults: { sessionStore: { agentId: "helper" } },
        },
        ownerRefusal("sessionStore"),
      ],
      [
        {
          ownership: "explicit",
          entries: { main: {}, helper: {} },
          defaults: { systemAgent: { agentId: "helper" } },
        },
        ownerRefusal("systemAgent"),
      ],
    ];
    for (const [agents, message] of rejectedMainOwners) {
      assert.throws(
        () => validateRoster(harness, configure(agents)),
        (error) => error instanceof ConfigurationHarnessError && error.message === message,
        `${topology} ${JSON.stringify(agents)}`,
      );
    }
    // main in any case, and padded with spaces, as OpenClaw normalizes it, satisfies every rule.
    const acceptedMainRosters: readonly AgentRoster[] = [
      {
        ownership: "explicit",
        entries: { Main: {}, helper: {} },
        defaults: { sessionStore: { agentId: "MAIN" }, systemAgent: { agentId: " main " } },
      },
      { ownership: "explicit", entries: { Main: {}, helper_2: {}, "re-viewer": {} } },
      { list: [] },
    ];
    for (const agents of acceptedMainRosters) {
      assert.doesNotThrow(
        () => validateRoster(harness, configure(agents)),
        `${topology} ${JSON.stringify(agents)}`,
      );
    }
  }
  // A stored revision re-prepared after this check reports the refusal, not a generic failure.
  let refusal: unknown;
  try {
    validateRoster(revision.harness, withAgents({ entries: { helper: {} } }));
  } catch (error) {
    refusal = error;
  }
  assert.ok(refusal instanceof Error);
  assert.deepEqual(driver.describePrepareRevisionFailure(refusal), {
    code: "KUBERNETES_CONFIGURATION_INVALID",
    stage: "prepare_revision",
    errorClass: "ConfigurationHarnessError",
    message: refusal.message,
  });
  // OpenClaw's config validation rejects retired roster shapes, and its Gateway then exits at
  // startup (EX_CONFIG 78) instead of serving, so admission refuses them up front. Embedded
  // OpenClaw and dedicated Codex run the same Gateway on the admitted document.
  const embeddedHarness: RevisionHarnessDescriptor = { ...revision.harness, mode: "embedded" };
  const topologies = [
    [revision.harness, withAgents],
    [embeddedHarness, withAgents],
    [codexHarness, withCodexAgents],
  ] as const;
  // Each refusal names the setting and the rule that matched.
  const listRefusal =
    "The OpenClaw Gateway rejects agents.list: remove it and configure each Agent under agents.entries, keyed by its Agent ID.";
  const ownershipRefusal =
    'The OpenClaw Gateway accepts only "explicit" for agents.ownership: set it to "explicit", or remove it if agents.entries has at most one entry.';
  const multiRefusal =
    'The OpenClaw Gateway needs agents.ownership "explicit" for more than one agents.entries entry: set it, or keep one entry.';
  const emptyRefusal =
    'The OpenClaw Gateway needs at least one agents.entries entry when agents.ownership is "explicit": add one, or remove agents.ownership.';
  const defaultRefusal = (id: string) =>
    `The OpenClaw Gateway rejects agents.entries.${id}.default: remove it.`;
  const rejectedRosters: readonly RosterCase[] = [
    [{ ownership: "explicit", entries: {} }, emptyRefusal],
    [{ ownership: "explicit" }, emptyRefusal],
    [{ entries: { main: { default: true } } }, defaultRefusal("main")],
    [{ entries: { main: { default: false } } }, defaultRefusal("main")],
    [
      { entries: { main: {}, helper: { default: true, workspace: "/home/node/helper" } } },
      defaultRefusal("helper"),
    ],
    [
      { ownership: "explicit", entries: { main: {}, helper: { default: false } } },
      defaultRefusal("helper"),
    ],
    [{ list: [{ id: "main", default: true }] }, listRefusal],
    [{ list: [], entries: { main: {} } }, listRefusal],
    [{ list: [], ownership: "explicit", entries: { main: {} } }, listRefusal],
    // The Gateway drops an empty list only beside an implicit roster, so this names the list.
    [{ list: [], ownership: "explicit" }, listRefusal],
    [{ entries: { main: {}, helper: {} } }, multiRefusal],
    [{ ownership: "shared", entries: { main: {} } }, ownershipRefusal],
    // With several broken rules, an entry's default marker is named before the ownership.
    [{ ownership: "shared", entries: { main: { default: true } } }, defaultRefusal("main")],
  ];
  const acceptedOpenClawRosters: readonly AgentRoster[] = [
    // OpenClaw reads an empty roster as `{ main: {} }` and drops an empty list beside it.
    { entries: {} },
    { list: [] },
    { list: [], entries: {} },
    { entries: { main: { workspace: "/home/node/main" } } },
    { ownership: "explicit", entries: { Main: {}, helper: { workspace: "/home/node/helper" } } },
    {
      ownership: "explicit",
      entries: { main: {}, helper: {} },
      defaults: { systemAgent: { agentId: "Main" } },
    },
  ];
  for (const agents of acceptedOpenClawRosters) {
    assert.doesNotThrow(
      () => validateRoster(revision.harness, withAgents(agents)),
      JSON.stringify(agents),
    );
  }
  // OpenClaw's schema also rejects these, and its Gateway exits 78 on them.
  const entriesRefusal =
    "The OpenClaw Gateway requires agents.entries to be an object keyed by Agent ID.";
  const entryRefusal = (path: string) => `The OpenClaw Gateway requires ${path} to be an object.`;
  const idRefusal = (path: string) =>
    `The OpenClaw Gateway rejects the Agent ID in ${path}: use up to 64 letters, digits, _ or -, not starting with -.`;
  const duplicateRefusal = (first: string, second: string) =>
    `The OpenClaw Gateway normalizes agents.entries.${first} and agents.entries.${second} to the same Agent ID: rename one.`;
  const malformedRosters: readonly RosterCase[] = [
    [{ entries: null }, entriesRefusal],
    [{ entries: [] }, entriesRefusal],
    [{ entries: "main" }, entriesRefusal],
    [{ entries: { main: null } }, entryRefusal("agents.entries.main")],
    [{ entries: { main: [] } }, entryRefusal("agents.entries.main")],
    [{ entries: { main: false } }, entryRefusal("agents.entries.main")],
    [
      { ownership: "explicit", entries: { main: {}, helper: null } },
      entryRefusal("agents.entries.helper"),
    ],
    [{ entries: { "main!": {} } }, idRefusal('agents.entries["main!"]')],
    // OpenClaw normalizes `main!` to main and may match it first.
    [
      {
        ownership: "explicit",
        entries: { "main!": { workspace: "/home/node/elsewhere" }, main: {} },
      },
      idRefusal('agents.entries["main!"]'),
    ],
    [{ entries: { " main": {} } }, idRefusal('agents.entries[" main"]')],
    [{ entries: { "-main": {} } }, idRefusal("agents.entries.-main")],
    [{ entries: { "a.b": {} } }, idRefusal('agents.entries["a.b"]')],
    [{ entries: { "": {} } }, idRefusal('agents.entries[""]')],
    [{ entries: { ["a".repeat(65)]: {} } }, idRefusal(`agents.entries.${"a".repeat(65)}`)],
    // A submitted key shows control and format characters as ?, quoted.
    [{ entries: { "a\u0000\u202e\u2028b": {} } }, idRefusal('agents.entries["a???b"]')],
    [{ entries: { 'a"b': null } }, entryRefusal('agents.entries["a\\"b"]')],
    [{ ownership: "explicit", entries: { main: {}, Main: {} } }, duplicateRefusal("main", "Main")],
    [
      { ownership: "explicit", entries: { main: {}, helper: {}, HELPER: {} } },
      duplicateRefusal("helper", "HELPER"),
    ],
    // OpenClaw drops trailing dashes from a key that starts with _.
    [{ ownership: "explicit", entries: { _x: {}, "_x-": {} } }, duplicateRefusal("_x", "_x-")],
    [{ ownership: "explicit", entries: { _X: {}, "_x--": {} } }, duplicateRefusal("_X", "_x--")],
  ];
  // A long submitted key shortens the path so the message keeps the 256-character cap.
  const longKey = "k.".repeat(200);
  for (const [harness, configure] of topologies) {
    const configurations: readonly ConfigurationCase[] = [
      ...[...rejectedRosters, ...malformedRosters].map<ConfigurationCase>(([agents, message]) => [
        configure(agents),
        message,
      ]),
      [{ ...configure({}), agents: null }, "The OpenClaw Gateway requires agents to be an object."],
      [{ ...configure({}), agents: [] }, "The OpenClaw Gateway requires agents to be an object."],
    ];
    for (const [configuration, message] of configurations) {
      assert.throws(
        () => validateRoster(harness, configuration),
        (error) => error instanceof ConfigurationHarnessError && error.message === message,
        `${harness.mode} ${harness.id} ${JSON.stringify(configuration.agents)}`,
      );
    }
    assert.throws(
      () => validateRoster(harness, configure({ entries: { [longKey]: {} } })),
      (error) =>
        error instanceof ConfigurationHarnessError &&
        Array.from(error.message).length === 256 &&
        error.message.startsWith(
          'The OpenClaw Gateway rejects the Agent ID in agents.entries["k.k.',
        ) &&
        error.message.endsWith("…: use up to 64 letters, digits, _ or -, not starting with -."),
      `${harness.mode} ${harness.id} long key`,
    );
  }
  // Only dedicated execution serves main; embedded OpenClaw keeps any valid roster and follows
  // its Gateway's sole default Agent for workspace files.
  const embeddedRosters: readonly AgentRoster[] = [
    { entries: { helper: {} } },
    { list: [] },
    { ownership: "explicit", entries: { helper: {}, reviewer: {} } },
    { entries: { _helper: {} } },
    { entries: { "9lives": {} } },
    { entries: { ["a".repeat(64)]: {} } },
    { ownership: "explicit", entries: { Main: {}, helper_2: {}, "re-viewer": {} } },
    { ownership: "explicit", entries: { x: {}, "x-": {}, _x: {}, "_-x": {} } },
  ];
  for (const agents of embeddedRosters) {
    assert.doesNotThrow(
      () => validateRoster(embeddedHarness, withAgents(agents)),
      JSON.stringify(agents),
    );
  }
}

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
  // A Configuration stored before the cutover cannot start another revision with a
  // public Namespace Secret in a Slack credential field.
  assert.throws(
    () =>
      validateChannelAuth(slackConfig, {
        ...appBinding,
        SLACK_BOT_TOKEN: {
          source: {
            kind: "secret",
            namespaceId: tenant.id,
            id: "sec_00000000-0000-4000-8000-000000000002",
          },
        },
      }),
    missingBotBinding,
  );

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
  assert.throws(
    () => validateChannelAuth(slackAccount({ name: "${SLACK_APP_TOKEN}" }), invalidBindings),
    { message: "AgentRevision Secret bindings are invalid." },
  );
}
