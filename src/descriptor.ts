import type { ProviderCapabilities } from '@archon/provider-contract';
import {
  PROVIDER_PLUGIN_PROTOCOL,
  providerPluginDescriptorSchema,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin';

export const capabilities: ProviderCapabilities = {
  backgroundWork: 'unobserved',
  sessionResume: false,
  sessionFork: false,
  turnMessages: false,
  mcp: false,
  hooks: false,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: false,
  structuredOutput: 'best-effort',
  requiresAllPropertiesRequired: false,
  envInjection: false,
  costControl: false,
  costReporting: false,
  tokenReporting: true,
  stopReasonReporting: true,
  turnCountReporting: false,
  resolvedModelReporting: false,
  effortControl: false,
  fallbackModel: false,
  sandbox: false,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};

export const descriptor: ProviderPluginDescriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: 'acp',
  displayName: 'ACP coding agents',
  version: '0.1.0',
  capabilities,
  credentials: { kind: 'static', specs: [] },
  configSchema: {
    type: 'object',
    properties: { model: { type: 'string' } },
    additionalProperties: false,
  },
});
