import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkState} from '../web/library.mjs';

const unknown = Object.freeze({mesh: 'unknown', slicer: 'unknown', physical: 'unknown'});
const pass = {id: 'first', result: 'passed'};

test('a passing print clears Needs testing without changing published checks', () => {
  assert.equal(checkState({status: unknown, latest_attempt: pass}), 'passed');
  assert.equal(checkState({status: {...unknown, slicer: 'not-tested'}, latest_attempt: pass}), 'passed');
  assert.equal(checkState({status: {...unknown, physical: 'passed'}, latest_attempt: null}), 'passed');
  assert.equal(checkState({status: unknown, latest_attempt: null}), 'pending');
});

test('explicit failures still need attention, even after a physical pass', () => {
  for (const key of ['mesh', 'slicer']) {
    assert.equal(checkState({status: {...unknown, [key]: 'failed'}, latest_attempt: pass}), 'failed');
  }
});

test('the latest print supersedes the published physical check, even when unreadable', () => {
  const status = {mesh: 'passed', slicer: 'passed', physical: 'passed'};
  assert.equal(checkState({status, latest_attempt: {id: 'later', result: 'failed'}}), 'failed');
  assert.equal(checkState({status, latest_attempt: {id: 'lost', unavailable: true}}), 'pending');
  assert.equal(checkState({status: {...status, physical: 'failed'}, latest_attempt: pass}), 'passed');
  assert.equal(checkState({status: {...status, physical: 'not-tested'}, latest_attempt: null}), 'pending');
});
