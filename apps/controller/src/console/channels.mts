import { teams } from "./channels/teams.mjs";
import { slack } from "./channels/slack.mjs";
import { renderChannelSection } from "./channels/shared-ui.mjs";

export const CHANNEL_PROVIDERS = [slack, teams];

export function renderChannels(options: Parameters<typeof renderChannelSection>[0]) {
  return renderChannelSection(options, CHANNEL_PROVIDERS);
}
