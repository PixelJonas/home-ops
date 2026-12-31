// Synthetic fixtures only: invented order numbers, products, payees and
// amounts. No real mail or booking.
import { parseConfig } from '../config.mjs';

export const config = parseConfig({
  actual: { serverURL: 'http://actual.invalid:5006' },
  report: { path: '/nonexistent/report.md' },
  categories: [
    { key: 'groceries', actualName: 'Food', bookingRules: ['\\bfreshmart\\b'], itemRules: ['\\bcoffee'] },
    { key: 'electronics', actualName: 'Gadgets', bookingRules: ['\\bvoltshop\\b'], itemRules: ['\\bcable', '\\bcharger'] },
    { key: 'household', actualName: 'Home', bookingRules: ['\\bhomebase\\b', '\\bmegastore\\b'], itemRules: ['\\bsponge', '\\bdetergent'] },
    { key: 'clothing', actualName: 'Not In Actual', bookingRules: ['\\bthreadly\\b'], itemRules: ['\\bsocks'] },
  ],
});

// The same config with every target allowed, so write mode sets categories.
export const allowAll = { ...config, allowedTargets: new Set(config.targets.map((t) => t.key)) };

export function email({ id, subject, receivedAt, text, html }) {
  const bodyValues = {};
  const textBody = [];
  const htmlBody = [];
  if (text !== undefined) {
    bodyValues.t = { value: text };
    textBody.push({ partId: 't' });
  }
  if (html !== undefined) {
    bodyValues.h = { value: html };
    htmlBody.push({ partId: 'h' });
  }
  return { id, subject, receivedAt, textBody, htmlBody, bodyValues };
}

export const ORDER_A = '999-0000001-0000001';
export const ORDER_B = '999-0000002-0000002';

export const orderMailA = email({
  id: 'm1',
  subject: `Your order ${ORDER_A} confirmation`,
  receivedAt: '2026-11-02T09:00:00Z',
  text: [
    `Order #${ORDER_A}`,
    '',
    'Zephyr braided charging cable 2m',
    'Qty: 1',
    'EUR 12,00',
    '',
    'Moonbean coffee beans 1kg   EUR 18,00',
    'Bubbly kitchen sponge 10-pack   EUR 20,00',
    '',
    'Subtotal: EUR 50,00',
    'Shipping: EUR 0,00',
    'Order total: EUR 50,00',
  ].join('\n'),
});

export const shipmentMailA1 = email({
  id: 'm2',
  subject: `Shipped: order ${ORDER_A}`,
  receivedAt: '2026-11-03T09:00:00Z',
  html: `<p>Order ${ORDER_A}</p><table><tr><td>Zephyr braided charging cable 2m</td><td>12,00 €</td></tr>
    <tr><td>Moonbean coffee beans 1kg</td><td>18,00 €</td></tr></table><p>Total: 30,00 &euro;</p>`,
});

export const shipmentMailA2 = email({
  id: 'm3',
  subject: `Shipped: order ${ORDER_A}`,
  receivedAt: '2026-11-05T09:00:00Z',
  text: [`Order ${ORDER_A}`, 'Bubbly kitchen sponge 10-pack EUR 20,00', 'Total: EUR 20,00'].join('\n'),
});

export const orderMailB = email({
  id: 'm4',
  subject: `Your order ${ORDER_B} confirmation`,
  receivedAt: '2026-11-04T09:00:00Z',
  text: [`Order #${ORDER_B}`, 'Glowfin desk lamp EUR 20,00', 'Order total: EUR 20,00'].join('\n'),
});
