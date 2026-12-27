import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function writeExclusive(file, data, mode) {
  const fd = fs.openSync(file, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Preserve the write or close error if cleanup also fails.
    }
    throw err;
  }
}

export function writeFileAtomic(file, data, { mode, replace = true } = {}) {
  const tmp = path.join(path.dirname(file), `.gr8r-${randomUUID()}.tmp`);
  writeExclusive(tmp, data, mode);
  try {
    if (replace) return fs.renameSync(tmp, file);
    // A hard link publishes the complete file only if the destination doesn't exist.
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(err.code)) throw err;
      fs.rmSync(tmp, { force: true });
      writeExclusive(file, data, mode);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
