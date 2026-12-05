import { expect, test } from 'bun:test';

import { agentToolSelection } from './stelz.ts';

test.each([
  [[], 'core'],
  [['file-upload'], 'core,tab_upload'],
  [['file-download'], 'core,tab_download,tab_read_download'],
  [
    ['file-download', 'file-upload'],
    'core,tab_upload,tab_download,tab_read_download',
  ],
] as const)('selects tools for %o', (requires, expected) => {
  expect(agentToolSelection(requires)).toBe(expected);
});
