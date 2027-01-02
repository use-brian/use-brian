import {isDeepStrictEqual} from 'node:util';
import {byIdentity} from './history.mjs';

function requireValue(condition, detail) {
  if (!condition) throw new Error('Saved defaults: ' + detail);
}

function identity(value) {
  return (typeof value === 'string' && value.trim().length > 0) || Number.isFinite(value);
}

function fields(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length > 0 && Object.values(value).every(item => item !== undefined);
}

async function capture(read, label) {
  try {
    return structuredClone(await read());
  } catch {
    throw new Error('Saved defaults: ' + label + ' readback failed');
  }
}

// Snapshot expectations before either reader runs. A late refresh must not
// mutate the expected value or validate a choice from a different record.
export async function assertSavedDefaults(options = {}) {
  const {source, readSource, readConsumer, override, consumerId, unchanged} = options;
  const identify = Object.hasOwn(options, 'consumerId');
  if (identify) requireValue(identity(consumerId), 'invalid dependent identity');
  let prior;
  if (unchanged !== undefined) {
    requireValue(Array.isArray(unchanged?.expected) && unchanged.expected.length > 0 &&
      typeof unchanged.read === 'function', 'specify previous records and a reader');
    prior = byIdentity(structuredClone(unchanged.expected), 'prior records', row => row.value);
  }
  requireValue(identity(source?.id) && fields(source.value), 'supply a source identity and named fields');
  if (Object.hasOwn(source, 'version')) requireValue(identity(source.version), 'invalid source version');
  if (override !== undefined) {
    requireValue(fields(override) && Object.keys(override).every(key => Object.hasOwn(source.value, key)),
      'list only explicit edits to observed fields');
  }
  const expected = structuredClone({...source, consumer: {...source.value, ...override}});
  const saved = await capture(readSource, 'source');
  requireValue(saved?.id === expected.id, 'wrong saved record');
  if (Object.hasOwn(expected, 'version')) requireValue(saved.version === expected.version, 'wrong saved version');
  requireValue(isDeepStrictEqual(saved.value, expected.value), 'source differs from the intended save');
  const result = await capture(readConsumer, 'dependent record');
  if (identify) requireValue(result?.id === consumerId, 'wrong dependent record');
  requireValue(result?.sourceId === expected.id, 'dependent record references another source');
  requireValue(isDeepStrictEqual(result.value, expected.consumer), 'stale default or unexpected edit in the dependent record');
  if (prior) {
    const records = await capture(unchanged.read, 'previous records');
    const actual = byIdentity(records, 'previous records', row => row.value);
    requireValue(isDeepStrictEqual(prior, actual), 'changed previously saved records');
  }
}
