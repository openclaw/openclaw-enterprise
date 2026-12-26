import { asRecord } from "../../packages/utils/src/index.ts";

export function containsModelCredential(value: unknown, credential: string) {
  const text = JSON.stringify(value) ?? "";
  return text.includes(credential) || text.includes(JSON.stringify(credential).slice(1, -1));
}

// The generated Pod client sets this index only on a Codex notification matching
// the acknowledged thread and turn. A client exception cannot supply that proof.
export async function observeFailedGatewayTurn(
  requestTurn: (options: { observeFailure: true }) => Promise<unknown>,
  credential: string,
) {
  let result;
  try {
    result = asRecord(await requestTurn({ observeFailure: true }));
  } catch (error) {
    const stderr = asRecord(error)?.stderr;
    return typeof stderr === "string" &&
      stderr.includes("Codex accepted turn timed out before terminal")
      ? "accepted turn timed out before terminal"
      : "no turn result";
  }
  if (!result) {
    return "no turn result";
  }
  if (containsModelCredential(result, credential)) {
    return "credential exposed in turn result";
  }
  const observation = asRecord(result.terminalObservation);
  const index = observation?.terminalEventIndex;
  if (
    observation?.lastAcknowledged !== "turn/start" ||
    typeof index !== "number" ||
    !Number.isSafeInteger(index) ||
    !Array.isArray(result.items)
  ) {
    return "missing accepted turn";
  }
  const event = asRecord(result.items[index]);
  const params = asRecord(event?.params);
  const turn = asRecord(params?.turn);
  if (
    event?.method !== "turn/completed" ||
    event.id !== undefined ||
    typeof params?.threadId !== "string" ||
    !params.threadId ||
    typeof turn?.id !== "string" ||
    !turn.id ||
    turn.status !== "failed" ||
    result.status !== "failed"
  ) {
    return "missing failed terminal";
  }
  return "accepted failed turn";
}
