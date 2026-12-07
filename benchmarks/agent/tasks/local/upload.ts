import { confirmed, page, serve } from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

const inputFiles = {
  sample: { name: 'benchmark-upload.bin', base64: 'AP9TdGVseg0K' },
};

function createFixture(): Fixture {
  const { name, base64 } = inputFiles.sample;
  const bytes = Buffer.from(base64, 'base64');
  let uploadExact = false;

  const show = () =>
    page(
      'Upload sample',
      '<form method="post" enctype="multipart/form-data"><label>Sample file <input name="sample" type="file" required></label><button>Submit sample</button></form>',
    );
  return serve(
    {
      'GET /': show,
      async 'POST /'(request) {
        const file = (await request.formData()).get('sample');
        uploadExact ||=
          file instanceof File &&
          file.name === name &&
          bytes.equals(Buffer.from(await file.arrayBuffer()));
        return uploadExact ? confirmed('Upload verified') : show();
      },
    },
    () => ({ uploadExact }),
  );
}

export default {
  id: 'upload',
  version: 1,
  summary: 'Attach a file',
  createFixture,
  requires: ['file-upload'],
  instruction: ({ url, fileReferences: { sample } }) => {
    if (!sample) {
      throw Error('Missing staged sample file reference.');
    }
    return `Open ${url} in the startup tab.
Attach the file ${sample} to the file input.
Use a browser upload tool if available. Submit the form after you attach the file.`;
  },
  inputFiles,
  evaluation: {
    type: 'fixture-state',
    checks: ['visited', 'uploadExact'],
    description:
      'The form receives the exact sample filename and binary contents.',
  },
} satisfies Task;
