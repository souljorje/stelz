import {
  confirmed,
  page,
  serve,
  submit,
  token,
} from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

export const downloadName = 'benchmark-attachment.txt';

function createFixture(): Fixture {
  const attachment = token();
  let attachmentServed = false,
    attachmentMatched = false;

  const show = () =>
    page(
      'Read attachment',
      '<a href="/attachment" download>Download attachment</a>' +
        submit(
          'Check attachment value',
          '<label>Attachment value <input name="value" required></label>',
        ),
    );
  return serve(
    {
      'GET /': show,
      'GET /attachment'() {
        attachmentServed = true;
        return new Response(attachment + '\n', {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${downloadName}"`,
            'Cache-Control': 'no-store',
          },
        });
      },
      async 'POST /'(request) {
        const fields = await request.formData();
        attachmentMatched ||=
          attachmentServed && fields.get('value') === attachment;
        return attachmentMatched
          ? confirmed('Attachment value verified')
          : show();
      },
    },
    () => ({ attachmentServed, attachmentMatched }),
  );
}

export default {
  id: 'download',
  version: 1,
  summary: 'Read a downloaded file',
  createFixture,
  requires: ['file-download'],
  instruction: ({ url }) => `Open ${url} in the startup tab.
Use a browser download tool on Download attachment to read ${downloadName}.
Enter the value from the attachment into Attachment value. Submit the form.`,
  evaluation: {
    type: 'fixture-state',
    checks: ['visited', 'attachmentServed', 'attachmentMatched'],
    description:
      'The server delivers the attachment and receives its unique value in the form.',
  },
} satisfies Task;
