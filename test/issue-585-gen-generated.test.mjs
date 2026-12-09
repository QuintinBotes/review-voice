/**
 * `*.gen.<ext>` is a common generator suffix (file-based router route trees,
 * Go and JS codegen). It was classed as source, so a missing patch for one
 * raised complexity and asked for a human reviewer (#585).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify } from '../plugins/review-voice/src/diff/classify.ts';

test('*.gen.<ext> files are generated', () => {
  for (const path of ['src/routeTree.gen.ts', 'api/client.gen.go', 'web/schema.gen.js']) {
    assert.equal(classify(path), 'generated', path);
  }
});

test('names that only contain "gen" stay source', () => {
  for (const path of ['src/gen.ts', 'src/generate.ts', 'src/codegen/emit.ts', 'src/agent.gen/index.ts']) {
    assert.equal(classify(path), 'source', path);
  }
});
