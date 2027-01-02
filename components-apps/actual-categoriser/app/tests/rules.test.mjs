import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractOrderNumbers } from '../amazon.mjs';
import { fileURLToPath } from 'node:url';
import { ORDER_MAIN, PARTIAL_UNKNOWN, WHOLE_ORDER, categoriseBooking, categoriseItems, categoriseWholeOrder } from '../categorise.mjs';
import { MAX_TARGETS, loadConfig, parseConfig } from '../config.mjs';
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
    'Darlehen 4711 Tilgung': 'loans',
    'ETF-Sparplan Depot 12': 'savings',
    'GAA Bargeldauszahlung Hauptstr': 'cash',
    'Finanzamt Musterstadt Einkommensteuer': 'taxes',
    'Hotel am See Musterstadt': 'travel',
    'Taschengeld Oktober': 'kids',
    // Kfz-Steuer and Grundsteuer stay with their targets, also when a
    // public treasury collects them.
    'Kfz-Steuer': 'transport',
    'Bundeskasse Kfz-Steuer 01.2026': 'transport',
    'Grundsteuer': 'housing',
    'Stadtkasse Musterstadt Grundsteuer B': 'housing',
    // The Finanzamt rule skips them like the Bundeskasse rule: a booking
    // naming one of them once gave several-rules.
    'Finanzamt Kfz-Steuer': 'transport',
    'Finanzamt Grundsteuer': 'housing',
    // Other fees paid to a public treasury, and a building society run by
    // an insurer, keep their old target too.
    'Gemeindekasse Abwasser Q1': 'housing',
    'Stadtkasse Verwarngeld Parken': 'transport',
    'Stadtkasse Hallenbad': 'leisure',
    'Debeka Bausparkasse': 'insurance',
    // Bank texts often spell the umlaut as "ae".
    'Bausparkasse Schwaebisch Hall': 'savings',
  };
  const amazon = /amazon|amzn/iu;
  for (const [payee, key] of Object.entries(newTargets)) {
    assert.equal(categoriseBooking(payee, shipped, -5000, amazon).key, key, payee);
    // Incoming money gets income, whatever its text; only incoming money does.
    assert.deepEqual(categoriseBooking(payee, shipped, 5000, amazon), { key: 'income', reason: 'income' }, payee);
  }
  for (const text of ['Einnahmen', 'Gehalt Lohn Einnahmen', 'income']) {
    assert.notEqual(categoriseBooking(text, shipped, -5000, amazon).key, 'income', text);
  }
  // An Amazon refund stays unclear.
  assert.deepEqual(categoriseBooking('AMZN Mktp DE Erstattung', shipped, 5000, amazon), { key: null, reason: 'incoming' });
});

test('config: at most MAX_TARGETS (20) targets', () => {
  const categories = (n) => Array.from({ length: n }, (_, i) => ({ key: `t${i}`, actualName: `T${i}` }));
  assert.equal(MAX_TARGETS, 20);
  assert.equal(parseConfig({ categories: categories(20) }).targets.length, 20);
  assert.throws(() => parseConfig({ categories: categories(21) }), /config\.categories has 21 targets, at most 20 allowed/);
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

test('categoriser: a charge of an order with unknown items takes the main category of the order', () => {
  const whole = (items) => categoriseWholeOrder(items, targets);
  const unknown = { key: null, reason: PARTIAL_UNKNOWN };
  // Every item on one target.
  assert.deepEqual(whole([{ name: 'USB cable' }, { name: 'Wall charger' }]), { key: 'electronics', reason: WHOLE_ORDER });
  // By amount: more than half on one target; exactly half or less gives none.
  assert.deepEqual(
    whole([{ name: 'USB cable', amount: 3000 }, { name: 'Coffee pods', amount: 1000 }, { name: 'Mystery gizmo', amount: 1000 }]),
    { key: 'electronics', reason: ORDER_MAIN },
  );
  assert.deepEqual(whole([{ name: 'USB cable', amount: 2000 }, { name: 'Coffee pods', amount: 1000 }, { name: 'Mystery gizmo', amount: 1000 }]), unknown);
  assert.deepEqual(whole([{ name: 'USB cable', amount: 1500 }, { name: 'Coffee pods', amount: 1000 }, { name: 'Sponge', amount: 1000 }]), unknown);
  // Two targets with equal shares.
  assert.deepEqual(whole([{ name: 'USB cable', amount: 1000 }, { name: 'Coffee pods', amount: 1000 }]), unknown);
  // Without amounts, by count: 2 of 3 items gives the target, 1 of 2 none.
  assert.deepEqual(whole([{ name: 'USB cable' }, { name: 'Wall charger', amount: 100 }, { name: 'Coffee pods' }]), { key: 'electronics', reason: ORDER_MAIN });
  assert.deepEqual(whole([{ name: 'USB cable' }, { name: 'Mystery gizmo' }]), unknown);
  // Unmatched items count towards the total.
  assert.deepEqual(whole([{ name: 'USB cable', amount: 500 }, { name: 'Mystery gizmo', amount: 500 }, { name: 'Odd widget', amount: 500 }]), unknown);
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
