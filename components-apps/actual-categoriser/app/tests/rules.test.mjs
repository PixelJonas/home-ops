import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractOrderNumbers } from '../amazon.mjs';
import { fileURLToPath } from 'node:url';
import { categoriseBooking, categoriseItems, categoriseWholeOrder } from '../categorise.mjs';
import { loadConfig } from '../config.mjs';
import { config } from './fixtures.mjs';

const { targets } = config;

test('categoriser: one matching rule gives its category, none or two give none', () => {
  assert.equal(categoriseBooking('FRESHMART BRANCH 12 card payment', targets).key, 'groceries');
  assert.deepEqual(categoriseBooking('Unknown Vendor Ltd', targets), { key: null, reason: 'no-rule' });
  assert.deepEqual(categoriseBooking('VOLTSHOP inside HOMEBASE', targets), { key: null, reason: 'several-rules' });
});

test('categoriser: word boundaries in the shipped rules hold next to non-ASCII letters', async () => {
  const shipped = (await loadConfig(fileURLToPath(new URL('../categories.json', import.meta.url)))).targets;
  for (const payee of ['Café Sonnenschein', 'CAFE SONNENSCHEIN 12', 'café am Eck']) {
    assert.equal(categoriseBooking(payee, shipped).key, 'dining', payee);
  }
  assert.equal(categoriseBooking('Cafeteria Nord', shipped).key, null);
  assert.equal(categoriseItems([{ name: 'Autoöl Reiniger' }], shipped).key, 'household');

  // Short payees match as a whole word only.
  for (const payee of ['DM', 'dm-drogerie markt sagt danke', 'DM FIL. 1234']) {
    assert.equal(categoriseBooking(payee, shipped).key, 'household', payee);
  }
  assert.equal(categoriseBooking('Admiral Kadmium GmbH', shipped).key, null);
  // A chain's long name still matches its short rule; a city that shares an
  // insurer's name does not.
  assert.equal(categoriseBooking('BUDNIKOWSKY FIL 12', shipped).key, 'household');
  assert.deepEqual(categoriseBooking('MIGROS ZURICH CH', shipped), { key: null, reason: 'no-rule' });

  const newTargets = {
    'Miete Wohnung Musterstrasse 1': 'housing',
    'Musterstadt Versicherung AG Beitrag': 'insurance',
    'VODAFONE GMBH Rechnung': 'subscriptions',
  };
  for (const [payee, key] of Object.entries(newTargets)) {
    assert.equal(categoriseBooking(payee, shipped, -5000).key, key, payee);
    assert.deepEqual(categoriseBooking(payee, shipped, 5000), { key: null, reason: 'incoming' }, payee);
  }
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
  // Part of an order, own items unknown: a category only when every item shares it.
  assert.equal(categoriseWholeOrder([{ name: 'USB cable' }, { name: 'Wall charger' }], targets).key, 'electronics');
  assert.equal(categoriseWholeOrder([{ name: 'USB cable' }, { name: 'Mystery gizmo' }], targets).key, null);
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
