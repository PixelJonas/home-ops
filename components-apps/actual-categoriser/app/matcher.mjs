import { extractOrderNumbers } from './amazon.mjs';

// Matches one Amazon transaction against parsed confirmations.
//
// An order number in the booking text matches that order. Without one, the
// charged amount must equal the amount of exactly one shipment or order whose
// mail date lies in the window around the booking date. One order can be
// charged in several parts, so shipments count as candidates on their own and
// the order total is only one candidate among them. No or several candidates:
// unclear.

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function uniqueItems(records) {
  const seen = new Set();
  const items = [];
  for (const r of records) {
    for (const it of r.items) {
      if (seen.has(it.name)) continue;
      seen.add(it.name);
      items.push(it);
    }
  }
  return items;
}

// Which records describe what was charged for this order: a shipment with the
// charged amount, else an order confirmation with the charged amount (the whole
// order). Any other amount is a partial charge whose items are unknown: the
// result then carries every item of the order and chargeItemsKnown false.
function itemsForOrder(records, amount) {
  const shipments = records.filter((r) => r.kind === 'shipment');
  const sameAmount = shipments.filter((r) => r.total === amount && r.items.length > 0);
  if (sameAmount.length === 1) return { items: sameAmount[0].items, chargeItemsKnown: true };
  const orders = records.filter((r) => r.kind === 'order' && r.items.length > 0);
  const wholeOrder = orders.filter((r) => r.total === amount);
  if (wholeOrder.length > 0) return { items: uniqueItems(wholeOrder), chargeItemsKnown: true };
  return { items: uniqueItems(orders.length > 0 ? orders : shipments), chargeItemsKnown: false };
}

function orderKey(record) {
  return record.orderNumbers.length === 1 ? record.orderNumbers[0] : `mail:${record.id}`;
}

// tx: { amount (cents, negative for a charge), date: 'YYYY-MM-DD' }, text: booking text
// → { status: 'matched', via, orderNumber, items, chargeItemsKnown } | { status: 'unclear', reason }
export function matchTransaction(tx, text, records, { daysBefore = 14, daysAfter = 3 } = {}) {
  const amount = Math.abs(tx.amount);
  const numbers = extractOrderNumbers(text);

  if (numbers.length > 1) return { status: 'unclear', reason: 'several-order-numbers' };
  if (numbers.length === 1) {
    const [orderNumber] = numbers;
    const ofOrder = records.filter((r) => r.orderNumbers.includes(orderNumber));
    if (ofOrder.length === 0) return { status: 'unclear', reason: 'order-not-in-mail' };
    return { status: 'matched', via: 'order-number', orderNumber, ...itemsForOrder(ofOrder, amount) };
  }

  if (tx.amount >= 0) return { status: 'unclear', reason: 'no-order-number' };
  const from = addDays(tx.date, -daysBefore);
  const to = addDays(tx.date, daysAfter);
  const candidates = records.filter(
    (r) => r.total === amount && r.date !== null && r.date >= from && r.date <= to,
  );
  const byOrder = new Map();
  for (const r of candidates) {
    const key = orderKey(r);
    byOrder.set(key, [...(byOrder.get(key) ?? []), r]);
  }
  if (byOrder.size === 0) return { status: 'unclear', reason: 'no-candidate' };
  if (byOrder.size > 1) return { status: 'unclear', reason: 'several-candidates' };
  const [[key, recs]] = byOrder;
  const shipments = recs.filter((r) => r.kind === 'shipment' && r.items.length > 0);
  if (shipments.length > 1) return { status: 'unclear', reason: 'several-candidates' };
  const source = shipments.length === 1 ? shipments : recs;
  return {
    status: 'matched',
    via: 'amount',
    orderNumber: key.startsWith('mail:') ? null : key,
    items: uniqueItems(source),
    chargeItemsKnown: true,
  };
}
