import { isAmazon } from './amazon.mjs';

// Rules that turn booking text or Amazon item names into a target category.

function matchingTargets(text, targets, field) {
  const hits = new Set();
  if (!text) return hits;
  for (const target of targets) {
    if (target[field].some((re) => re.test(text))) hits.add(target.key);
  }
  return hits;
}

// The booking text of a transaction: payee name, the bank's raw payee and the
// notes, which hold the remittance text after a bank sync.
export function bookingText(tx, payeeName) {
  return [payeeName, tx.imported_payee, tx.notes].filter(Boolean).join(' \n ');
}

// Booking → target key, or null when no rule or rules of more than one
// category match. Incoming money (a positive amount) never gets a category
// from these rules: it gets the income target unless the booking is Amazon
// (`amazonPattern`, refunds), which stays unclear as `incoming`. Only
// incoming money gets the income target, which has no rules.
export function categoriseBooking(text, targets, amount, amazonPattern) {
  if (amount > 0) {
    const income = targets.find((t) => t.income);
    if (!income || (amazonPattern && isAmazon(text, amazonPattern))) return { key: null, reason: 'incoming' };
    return { key: income.key, reason: 'income' };
  }
  const hits = matchingTargets(text, targets, 'bookingRules');
  if (hits.size === 1) return { key: [...hits][0], reason: 'rule' };
  return { key: null, reason: hits.size === 0 ? 'no-rule' : 'several-rules' };
}

// Bought items → target key by the rules on item names. Items that point to
// several categories give the category with the largest share of the amount;
// a tie or no fitting item gives null. When an item has no amount, every item
// counts once instead.
export function categoriseItems(items, targets) {
  const useAmounts = items.length > 0 && items.every((it) => Number.isInteger(it.amount));
  const weights = new Map();
  for (const item of items) {
    const hits = matchingTargets(item.name, targets, 'itemRules');
    if (hits.size !== 1) continue;
    const key = [...hits][0];
    weights.set(key, (weights.get(key) ?? 0) + (useAmounts ? Math.abs(item.amount) : 1));
  }
  if (weights.size === 0) return { key: null, reason: 'no-item-rule' };
  const ranked = [...weights.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return { key: null, reason: 'item-tie' };
  return { key: ranked[0][0], reason: 'items' };
}

// For a charge whose own items are unknown (part of an order): the target with
// the largest share of the whole order, when that share is more than half of
// it. The share is by item amount when every item has one, otherwise by item
// count. Items that fit no single target count towards the total without a
// target. An order whose items all fit one target keeps its own reason.
export const PARTIAL_UNKNOWN = 'order matched, items of this charge unknown';
export const WHOLE_ORDER = 'order matched, all items one category';
export const ORDER_MAIN = 'order matched, main category of the order';

export function categoriseWholeOrder(items, targets) {
  const useAmounts = items.length > 0 && items.every((it) => Number.isInteger(it.amount));
  const weights = new Map();
  let total = 0;
  let unmatched = 0;
  for (const item of items) {
    const weight = useAmounts ? Math.abs(item.amount) : 1;
    total += weight;
    const hits = matchingTargets(item.name, targets, 'itemRules');
    if (hits.size !== 1) {
      unmatched += 1;
      continue;
    }
    const key = [...hits][0];
    weights.set(key, (weights.get(key) ?? 0) + weight);
  }
  if (weights.size === 1 && unmatched === 0) return { key: [...weights.keys()][0], reason: WHOLE_ORDER };
  const [top] = [...weights.entries()].sort((a, b) => b[1] - a[1]);
  if (top && top[1] * 2 > total) return { key: top[0], reason: ORDER_MAIN };
  return { key: null, reason: PARTIAL_UNKNOWN };
}
