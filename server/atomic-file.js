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

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(['EINVAL', 'EPERM', 'EBADF']);

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorCode(err) {
  return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : '';
}

/**
 * @param {string} dir
 * @returns {void}
 */
function fsyncDir(dir) {
  /** @type {number} */
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
  } catch (err) {
    if (UNSUPPORTED_DIR_FSYNC_CODES.has(errorCode(err))) {
      return;
    }
    throw err;
  }
  try {
    fs.fsyncSync(fd);
  } catch (err) {
    if (!UNSUPPORTED_DIR_FSYNC_CODES.has(errorCode(err))) {
      throw err;
    }
  } finally {
    fs.closeSync(fd);
  }
}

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
      fs.fsyncSync(fd);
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
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.gr8r-${randomUUID()}.tmp`);
  writeExclusive(tmp, data, options);
  try {
    if (replace) {
      fs.renameSync(tmp, file);
      fsyncDir(dir);
      return;
    }
    // A hard link publishes the complete file only if the destination doesn't exist.
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(errorCode(err))) {
        throw err;
      }
      fs.rmSync(tmp, { force: true });
      writeExclusive(file, data, options);
    }
    fsyncDir(dir);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Preserve the original atomic publish error if temp cleanup fails.
    }
  }
}
