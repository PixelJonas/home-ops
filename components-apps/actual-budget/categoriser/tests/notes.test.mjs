import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeNotes } from '../notes.mjs';

test('notes merge keeps existing notes and appends products once', () => {
  const first = mergeNotes('Gift for the neighbours', ['Moonbean coffee beans 1kg', 'Bubbly kitchen sponge']);
  assert.equal(first, 'Gift for the neighbours | Amazon: Moonbean coffee beans 1kg; Bubbly kitchen sponge');
  assert.equal(mergeNotes(first, ['Moonbean coffee beans 1kg', 'Bubbly kitchen sponge']), first);
  assert.equal(
    mergeNotes(first, ['Bubbly kitchen sponge', 'Zephyr cable']),
    `${first} | Amazon: Zephyr cable`,
  );
  assert.equal(mergeNotes(null, ['Zephyr cable', 'Zephyr cable']), 'Amazon: Zephyr cable');
  const long = 'Zephyr braided charging cable with extra long reinforced connectors for every device';
  const once = mergeNotes('', [long]);
  assert.ok(once.length < long.length + 8);
  assert.equal(mergeNotes(once, [long]), once);
});
