import type { CredentialSourceType } from "@openclaw-enterprise/contracts";
import type { StoryAction } from "../story-action.mts";

export const create = "/console/agents/new?namespace=ns_00000000-0000-4000-8000-000000000001";

export const click = (text: string): { click: string } => ({ click: text });

// A form filled from the default Preset: choose it in Preset on Basics, then Use Preset.
export const form: StoryAction[] = [
  { selector: "#agent-preset", value: "pre_default_codex" },
  click("Use Preset"),
];

export const tab = (
  id: "basics" | "configuration" | "plugins" | "channels" | "repositories" | "workspace",
): StoryAction => ({ selector: `#create-tab-${id}`, click: true });

export const createModelSecret = (value: string): StoryAction[] => [
  { selector: "#provider-credential-secret", value: "__openclaw_create_secret__" },
  { selector: "#create-provider-credential-secret-value", value },
  click("Create Secret"),
];

export const managedStaticForm: StoryAction[] = [
  ...form,
  { selector: "#agent-name", value: "Research assistant" },
  { selector: "#agent-model", value: "gpt-5.6-sol" },
  { selector: "#agent-model-credential", value: "new" },
  { selector: "#provider-api-key", value: "storybook-model-api-key" },
];

// Guided provisioning still supports Namespace Secret authentication.
export const provisionableForm: StoryAction[] = [
  ...form,
  { selector: "#agent-name", value: "Research assistant" },
  { selector: "#agent-model", value: "gpt-5.6-sol" },
  { selector: "#provider-credential-secret", value: "sec_demo_model" },
];

export const modelCredentialSourceTypes: CredentialSourceType[] = [
  {
    type: "openai",
    config: [
      {
        name: "authorized_base_url",
        required: false,
        description:
          "Immutable destination authorization. Must match the revision destination; omission authorizes only the default OpenAI endpoint.",
      },
    ],
    secrets: [{ name: "api_key", required: true }],
    rotation: "none",
    harnessAuth: { modelProvider: "openai", loginMode: "api_key" },
  },
];

export const presetSecretsPath = "/namespaces/ns_00000000-0000-4000-8000-000000000001/secrets";

export const addSlackBotSource: StoryAction[] = [
  { selector: "#slack-source-slack-bot-token", value: "new" },
  { selector: "#slack-source-slack-bot-token-name", value: "New Slack bot token (simulated)" },
  { selector: "#slack-source-slack-bot-token-value", value: "xoxb-storybook-demo" },
];

export const allowEveryoneInSlackChannels: StoryAction[] = [
  { selector: "#slack-channel-access", value: "everyone" },
];
