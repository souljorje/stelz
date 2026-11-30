import { loadContracts } from '../mcp/contracts.ts';
import { serviceTransport } from '../mcp/service-binding.ts';
import { HOME_DIR, settings } from '../profiles/config.ts';
import { createLink, type Link } from './client.ts';

export async function connectLocal(label: string): Promise<Link> {
  settings(); // Fails with "Run stelz setup first." when the service directory has no catalog.
  return createLink({
    defs: (await loadContracts()).TOOL_DEFS,
    transport: serviceTransport,
    home: HOME_DIR,
    label,
  });
}
