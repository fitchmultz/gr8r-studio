import assert from 'node:assert/strict';
import { isPlainObject } from '../../src/core/domain/base.js';

/** @template T @param {T | null | undefined} value */
export function required(value) {
  assert.ok(value !== undefined && value !== null);
  return value;
}

/** @param {unknown} value */
export function record(value) {
  assert.ok(isPlainObject(value));
  return value;
}

/** @param {unknown} value */
export function rows(value) {
  assert.ok(Array.isArray(value));
  return value.map(record);
}

/** @param {unknown} value */
export function string(value) {
  assert.ok(typeof value === 'string');
  return value;
}

/** @param {unknown} value */
export function numeric(value) {
  assert.ok(typeof value === 'number');
  return value;
}

/** @param {string} source */
export function parse(source) {
  return record(JSON.parse(source));
}
