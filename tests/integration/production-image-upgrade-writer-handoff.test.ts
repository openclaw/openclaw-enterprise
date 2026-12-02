import { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { createRecoveryFixture } from "../helpers/production-upgrade-recovery-fixture.ts";
import { createRecoveryTools } from "../helpers/production-upgrade-recovery-tools.ts";
import { registerWriterHandoffCases } from "./production-upgrade-writer-handoff-cases.ts";

// Every case owns its command server, state, and evidence directory. Three sibling
// cases can overlap while the existing nested groups keep their own limits.
await describe("production image upgrade writer handoff", { concurrency: 3 }, async () => {
  const repository = fileURLToPath(new URL("../..", import.meta.url));
  const tools = await createRecoveryTools(repository);
  const fixture = createRecoveryFixture(tools);

  registerWriterHandoffCases({ fixture, realHelm: tools.realHelm, repository });
});
