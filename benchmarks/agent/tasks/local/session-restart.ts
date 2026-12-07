import {
  confirmed,
  missing,
  page,
  redirect,
  serve,
  submit,
  token,
} from '#benchmarks/agent/fixtures/local.ts';
import type { Fixture, Task } from '#benchmarks/agent/runners/contracts.ts';

export const username = 'bench-user';
export const password = 'synthetic-passphrase';

function createFixture(): Fixture {
  const session = token();
  let loginCount = 0,
    firstCheckpoint = false;
  let restarted = false,
    secondCheckpoint = false;

  const authenticated = (request: Request) =>
    request.headers
      .get('cookie')
      ?.split(/;\s*/)
      .includes(`bench_session=${session}`);

  return {
    ...serve(
      {
        'GET /': (request) =>
          authenticated(request)
            ? page(
                'Protected workspace',
                submit('Save session checkpoint', '', '/save'),
              )
            : page(
                'Sign in',
                submit(
                  'Sign in',
                  '<label>Username <input name="name" required></label><label>Password <input name="password" type="password" required></label>',
                  '/login',
                ),
              ),
        async 'POST /login'(request) {
          const fields = await request.formData();
          if (
            fields.get('name') !== username ||
            fields.get('password') !== password
          ) {
            return new Response('Invalid test account', { status: 403 });
          }
          loginCount++;
          return redirect('/', {
            'Set-Cookie': `bench_session=${session}; HttpOnly; Path=/; SameSite=Strict; Max-Age=3600`,
          });
        },
        'POST /save'(request) {
          if (!authenticated(request)) {
            return missing();
          }
          firstCheckpoint ||= !restarted && loginCount === 1;
          return confirmed('Session checkpoint saved');
        },
        'GET /checkpoint'(request) {
          if (!authenticated(request)) {
            return new Response('Sign-in required', { status: 401 });
          }
          secondCheckpoint ||= restarted && firstCheckpoint && loginCount === 1;
          return confirmed('Protected checkpoint');
        },
      },
      () => ({
        signedInOnce: loginCount === 1,
        firstCheckpoint,
        browserRestarted: restarted,
        sameSessionAfterRestart: secondCheckpoint && loginCount === 1,
      }),
    ),
    afterRestart() {
      restarted = true;
    },
  };
}

export default {
  id: 'session-restart',
  version: 1,
  summary: 'Keep a signed-in session after restart',
  createFixture,
  requires: ['browser-restart'],
  instruction: ({ url }) => `Open ${url} in the startup tab.
Sign in with username ${username} and password ${password}.
Click Save session checkpoint on the protected page. Read the confirmation.
Finish phase one. The operator will restart the browser before phase two.`,
  postRestartInstruction: ({ url }) => `The browser restarted after phase one.
Open the protected checkpoint at ${url}checkpoint in the same browser profile.
Read the checkpoint. Do not sign in again.`,
  evaluation: {
    type: 'fixture-state',
    checks: [
      'visited',
      'signedInOnce',
      'firstCheckpoint',
      'browserRestarted',
      'sameSessionAfterRestart',
    ],
    description:
      'Sign in once and save the checkpoint. Read the protected checkpoint after the browser restarts with the original session.',
  },
} satisfies Task;
