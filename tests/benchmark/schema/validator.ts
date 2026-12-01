import { createRequire } from 'node:module';

import type { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';

type Ajv = NonNullable<ConstructorParameters<typeof AjvJsonSchemaValidator>[0]>;

// Resolve the SDK's Ajv in both hoisted and isolated installs.
const sdkRequire = createRequire(
  import.meta.resolve('@modelcontextprotocol/sdk/validation/ajv'),
);
export const Ajv2020 = sdkRequire('ajv/dist/2020.js') as new (
  options?: Partial<Ajv['opts']>,
) => Ajv;
