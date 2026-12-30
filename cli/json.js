/**
 * Runtime narrowing helpers for untrusted JSON payloads at the HTTP/file I/O boundary.
 */

/**
 * @typedef {Record<string, unknown>} JsonRecord
 */

/**
 * @param {unknown} value
 * @returns {value is JsonRecord}
 */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {JsonRecord}
 */
export function asRecord(value) {
  return isRecord(value) ? value : {};
}

/**
 * @param {unknown} value
 * @returns {JsonRecord[]}
 */
export function asRecords(value) {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/**
 * @param {string} raw
 * @returns {unknown}
 */
export function parseJson(raw) {
  /** @type {unknown} */
  const parsed = JSON.parse(raw);
  return parsed;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @param {string} [fallback]
 * @returns {string}
 */
export function str(record, key, fallback = '') {
  const value = record[key];
  return typeof value === 'string' ? value : fallback;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {string | undefined}
 */
export function optStr(record, key) {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {string}
 */
export function nonEmptyStr(record, key) {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : '';
}

/**
 * @param {JsonRecord} record
 * @param {readonly string[]} keys
 * @param {string} [fallback]
 * @returns {string}
 */
export function firstNonEmptyField(record, keys, fallback = '') {
  for (const key of keys) {
    const value = nonEmptyStr(record, key);
    if (value !== '') {
      return value;
    }
  }
  return fallback;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @param {number} [fallback]
 * @returns {number}
 */
export function num(record, key, fallback = 0) {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {number | undefined}
 */
export function optNum(record, key) {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @param {boolean} [fallback]
 * @returns {boolean}
 */
export function bool(record, key, fallback = false) {
  const value = record[key];
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {JsonRecord}
 */
export function rec(record, key) {
  return asRecord(record[key]);
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {JsonRecord | undefined}
 */
export function optRec(record, key) {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {JsonRecord[]}
 */
export function recs(record, key) {
  return asRecords(record[key]);
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {string[]}
 */
export function strList(record, key) {
  const value = record[key];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(item => typeof item === 'string');
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function displayValue(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

/** @param {unknown} value */
export const singleLine = value => displayValue(value).replace(/[\r\n\t]+/g, ' ');

/**
 * @param {unknown} err
 * @returns {string}
 */
export function errorMessage(err) {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'string') {
    return err;
  }
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return String(err);
  }
  if (isRecord(err) && typeof err['message'] === 'string') {
    return err['message'];
  }
  return String(err);
}

/**
 * @param {unknown} err
 * @returns {string | undefined}
 */
export function errorCode(err) {
  if (isRecord(err) && typeof err['code'] === 'string') {
    return err['code'];
  }
  return;
}

/**
 * @param {unknown} err
 * @returns {number | undefined}
 */
export function errorStatus(err) {
  if (err instanceof Error && 'status' in err && typeof err.status === 'number') {
    return err.status;
  }
  if (isRecord(err) && typeof err['status'] === 'number') {
    return err['status'];
  }
  return;
}

/**
 * @param {unknown} err
 * @returns {unknown}
 */
export function errorPayload(err) {
  if (err instanceof Error && 'payload' in err) {
    return err.payload;
  }
  if (isRecord(err)) {
    return err['payload'];
  }
  return;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function isOutcomeUnknown(err) {
  if (err instanceof Error && 'outcomeUnknown' in err) {
    return err.outcomeUnknown === true;
  }
  if (isRecord(err)) {
    return err['outcomeUnknown'] === true;
  }
  return false;
}
