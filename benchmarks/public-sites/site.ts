export type Verdict =
  'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'UNSUPPORTED' | 'ERROR';

export type Assessment = {
  verdict: Verdict;
  reason: string;
  details?: Record<string, string>;
  warnings?: string[];
  score?: number;
  tokenIssued?: boolean;
  success?: boolean;
  actionMatch?: boolean;
};

type Target = { role: string; name: string };

export type Step =
  | { click: Target }
  | { scroll: { direction: 'up' | 'down' | 'left' | 'right'; amount?: number } }
  | { waitFor: Target | { text: string }; optional?: true; timeoutMs?: number };

export type Reading =
  | string
  | number
  | boolean
  | null
  | readonly Reading[]
  | {
      readonly [field: string]: Reading;
    };

type Site<Id extends string, R extends Reading> = {
  id: Id;
  name: string;
  checks: string;
  url: string;
  privateEvidence?: true;
  steps?: readonly Step[];
  mode: 'once' | 'poll';
  read: () => R;
  verdict: (reading: NoInfer<R>) => Assessment;
  examples: readonly (readonly [
    input: NoInfer<R>,
    verdict: Verdict,
    reasonContains?: string,
    fields?: Partial<Assessment>,
  ])[];
};

export function site<const Id extends string, R extends Reading>(
  definition: Site<Id, R>,
): Site<Id, R> {
  return definition;
}

export const pass = (reason: string): Assessment => ({
  verdict: 'PASS',
  reason,
});
export const fail = (reason: string): Assessment => ({
  verdict: 'FAIL',
  reason,
});
export const pending = (reason: string): Assessment => ({
  verdict: 'INCONCLUSIVE',
  reason,
});

export function scoreVerdict({
  score,
  tokenIssued,
}: {
  score: number | null;
  tokenIssued?: boolean;
}): Assessment {
  const assessment =
    score !== null && Number.isFinite(score)
      ? { ...pass('The demo published a numeric score.'), score }
      : pending('The demo published no numeric score.');
  return tokenIssued === undefined
    ? assessment
    : { ...assessment, tokenIssued };
}

export const readExpression = (read: () => Reading) =>
  '(' + read.toString() + ')()';
