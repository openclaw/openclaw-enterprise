import type { RequestHead } from "../../../apps/controller/src/drivers/repo/access/backend-contracts.ts";
import { createControlledClock } from "./clock.ts";
import { createServiceConfiguration } from "./service-fixture.ts";
import { createPreparedGitFixtureFactory } from "./service-resources.ts";
import { createCredentialService } from "./service.ts";
import type { FixtureOwner } from "./resources.ts";

export async function createGitHubPlanningFixture(
  t: FixtureOwner,
  repository = "fixture/repository",
) {
  const clock = createControlledClock();
  const config = await createServiceConfiguration(t);
  const { factory, sessionInput } = await createPreparedGitFixtureFactory({
    config,
    clock,
    repository,
  });
  const service = createCredentialService({ config, clock, factory });
  t.after(async () => {
    await service.shutdown(1000);
  });
  const { bearer } = service.open(sessionInput(3600));
  function plan(head: RequestHead) {
    const reservation = service.reserve(bearer, head, new AbortController().signal);
    if ("kind" in reservation) {
      return reservation;
    }
    try {
      return service.plan(reservation);
    } finally {
      service.cancel(reservation);
    }
  }
  return { factory, plan };
}
