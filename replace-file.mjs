import { randomUUID } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";

export function replaceFile(path, bytes) {
  const staged = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(staged, "wx", 0o600);
  try {
    try { writeFileSync(fd, bytes); }
    finally { closeSync(fd); }
    for (let i = 0; ; i++) {
      try { renameSync(staged, path); return; }
      catch (error) {
        if (process.platform !== "win32" || i === 4 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (i + 1));
      }
    }
  } catch (error) {
    try { rmSync(staged); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "File replacement and temporary-file cleanup failed"); }
    throw error;
  }
}
