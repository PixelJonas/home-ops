import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractOrderNumbers } from '../amazon.mjs';
import { categoriseBooking, categoriseItems } from '../categorise.mjs';
import { config } from './fixtures.mjs';

const { targets } = config;

test('categoriser: one matching rule gives its category, none or two give none', () => {
  assert.equal(categoriseBooking('FRESHMART BRANCH 12 card payment', targets).key, 'groceries');
  assert.deepEqual(categoriseBooking('Unknown Vendor Ltd', targets), { key: null, reason: 'no-rule' });
  assert.deepEqual(categoriseBooking('VOLTSHOP inside HOMEBASE', targets), { key: null, reason: 'several-rules' });
});

test('categoriser: items take the category with the largest share of the amount', () => {
  const items = [
    { name: 'USB cable', amount: 500 },
    { name: 'Wall charger', amount: 1500 },
    { name: 'Coffee pods', amount: 1800 },
  ];
  assert.equal(categoriseItems(items, targets).key, 'electronics');
  assert.equal(categoriseItems([{ name: 'Mystery gizmo', amount: 999 }], targets).key, null);
  assert.equal(
    categoriseItems([{ name: 'USB cable', amount: 500 }, { name: 'Coffee pods', amount: 500 }], targets).key,
    null,
  );
});

test('order number extraction finds dashed Amazon order numbers only', () => {
  assert.deepEqual(extractOrderNumbers('AMZN Mktp DE 999-0000001-0000001 ref X1'), ['999-0000001-0000001']);
  assert.deepEqual(extractOrderNumbers('999 0000001 0000001'), ['999-0000001-0000001']);
  assert.deepEqual(
    extractOrderNumbers('999-0000001-0000001 and 999-0000002-0000002 and 999-0000001-0000001'),
    ['999-0000001-0000001', '999-0000002-0000002'],
  );
  assert.deepEqual(extractOrderNumbers('mandate 99900000010000001 card 1234-5678'), []);
  assert.deepEqual(extractOrderNumbers('ref 1999-0000001-00000012'), []);
});
