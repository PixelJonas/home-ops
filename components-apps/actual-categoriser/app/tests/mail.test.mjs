import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfirmation } from '../mailparse.mjs';
import { categoriseWholeOrder, PARTIAL_UNKNOWN } from '../categorise.mjs';
import { matchTransaction } from '../matcher.mjs';
import { ORDER_A, ORDER_B, config, orderMailA, orderMailB, shipmentMailA1, shipmentMailA2 } from './fixtures.mjs';

const records = [orderMailA, shipmentMailA1, shipmentMailA2, orderMailB].map(parseConfirmation);

test('mail parser: order confirmation gives order number, items, amounts and date', () => {
  assert.deepEqual(records[0], {
    id: 'm1',
    kind: 'order',
    orderNumbers: [ORDER_A],
    date: '2026-11-02',
    total: 5000,
    items: [
      { name: 'Zephyr braided charging cable 2m', amount: 1200 },
      { name: 'Moonbean coffee beans 1kg', amount: 1800 },
      { name: 'Bubbly kitchen sponge 10-pack', amount: 2000 },
    ],
  });
});

test('mail parser: HTML shipping confirmation gives the shipped items and their total', () => {
  assert.equal(records[1].kind, 'shipment');
  assert.equal(records[1].total, 3000);
  assert.deepEqual(
    records[1].items.map((i) => [i.name, i.amount]),
    [
      ['Zephyr braided charging cable 2m', 1200],
      ['Moonbean coffee beans 1kg', 1800],
    ],
  );
  assert.equal(parseConfirmation({ ...orderMailA, subject: 'Your account settings' }), null);
});

test('matcher: an order number in the booking text matches that order', () => {
  const m = matchTransaction({ amount: -5000, date: '2026-11-06' }, `AMZN Mktp ${ORDER_A}`, records);
  assert.equal(m.status, 'matched');
  assert.equal(m.via, 'order-number');
  assert.equal(m.orderNumber, ORDER_A);
  assert.equal(m.items.length, 3);
  assert.equal(m.chargeItemsKnown, true);
  assert.deepEqual(matchTransaction({ amount: -100, date: '2026-11-06' }, 'AMZN 999-0000009-0000009', records), {
    status: 'unclear',
    reason: 'order-not-in-mail',
  });
});

test('matcher: a split charge matches its shipment, not the order total', () => {
  const part = matchTransaction({ amount: -3000, date: '2026-11-04' }, 'AMZN Mktp DE', records);
  assert.equal(part.status, 'matched');
  assert.equal(part.via, 'amount');
  assert.equal(part.orderNumber, ORDER_A);
  assert.deepEqual(part.items.map((i) => i.name), ['Zephyr braided charging cable 2m', 'Moonbean coffee beans 1kg']);

  const withNumber = matchTransaction({ amount: -2000, date: '2026-11-06' }, `AMZN ${ORDER_A}`, records);
  assert.deepEqual(withNumber.items.map((i) => i.name), ['Bubbly kitchen sponge 10-pack']);

  // 12,00 with the order number equals no shipment and not the order total:
  // the order's products, but no target holds more than half of the order.
  const partial = matchTransaction({ amount: -1200, date: '2026-11-06' }, `AMZN ${ORDER_A}`, records);
  assert.equal(partial.status, 'matched');
  assert.equal(partial.chargeItemsKnown, false);
  assert.equal(partial.items.length, 3);
  assert.deepEqual(categoriseWholeOrder(partial.items, config.targets), { key: null, reason: PARTIAL_UNKNOWN });
});

test('matcher: no or several candidates are unclear', () => {
  // 20,00 is the second shipment of order A and the whole of order B.
  assert.deepEqual(matchTransaction({ amount: -2000, date: '2026-11-06' }, 'AMZN Mktp DE', records), {
    status: 'unclear',
    reason: 'several-candidates',
  });
  assert.deepEqual(matchTransaction({ amount: -4242, date: '2026-11-06' }, 'AMZN Mktp DE', records), {
    status: 'unclear',
    reason: 'no-candidate',
  });
  // Outside the date window.
  assert.equal(matchTransaction({ amount: -3000, date: '2027-01-30' }, 'AMZN Mktp DE', records).status, 'unclear');
  assert.equal(
    matchTransaction({ amount: -2000, date: '2026-11-06' }, `AMZN ${ORDER_A} ${ORDER_B}`, records).reason,
    'several-order-numbers',
  );
});
