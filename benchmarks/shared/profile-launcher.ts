type ProfileStatus = { phase?: unknown; instanceId?: unknown };

export function ready<S extends ProfileStatus>(
  status: S,
): status is S & { phase: 'ready'; instanceId: string } {
  return (
    status.phase === 'ready' &&
    typeof status.instanceId === 'string' &&
    !!status.instanceId
  );
}

export function profileLauncher<S extends ProfileStatus>(
  operations: {
    create(id: string): Promise<{ created: boolean; valid: boolean }>;
    start(id: string): Promise<S>;
    stop(id: string): Promise<boolean>;
  },
  signal?: AbortSignal,
) {
  const owned = new Set<string>();
  function assertOwned(id: string) {
    if (!owned.has(id)) {
      throw Error('The benchmark does not own this profile.');
    }
  }
  return {
    owned,
    adopt(id: string) {
      owned.add(id);
    },
    async create(id: string) {
      signal?.throwIfAborted();
      const { created, valid } = await operations.create(id);
      if (created) {
        owned.add(id);
      }
      if (!created || !valid) {
        throw Error('The new benchmark profile has unexpected configuration.');
      }
    },
    async start(id: string) {
      assertOwned(id);
      signal?.throwIfAborted();
      const status = await operations.start(id);
      if (!ready(status)) {
        throw Error('The benchmark browser did not become Ready.');
      }
      return status;
    },
    async stop(id: string) {
      assertOwned(id);
      return operations.stop(id);
    },
  };
}
