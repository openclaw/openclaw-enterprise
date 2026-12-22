import { randomUUID } from "node:crypto";

import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import type { OpenClawController, PlatformStateStore } from "../../packages/occ/src/index.ts";

const owners = new WeakMap<OpenClawController, OCCTokenServiceDriver>();

/** Model and Configuration enrollment share one owner and the selected Secret Driver. */
export async function ensureStaticTokenService(
  controller: OpenClawController,
  state: PlatformStateStore,
  storeIdentity: string = randomUUID(),
) {
  const installed = owners.get(controller);
  if (installed) {
    return installed;
  }
  const id = "fixture-tokens";
  const instance = await controller.activateTokenServiceInstance(id, storeIdentity);
  const owner = new OCCTokenServiceDriver(
    id,
    controller.installation.id,
    controller.selectedDriver("secret"),
    instance,
    state,
  );
  controller.registerDriver(owner);
  controller.selectDriver("token_service", id);
  owners.set(controller, owner);
  return owner;
}
