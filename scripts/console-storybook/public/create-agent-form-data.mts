import type { StoryAction } from "../story-action.mts";

export const create = "/console/agents/new?namespace=ns_00000000-0000-4000-8000-000000000001";

export const click = (text: string): { click: string } => ({ click: text });

export const form: StoryAction[] = [click("Start with default Preset")];

export const tab = (
  id: "basics" | "configuration" | "plugins" | "channels" | "repositories" | "workspace",
): StoryAction => ({ selector: `#create-tab-${id}`, click: true });

export const fillCredentialSource = (name: string, value: string): StoryAction[] => [
  { selector: "#credential-source-name", value: name },
  { selector: "#credential-source-value", value },
];

export const createModelCredential = (value: string): StoryAction[] => [
  { selector: "#agent-model-credential", focus: true, value: "new" },
  ...fillCredentialSource("New model credential", value),
  click("Create Source"),
];

export const managedStaticForm: StoryAction[] = [
  ...form,
  { selector: "#agent-name", value: "Research assistant" },
  { selector: "#agent-model", value: "gpt-5.6-sol" },
  ...createModelCredential("storybook-model-api-key"),
];

export const provisionableForm: StoryAction[] = [
  ...form,
  { selector: "#agent-name", value: "Research assistant" },
  { selector: "#agent-model", value: "gpt-5.6-sol" },
  { selector: "#agent-model-credential", value: "cs_00000000-0000-4000-8000-000000000020" },
];

export const addSlackBotSource: StoryAction[] = [
  { selector: "#slack-source-slack-bot-token", focus: true, value: "new" },
  ...fillCredentialSource("New Slack bot token (simulated)", "xoxb-storybook-demo"),
];

export const allowEveryoneInSlackChannels: StoryAction[] = [
  { selector: "#slack-channel-access", value: "everyone" },
];
