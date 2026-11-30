import { dlopen, FFIType, ptr } from 'bun:ffi';

const proc =
  process.platform === 'darwin'
    ? dlopen('/usr/lib/libproc.dylib', {
        proc_pidinfo: {
          args: [
            FFIType.i32,
            FFIType.i32,
            FFIType.u64,
            FFIType.ptr,
            FFIType.i32,
          ],
          returns: FFIType.i32,
        },
      })
    : undefined;

export function readDarwinPidInfo(pid: number, flavor: number, data: Buffer) {
  return (
    proc?.symbols.proc_pidinfo(pid, flavor, 0, ptr(data), data.length) ===
    data.length
  );
}

// The layout of PROC_PIDTBSDINFO comes from Darwin's sys/proc_info.h.
const bsd = Buffer.alloc(136);
export function readDarwinBsdInfo(pid: number) {
  if (!readDarwinPidInfo(pid, 3, bsd)) {
    return;
  }
  return {
    pid: bsd.readUInt32LE(12),
    parent: bsd.readUInt32LE(16),
    uid: bsd.readUInt32LE(20),
    zombie: bsd.readUInt32LE(4) === 5,
    start: `darwin:${bsd.readBigUInt64LE(120)}:${bsd.readBigUInt64LE(128)}`,
  };
}
