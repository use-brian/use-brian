import {isDeepStrictEqual} from 'node:util';

const prefix = 'Persisted effects';

function isIdentity(value) {
  return (typeof value === 'string' && value.trim().length > 0) || Number.isFinite(value);
}

export function byIdentity(rows, label, readback) {
  if (!Array.isArray(rows)) throw new Error(`${prefix}: ${label} must be an array`);
  const values = new Map();
  for (const row of rows) {
    if (!row || !isIdentity(row.id) || values.has(row.id) || row.value === undefined) {
      throw new Error(`${prefix}: ${label} need unique identities and observed values`);
    }
    values.set(row.id, readback(row));
  }
  return values;
}

async function readEffects(read, phase) {
  let snapshot;
  try {
    snapshot = structuredClone(await read());
  } catch {
    throw new Error(`${prefix}: ${phase} readback failed`);
  }
  const records = byIdentity(snapshot?.records, `${phase} records`, row => row.value);
  const history = byIdentity(snapshot?.history, `${phase} history entries`, row => {
    if (!records.has(row.recordId)) {
      throw new Error(`${prefix}: ${phase} history refers to a record outside the readback`);
    }
    return {recordId: row.recordId, value: row.value};
  });
  return {records, history};
}

function assertUnchanged(previous, actual, phase) {
  if (!isDeepStrictEqual(previous.records, actual.records)) {
    throw new Error(`${prefix}: ${phase} changed persisted records`);
  }
  if (!isDeepStrictEqual(previous.history, actual.history)) {
    throw new Error(`${prefix}: ${phase} changed persisted history`);
  }
}

function assertCommitted(before, actual, target, append, phase) {
  if (!actual.records.has(target.id) ||
      !isDeepStrictEqual(actual.records.get(target.id), target.value)) {
    throw new Error(`${prefix}: ${phase} target record does not have the expected value`);
  }
  const expectedRecords = new Map(before.records).set(target.id, target.value);
  if (!isDeepStrictEqual(actual.records, expectedRecords)) {
    throw new Error(`${prefix}: ${phase} unrelated records changed`);
  }
  for (const [id, entry] of before.history) {
    if (!isDeepStrictEqual(actual.history.get(id), entry)) {
      throw new Error(`${prefix}: ${phase} a prior history entry was changed or removed`);
    }
  }
  const additions = [...actual.history].filter(([id]) => !before.history.has(id)).map(([, entry]) => entry);
  if (additions.length !== append.length) {
    throw new Error(`${prefix}: ${phase} expected ${append.length} new history entries, observed ${additions.length}`);
  }
  for (const expected of append) {
    const match = additions.findIndex(entry => isDeepStrictEqual(entry, expected));
    if (match < 0) {
      throw new Error(`${prefix}: ${phase} a new history entry has an unexpected record or value`);
    }
    additions.splice(match, 1);
  }
}

async function perform(action, phase) {
  try {
    await action();
  } catch {
    throw new Error(`${prefix}: ${phase} failed`);
  }
}

/**
 * Read fresh authoritative records and history in a bounded synthetic fixture.
 * Project caller-owned business values and keep actual stable row identities.
 * Submit and recover wait for the intended browser states. A controlled lost
 * response declares whether the operation has already committed at that point.
 */
export async function assertPersistedEffects({read, target, append, submit, outcome = {kind: 'confirmed'}} = {}) {
  if (typeof read !== 'function' || typeof submit !== 'function' ||
      !isIdentity(target?.id) || target.value === undefined ||
      !Array.isArray(append) || !append.length ||
      !Array.from(append).every(entry => isIdentity(entry?.recordId) && entry.value !== undefined)) {
    throw new Error(`${prefix}: provide a target value, expected history additions and readback and submit functions`);
  }
  if (!['confirmed', 'rejected', 'uncertain'].includes(outcome?.kind) ||
      (outcome.kind === 'confirmed' ? outcome.recover !== undefined : typeof outcome.recover !== 'function') ||
      (outcome.kind === 'uncertain' && !['committed', 'unapplied'].includes(outcome.intermediate))) {
    throw new Error(`${prefix}: declare a valid outcome and recovery path`);
  }
  let expected;
  try {
    expected = structuredClone({
      target: {id: target.id, value: target.value},
      append: append.map(({recordId, value}) => ({recordId, value})),
    });
  } catch {
    throw new Error(`${prefix}: expected record and history values must be comparable`);
  }

  const {kind, intermediate, recover} = outcome;
  const before = await readEffects(read, 'before submission');
  if (!before.records.has(expected.target.id) ||
      expected.append.some(entry => !before.records.has(entry.recordId))) {
    throw new Error(`${prefix}: target and expected history owners must exist before submission`);
  }
  await perform(submit, 'submission');

  if (kind === 'confirmed') {
    const actual = await readEffects(read, 'after confirmation');
    assertCommitted(before, actual, expected.target, expected.append, 'confirmation');
    return;
  }

  const phase = kind === 'rejected' ? 'confirmed rejection' : 'uncertain outcome';
  const unsettled = await readEffects(read, `at the ${phase}`);
  if (kind === 'uncertain' && intermediate === 'committed') {
    assertCommitted(before, unsettled, expected.target, expected.append, phase);
  } else {
    assertUnchanged(before, unsettled, phase);
  }
  await perform(recover, 'recovery');
  const actual = await readEffects(read, 'after recovery');
  if (kind === 'uncertain' && intermediate === 'committed') {
    assertUnchanged(unsettled, actual, 'recovery after a committed operation');
  } else {
    assertCommitted(before, actual, expected.target, expected.append, 'recovery');
  }
}
