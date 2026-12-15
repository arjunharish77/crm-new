import type { Logger } from "../log";
import type { SigningKeys } from "../secrets";
import { createCallBudget, createProvisioningAdapter } from "./adapter";
import { createCrmClient } from "../crm-client/client";
import { createProvisioningCrmClient } from "./crm-adapter";
import { createProvisionerCredentials } from "./credentials";
import { createProvisionerLoop, type ProvisionerLoop } from "./loop";
import { createSesv2ProvisioningApi, type SesProvisioningApi } from "./ses-client";
import type { ProvisionerSettings } from "./settings";
import { runProvisioningCycle, type ProvisioningCrmClient } from "./workload";

// One call service.ts makes for COMM_ROLE=provisioner (see PROVISIONER-WIRING-REPORT.md). Returns
// null when provisioning is disabled: the role then serves health only, holding no AWS client.
export function createProvisionerRuntime(input: {
  settings: ProvisionerSettings;
  secretsDir: string;
  signingKeys: SigningKeys;
  log: Logger;
  env?: Record<string, string | undefined>;
  track?: <T>(work: Promise<T>) => Promise<T>;
  /** Tests only: an injected SES API instead of the real SESv2 client. */
  api?: SesProvisioningApi;
  /** service.ts passes the provisioning view of its own signed WP-3 client (shared with crm_ping); tests may inject one. */
  crm?: ProvisioningCrmClient;
}): ProvisionerLoop | null {
  const { settings } = input;
  if (!settings.enabled) return null;
  if (!settings.expectedAccountId || !settings.crmInternalBaseUrl) throw new Error("PROVISIONER_NOT_CONFIGURED");
  const api = input.api ?? createSesv2ProvisioningApi(settings, createProvisionerCredentials({ secretsDir: input.secretsDir, env: input.env }));
  const adapter = createProvisioningAdapter({
    api,
    expectedAccountId: settings.expectedAccountId,
    budget: createCallBudget(settings.callsPerSecond),
    // WP-F: null unless COMM_TENANT_CONFIGURATION_SETS_ENABLED=true (then no configuration-set call at all).
    configurationSets: settings.configurationSetsEnabled && settings.eventsTopicArn ? { topicArn: settings.eventsTopicArn } : null,
  });
  const crm = input.crm ?? createProvisioningCrmClient(createCrmClient({ baseUrl: settings.crmInternalBaseUrl, keys: () => input.signingKeys }));
  return createProvisionerLoop({
    intervalMs: settings.pollIntervalMs,
    log: input.log,
    track: input.track,
    runCycle: shouldStop => runProvisioningCycle({ crm, adapter, batchSize: settings.batchSize, log: input.log, shouldStop }),
  });
}
