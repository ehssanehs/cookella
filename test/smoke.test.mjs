import { test } from 'node:test';
import assert from 'node:assert/strict';
import { greet } from '../src/index.ts';

test('greet returns a greeting', () => {
  assert.equal(greet({ name: 'world' }), 'Hello, world!');
});
