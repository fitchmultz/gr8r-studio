import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {{
 *   mode?: number | undefined;
 *   finalMode?: number | undefined;
 *   preserveGid?: number | undefined;
 * }} WriteExclusiveOptions
 *
 * @typedef {WriteExclusiveOptions & {
 *   replace?: boolean | undefined;
 * }} AtomicWriteOptions
 */

/**
 * @param {number} fd
 * @param {number} gid
 * @returns {boolean}
 */
function preserveGroup(fd, gid) {
  if (fs.fstatSync(fd).gid === gid) {
    return true;
  }
  try {
    fs.fchownSync(fd, -1, gid);
    return fs.fstatSync(fd).gid === gid;
  } catch {
    return false;
  }
}

/**
 * @param {string} file
 * @param {string | Uint8Array} data
 * @param {WriteExclusiveOptions} options
 * @returns {void}
 */
function writeExclusive(file, data, { mode, finalMode, preserveGid }) {
  const fd = fs.openSync(file, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, data);
      if (finalMode !== undefined) {
        const nextMode = preserveGid !== undefined && !preserveGroup(fd, preserveGid) ? finalMode & 0o700 : finalMode;
        fs.fchmodSync(fd, nextMode);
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

/**
 * @param {string} file
 * @param {string | Uint8Array} data
 * @param {AtomicWriteOptions} [opts]
 * @returns {void}
 */
export function writeFileAtomic(file, data, opts = {}) {
  const { replace = true, ...options } = opts;
  const tmp = path.join(path.dirname(file), `.gr8r-${randomUUID()}.tmp`);
  writeExclusive(tmp, data, options);
  try {
    if (replace) {
      fs.renameSync(tmp, file);
      return;
    }
    // A hard link publishes the complete file only if the destination doesn't exist.
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : '';
      if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(code)) {
        throw err;
      }
      fs.rmSync(tmp, { force: true });
      writeExclusive(file, data, options);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
