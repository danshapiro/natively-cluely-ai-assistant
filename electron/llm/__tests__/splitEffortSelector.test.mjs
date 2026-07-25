// Unit tests for splitEffortSelector: '#'-composite model selectors carry a
// reasoning effort after '#'; the wire id is everything before it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { splitEffortSelector } from '../../../dist-electron/electron/llm/modelRegistry.js';

describe('splitEffortSelector', () => {
  test('splits a composite id into wireId + effort', () => {
    assert.deepEqual(splitEffortSelector('gpt-5.6-sol#xhigh'), { wireId: 'gpt-5.6-sol', effort: 'xhigh' });
    assert.deepEqual(splitEffortSelector('gpt-5.6-luna#max'), { wireId: 'gpt-5.6-luna', effort: 'max' });
  });

  test('id without # passes through with effort null', () => {
    assert.deepEqual(splitEffortSelector('gpt-5.4'), { wireId: 'gpt-5.4', effort: null });
    assert.deepEqual(splitEffortSelector('gemini-3.5-flash'), { wireId: 'gemini-3.5-flash', effort: null });
  });

  test('trailing bare # yields effort null', () => {
    assert.deepEqual(splitEffortSelector('gpt-5.6-sol#'), { wireId: 'gpt-5.6-sol', effort: null });
  });

  test('empty string is safe', () => {
    assert.deepEqual(splitEffortSelector(''), { wireId: '', effort: null });
  });
});
