import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function preserveGroup(fd, gid) {
  if (fs.fstatSync(fd).gid === gid) return true;
  try {
    fs.fchownSync(fd, -1, gid);
    return fs.fstatSync(fd).gid === gid;
  } catch {
    return false;
  }
}

function writeExclusive(file, data, { mode, finalMode, preserveGid }) {
  const fd = fs.openSync(file, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, data);
      if (finalMode !== undefined) {
        if (preserveGid !== undefined && !preserveGroup(fd, preserveGid)) finalMode &= ~0o070;
        fs.fchmodSync(fd, finalMode);
      }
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

export function writeFileAtomic(file, data, { replace = true, ...options } = {}) {
  const tmp = path.join(path.dirname(file), `.gr8r-${randomUUID()}.tmp`);
  writeExclusive(tmp, data, options);
  try {
    if (replace) return fs.renameSync(tmp, file);
    // A hard link publishes the complete file only if the destination doesn't exist.
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(err.code)) throw err;
      fs.rmSync(tmp, { force: true });
      writeExclusive(file, data, options);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
