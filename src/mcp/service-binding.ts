import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { deadline } from '#src/browser/catalog.ts';
import { CONTROL_REPLY_MS, replyTimeout } from '#src/browser/deadlines.ts';
import { dir } from '#src/profiles/config.ts';
import { type ActionState, FileError } from '#src/profiles/file-contract.ts';
import { ownership } from '#src/runtime/profile-process.ts';
import { assertRunning, type Running, running } from '#src/runtime/runtime.ts';

import type { ControlTransport } from './control-registry.ts';

type ServiceBinding = {
  readonly profileId: string;
  readonly instanceId: string;
  readonly record: Running;
  readonly address: string;
  readonly accessKey: string;
};
function identity(record: Running) {
  return JSON.stringify([
    record.version,
    record.pid,
    record.supervisorStart,
    record.serverPid,
    record.serverStart,
    record.instanceId,
    record.configurationHash,
    record.port,
    record.serverState,
  ]);
}
function assertCurrent(binding: ServiceBinding) {
  assertRunning(binding.profileId);
  const current = running(binding.profileId);
  if (!current || identity(current) !== identity(binding.record)) {
    throw Error(
      'The recorded browser service changed. Release the old handle and acquire fresh control. Do not repeat an uncertain browser action.',
    );
  }
}
async function request(
  binding: ServiceBinding,
  action: string,
  body?: Record<string, unknown>,
) {
  assertCurrent(binding);
  const response = await fetch(`${binding.address}/local-profile/${action}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${binding.accessKey}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    // A browser tool waits for the service deadline of its own arguments. Other control requests keep their own limits.
    signal: AbortSignal.timeout(
      action === 'tool'
        ? replyTimeout(
            deadline(
              String(body?.name),
              (body?.args ?? {}) as Record<string, unknown>,
            ),
          )
        : body
          ? CONTROL_REPLY_MS
          : 5_000,
    ),
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    const detail = result.error as
      | { code?: unknown; message?: unknown; actionState?: ActionState }
      | undefined;
    if (
      action === 'tool' &&
      typeof detail?.code === 'string' &&
      typeof detail?.message === 'string'
    ) {
      throw new FileError(detail.code, detail.message, detail.actionState);
    }
    throw Error(
      String(result.error || `Profile control returned ${response.status}.`),
    );
  }
  return result;
}

export const serviceTransport: ControlTransport<ServiceBinding> = {
  assertCurrent,
  ended(binding) {
    const { serverPid, serverStart } = binding.record;
    if (!serverPid || !serverStart) {
      return false;
    }
    const current = ownership(serverPid, serverStart);
    return current === 'missing' || current === 'different';
  },
  async bind(profileId) {
    assertRunning(profileId);
    const record = running(profileId);
    if (!record?.port || !record.serverPid || !record.serverStart) {
      throw Error(
        `${profileId}: service ownership is unavailable. Run stelz doctor ${profileId}.`,
      );
    }
    const binding = {
      profileId,
      instanceId: '',
      record: Object.freeze({ ...record }),
      address: `http://127.0.0.1:${record.port}`,
      accessKey: readFileSync(
        join(dir(profileId), 'access-key'),
        'utf8',
      ).trim(),
    };
    const status = await request(binding, 'status');
    if (
      status.profileId !== profileId ||
      typeof status.instanceId !== 'string' ||
      !status.instanceId
    ) {
      throw Error(
        'The service identity does not match this profile. Inspect it with stelz doctor.',
      );
    }
    assertCurrent(binding);
    return Object.freeze({ ...binding, instanceId: status.instanceId });
  },
  request,
};
