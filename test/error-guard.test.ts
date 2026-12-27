import assert from 'node:assert/strict';
import { test } from 'vitest';
import { SketchFormatError, isSketchFormatError } from '../src/error-catalog.js';
import { isSketchFormatError as fromRoot } from '../src/index.js';

test('isSketchFormatError matches the public class', () => {
  assert.equal(fromRoot, isSketchFormatError);
  const error: unknown = new SketchFormatError('Truncated sketch');
  assert.ok(isSketchFormatError(error));
  assert.equal(isSketchFormatError(new Error('Truncated sketch')), false);
  assert.equal(isSketchFormatError(null), false);
});
