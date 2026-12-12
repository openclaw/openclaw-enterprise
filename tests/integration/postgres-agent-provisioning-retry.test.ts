import { registerConfigurationResendCases } from "./postgres-agent-provisioning-configuration-resend-cases.ts";
import {
  registerConfigurationAndAccountCases,
  registerNameAndSourceCases,
  registerRetainedPlanCase,
  registerRetryCases,
} from "./postgres-agent-provisioning-retry-cases.ts";
import {
  createFixture,
  createProvisioningConfigurationDriver,
  createModelSource,
  requestAcceptedProvisioning,
} from "./postgres-agent-provisioning-setup.ts";

registerRetryCases();
registerConfigurationResendCases({
  createFixture,
  createProvisioningConfigurationDriver,
  createModelSource,
  requestAcceptedProvisioning,
});
registerNameAndSourceCases();
registerConfigurationAndAccountCases();
registerRetainedPlanCase();
