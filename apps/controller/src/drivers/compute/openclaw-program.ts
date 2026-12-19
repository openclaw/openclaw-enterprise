import type { RevisionHarnessDescriptor } from "@openclaw-enterprise/contracts";
import { match } from "ts-pattern";

export type OpenClawProgram = "gateway" | "native-worker" | "codex-app-server" | "pi-acp";

export function openClawProgram(
  harness: Pick<RevisionHarnessDescriptor, "id" | "mode">,
): OpenClawProgram | undefined {
  return match(harness)
    .returnType<OpenClawProgram | undefined>()
    .with({ id: "openclaw", mode: "embedded" }, () => "gateway")
    .with({ id: "openclaw", mode: "dedicated" }, () => "native-worker")
    .with({ id: "codex", mode: "dedicated" }, () => "codex-app-server")
    .with({ id: "pi", mode: "dedicated" }, () => "pi-acp")
    .otherwise(() => undefined);
}
