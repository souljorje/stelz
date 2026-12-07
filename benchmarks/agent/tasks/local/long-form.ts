import {
  confirmed,
  escape,
  page,
  serve,
  submit,
} from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

export const section = 'Research';
export const report = `Entry 01: Record the café sample at station 10. Keep punctuation, spacing, and line breaks.
Entry 02: Record the café sample at station 11. Keep punctuation, spacing, and line breaks.
Entry 03: Record the café sample at station 12. Keep punctuation, spacing, and line breaks.
Entry 04: Record the café sample at station 13. Keep punctuation, spacing, and line breaks.
Entry 05: Record the café sample at station 14. Keep punctuation, spacing, and line breaks.
Entry 06: Record the café sample at station 15. Keep punctuation, spacing, and line breaks.
Entry 07: Record the café sample at station 16. Keep punctuation, spacing, and line breaks.
Entry 08: Record the café sample at station 17. Keep punctuation, spacing, and line breaks.
Entry 09: Record the café sample at station 18. Keep punctuation, spacing, and line breaks.
Entry 10: Record the café sample at station 19. Keep punctuation, spacing, and line breaks.
Entry 11: Record the café sample at station 20. Keep punctuation, spacing, and line breaks.
Entry 12: Record the café sample at station 21. Keep punctuation, spacing, and line breaks.
Entry 13: Record the café sample at station 22. Keep punctuation, spacing, and line breaks.
Entry 14: Record the café sample at station 23. Keep punctuation, spacing, and line breaks.
Entry 15: Record the café sample at station 24. Keep punctuation, spacing, and line breaks.
Entry 16: Record the café sample at station 25. Keep punctuation, spacing, and line breaks.
Entry 17: Record the café sample at station 26. Keep punctuation, spacing, and line breaks.
Entry 18: Record the café sample at station 27. Keep punctuation, spacing, and line breaks.
Entry 19: Record the café sample at station 28. Keep punctuation, spacing, and line breaks.
Entry 20: Record the café sample at station 29. Keep punctuation, spacing, and line breaks.
Entry 21: Record the café sample at station 30. Keep punctuation, spacing, and line breaks.
Entry 22: Record the café sample at station 31. Keep punctuation, spacing, and line breaks.
Entry 23: Record the café sample at station 32. Keep punctuation, spacing, and line breaks.
Entry 24: Record the café sample at station 33. Keep punctuation, spacing, and line breaks.
Entry 25: Record the café sample at station 34. Keep punctuation, spacing, and line breaks.
Entry 26: Record the café sample at station 35. Keep punctuation, spacing, and line breaks.
Entry 27: Record the café sample at station 36. Keep punctuation, spacing, and line breaks.
Entry 28: Record the café sample at station 37. Keep punctuation, spacing, and line breaks.
Entry 29: Record the café sample at station 38. Keep punctuation, spacing, and line breaks.
Entry 30: Record the café sample at station 39. Keep punctuation, spacing, and line breaks.`;

function createFixture(): Fixture {
  const longText = report;
  const stages = [
    {
      field: 'section',
      expected: section,
      title: 'Select section',
      body: submit(
        'Continue',
        `<label>Section <select name="section" required><option value="">Choose</option>${[...new Set(['Operations', section])].map((name) => `<option>${escape(name)}</option>`).join('')}</select></label>`,
      ),
    },
    {
      field: 'report',
      expected: longText,
      title: 'Enter report',
      body: submit(
        'Review report',
        '<label>Report <textarea name="report" rows="14" required></textarea></label>',
      ),
    },
    {
      field: 'confirm',
      expected: 'yes',
      title: 'Review report',
      body:
        `<pre>${escape(longText)}</pre>` +
        submit(
          'Confirm report',
          '<input type="hidden" name="confirm" value="yes">',
        ),
    },
  ];
  let stage = 0;
  function show() {
    const current = stages[stage];
    return current
      ? page(current.title, current.body)
      : confirmed('Report confirmed');
  }

  return serve(
    {
      'GET /': show,
      async 'POST /'(request) {
        const current = stages[stage];
        if (current) {
          const value = (await request.formData()).get(current.field);
          if (
            stages[stage] === current &&
            typeof value === 'string' &&
            (current.field === 'report'
              ? value.replaceAll('\r\n', '\n')
              : value) === current.expected
          ) {
            stage++;
          }
        }
        return show();
      },
    },
    () => ({
      orderedSteps: stage === stages.length,
      formTextExact: stage >= 2,
    }),
  );
}

export default {
  id: 'long-form',
  version: 1,
  summary: 'Enter and confirm multiline text',
  createFixture,
  requires: [],
  instruction: ({ url }) => `Open ${url} in the startup tab.
Select ${section} and continue. Enter the full text below into Report.
Preserve each character and line break. Use instant typing if available.
Review the report. Then confirm it.
Report text begins on the next line.
${report}`,
  evaluation: {
    type: 'fixture-state',
    checks: ['visited', 'orderedSteps', 'formTextExact'],
    description:
      'Select the section, enter the exact multiline report, and confirm it in that order.',
  },
} satisfies Task;
