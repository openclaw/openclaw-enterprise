import { registerConfigurationResendCases } from "./postgres-agent-provisioning-configuration-resend-cases.ts";
import {
  registerConfigurationAndAccountCases,
  registerNameAndSecretCases,
  registerRetainedPlanCase,
  registerRetryCases,
} from "./postgres-agent-provisioning-retry-cases.ts";
import {
  createFixture,
  createProvisioningConfigurationDriver,
  createProvisioningSecrets,
  requestAcceptedProvisioning,
} from "./postgres-agent-provisioning-setup.ts";

registerRetryCases();
registerConfigurationResendCases({
  createFixture,
  createProvisioningConfigurationDriver,
  createProvisioningSecrets,
  requestAcceptedProvisioning,
});
registerNameAndSecretCases();
registerConfigurationAndAccountCases();
registerRetainedPlanCase();
