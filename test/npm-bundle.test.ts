import assert from 'node:assert/strict';
import test from 'node:test';
import { validateNpmInputs } from '../src/npm-setup.ts';

test('only nested bundled dependencies can inherit registry integrity', () => {
  const parent = 'node_modules/@tailwindcss/oxide-wasm32-wasi';
  const child = parent + '/node_modules/@emnapi/core';
  const archive = { resolved: 'https://registry.npmjs.org/pkg/-/pkg-1.tgz', integrity: 'sha512-example' };
  const bundle = { inBundle: true, optional: true };
  const check = (entries: object) => validateNpmInputs('{}', JSON.stringify({
    lockfileVersion: 3, packages: { '': {}, [parent]: archive, ...entries },
  }));
  check({ [child]: bundle });
  assert.throws(() => check({ [parent]: bundle }));
  assert.throws(() => check({ [child]: {} }));
  assert.throws(() => check({ [child]: { ...bundle, resolved: 'https://other.invalid/pkg.tgz' } }));
  assert.throws(() => check({ [child]: { ...bundle, link: true } }));
  assert.throws(() => check({ ['node_modules/missing/node_modules/pkg']: bundle }));
});
