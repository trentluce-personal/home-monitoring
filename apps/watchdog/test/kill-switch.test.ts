import test from 'node:test';
import assert from 'node:assert/strict';
import { createKillSwitchCheck } from '../src/kill-switch.ts';

test('env kill switch turns it on', () => {
  const check = createKillSwitchCheck({ killSwitchEnv: true, killSwitchFile: null }, () => false);
  assert.equal(check(), true);
});

test('kill-switch file presence turns it on', () => {
  const check = createKillSwitchCheck(
    { killSwitchEnv: false, killSwitchFile: '/tmp/kill' },
    path => path === '/tmp/kill',
  );
  assert.equal(check(), true);
});

test('off when neither env nor file is set', () => {
  const check = createKillSwitchCheck({ killSwitchEnv: false, killSwitchFile: '/tmp/kill' }, () => false);
  assert.equal(check(), false);
});

test('a null file path is safe', () => {
  const check = createKillSwitchCheck(
    { killSwitchEnv: false, killSwitchFile: null },
    () => { throw new Error('should not stat'); },
  );
  assert.equal(check(), false);
});
