import type {
  ChannelDirectoryProvider,
  DirectoryKind,
  DirectoryTarget,
} from "./channel-directory.mjs";

const USER_ID = /^[UW][A-Z0-9]{1,31}$/;
const CHANNEL_ID = /^[CG][A-Z0-9]{1,31}$/;

function isSlackId(value: string, kind: DirectoryKind) {
  return (kind === "users" ? USER_ID : CHANNEL_ID).test(value);
}

export function isSlackConfigTarget(value: string, kind: DirectoryKind) {
  const qualified = /^team:(T[A-Z0-9]+):(user|channel):([A-Z][A-Z0-9]+)$/.exec(value);
  if (qualified) {
    return (
      qualified[2] === (kind === "users" ? "user" : "channel") &&
      (kind === "users" ? /^[BUW][A-Z0-9]+$/ : /^[CDG][A-Z0-9]+$/).test(qualified[3]!)
    );
  }
  return kind === "users"
    ? /^(?:(?:user|slack):)?[BUW][A-Z0-9]+$/.test(value) || /^<@[BUW][A-Z0-9]+>$/.test(value)
    : /^(?:channel:)?[CDG][A-Z0-9]+$/.test(value);
}

function directoryTarget(value: string, kind: DirectoryKind): DirectoryTarget | null {
  const qualified = /^team:(T[A-Z0-9]+):(user|channel):([A-Z][A-Z0-9]+)$/i.exec(value);
  if (qualified) {
    const id = qualified[3]!.toUpperCase();
    return qualified[2]!.toLowerCase() === (kind === "users" ? "user" : "channel") &&
      isSlackId(id, kind)
      ? { id, teamId: qualified[1]!.toUpperCase() }
      : null;
  }
  const unqualified =
    kind === "users"
      ? (/^(?:(?:user|slack):)?([UW][A-Z0-9]+)$/i.exec(value) ??
        /^<@([UW][A-Z0-9]+)>$/i.exec(value))
      : /^(?:channel:)?([CG][A-Z0-9]+)$/i.exec(value);
  const id = unqualified?.[1]?.toUpperCase();
  return id && isSlackId(id, kind) ? { id } : null;
}

export const SLACK_DIRECTORY: ChannelDirectoryProvider = {
  id: "slack",
  name: "Slack",
  source: "Slack bot Credential Source",
  setupHint:
    "Select a Slack bot token Credential Source to search by name. You can still paste exact IDs.",
  lookupInputs: "selected Slack bot token Credential Source",
  reasons: {
    CHANNEL_DIRECTORY_CREDENTIALS_REJECTED:
      "The selected Credential Source is not a usable Slack bot token. Check the selected Credential Source.",
    CHANNEL_DIRECTORY_MISSING_SCOPE:
      "The Slack bot token needs users:read for people and channel read scopes for channels.",
    CHANNEL_DIRECTORY_RATE_LIMITED: "Slack rate limited the directory. Try again shortly.",
    CHANNEL_DIRECTORY_UNAVAILABLE: "Slack directory is unavailable. Try again shortly.",
    CHANNEL_DIRECTORY_INVALID_RESPONSE: "Slack returned an unexpected directory response.",
  },
  target: directoryTarget,
  isExactId: isSlackConfigTarget,
  exactQuery(query, kind) {
    // Bare Slack IDs are canonical uppercase; native saved targets may use older casings.
    if (query.length >= 8 && isSlackId(query, kind)) {
      return directoryTarget(query, kind);
    }
    return /^(?:team:|user:|slack:|channel:|<@)/i.test(query) ? directoryTarget(query, kind) : null;
  },
  describe(candidate, kind) {
    if (kind === "channels") {
      return { title: `#${candidate.name}` };
    }
    return candidate.displayName
      ? { title: candidate.displayName, handle: `@${candidate.name}` }
      : { title: `@${candidate.name}` };
  },
};
