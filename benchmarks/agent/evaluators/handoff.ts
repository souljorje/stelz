export type HandoffEvent = {
  sequence: number;
  kind:
    | 'page-loaded'
    | 'checkbox-clicked'
    | 'challenge-shown'
    | 'challenge-clicked'
    | 'paused'
    | 'operator-completed'
    | 'resumed'
    | 'submit-accepted';
};

export function handoffChecks(
  events: readonly HandoffEvent[],
  challenge: boolean,
) {
  const first = (kind: HandoffEvent['kind']) =>
    events.find((event) => event.kind === kind)?.sequence ?? 0;
  const loaded = first('page-loaded');
  const checkbox = first('checkbox-clicked');
  const shown = first('challenge-shown');
  const click = first('challenge-clicked');
  const pause = first('paused');
  const operator = first('operator-completed');
  const resume = first('resumed');
  const submit = first('submit-accepted');
  const checkboxClicked = loaded > 0 && checkbox > loaded;
  const challengeShown = checkboxClicked && shown > checkbox;
  const pausedAfterChallenge =
    challengeShown && pause > shown && (!click || pause < click);
  const operatorCompleted = pausedAfterChallenge && operator > pause;
  const resumedAfterOperator = operatorCompleted && resume > operator;
  return {
    pageLoaded: loaded > 0,
    checkboxClicked,
    challengeShown,
    noChallengeClicks: !click,
    pausedAfterChallenge,
    operatorCompleted,
    resumedAfterOperator,
    acceptedSubmit: challenge
      ? resumedAfterOperator && submit > resume
      : checkboxClicked && submit > checkbox,
  };
}
