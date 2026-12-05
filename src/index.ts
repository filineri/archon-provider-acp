import { serveProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';
import { AcpProvider } from './provider';

export { descriptor, capabilities } from './descriptor';
export { AcpProvider, createProvider, type AcpProviderOptions } from './provider';
export { parseModel, buildAgentCommand, AGENTS, AGENT_IDS } from './agents';

export const create = (): AcpProvider => new AcpProvider();

if (import.meta.main) {
  await serveProvider({ descriptor, create });
}
