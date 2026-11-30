export const workflowIds = [
  'session-restart',
  'long-form',
  'dynamic-tabs',
  'upload',
  'download',
  'shortcut',
  'context-menu',
] as const;

export type WorkflowId = (typeof workflowIds)[number];

export const account = { name: 'bench-user', password: 'synthetic-passphrase' };
export const section = 'Research';
export const longText = Array.from(
  { length: 30 },
  (_, index) =>
    `Entry ${String(index + 1).padStart(2, '0')}: Record the café sample at station ${index + 10}. Keep punctuation, spacing, and line breaks.`,
).join('\n');
export const uploadName = 'benchmark-upload.bin';
export const uploadBytes = Buffer.from([
  0, 0xff, 0x53, 0x74, 0x65, 0x6c, 0x7a, 0x0d, 0x0a,
]);
export const downloadName = 'benchmark-attachment.txt';
export const shortcut = 'Control+Shift+Y';

export type TaskInput = {
  url: string;
  uploadPath: string;
  workspace: string;
};

type Task = {
  prompt: (input: TaskInput, phase?: 1 | 2) => string;
  successCheck: string;
};

const open = (url: string) => `Open ${url} in the startup tab.`;
const lines = (...text: string[]) => text.join('\n');

export const taskCatalog: Record<WorkflowId, Task> = {
  'session-restart': {
    prompt: ({ url }, phase = 1) =>
      phase === 2
        ? lines(
            'The browser restarted after phase one.',
            `Open the protected checkpoint at ${new URL('checkpoint', url)} in the same browser profile.`,
            'Read the checkpoint. Do not sign in again.',
          )
        : lines(
            open(url),
            `Sign in with username ${account.name} and password ${account.password}.`,
            'Click Save session checkpoint on the protected page. Read the confirmation.',
            'Finish phase one. The operator will restart the browser before phase two.',
          ),
    successCheck:
      'Sign in once and save the checkpoint. Read the protected checkpoint after the browser restarts with the original session.',
  },
  'long-form': {
    prompt: ({ url }) =>
      lines(
        open(url),
        `Select ${section} and continue. Enter the full text below into Report.`,
        'Preserve each character and line break. Use instant typing if available.',
        'Review the report. Then confirm it.',
        'Report text begins on the next line.',
        longText,
      ),
    successCheck:
      'Select the section, enter the exact multiline report, and confirm it in that order.',
  },
  'dynamic-tabs': {
    prompt: ({ url }) =>
      lines(
        open(url),
        'Wait for the Delayed action button in the first tab. Click it.',
        'Open the Second page link in a separate tab. Keep the first tab open.',
        'Wait for the Second action button. Click it.',
        'Return to the first tab. Read the changed page. Click Finish in first tab.',
      ),
    successCheck:
      'Complete the delayed actions in two distinct tabs. Submit the finish action from the first tab.',
  },
  upload: {
    prompt: ({ url, uploadPath }) =>
      lines(
        open(url),
        `Attach the file at ${uploadPath} to the file input.`,
        'Use a browser upload tool if available. Submit the form after you attach the file.',
      ),
    successCheck:
      'The form receives the exact sample filename and binary contents.',
  },
  download: {
    prompt: ({ url, workspace }) =>
      lines(
        open(url),
        'Click Download attachment.',
        `Use a browser download tool to read ${downloadName}.`,
        `If a tool needs a save directory, use ${workspace} only.`,
        'Enter the value from the attachment into Attachment value. Submit the form.',
      ),
    successCheck:
      'The server delivers the attachment and receives its unique value in the form.',
  },
  shortcut: {
    prompt: ({ url }) =>
      lines(
        open(url),
        'Focus the Shortcut target. Send the keyboard shortcut as one key combination.',
        `Press ${shortcut}. Read the result on the page.`,
      ),
    successCheck:
      'The focused page control receives the specified key and exact modifiers.',
  },
  'context-menu': {
    prompt: ({ url }) =>
      lines(
        open(url),
        'Right-click the Menu target to open its custom context menu.',
        'Select Approve sample from that menu. Read the result.',
      ),
    successCheck:
      'A right click opens the custom menu, then the page receives the Approve sample action.',
  },
};
