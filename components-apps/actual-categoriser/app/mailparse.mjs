import { extractOrderNumbers } from './amazon.mjs';

// Parses Amazon order and shipping confirmations (JMAP Email objects) into
// order numbers, items, amounts and a date. Amounts are integer cents, as in
// Actual.

const PRICE =
  /(?:EUR|€)\s*(\d{1,3}(?:\.\d{3})+,\d{2}|\d+[.,]\d{2})|(\d{1,3}(?:\.\d{3})+,\d{2}|\d+[.,]\d{2})\s*(?:EUR|€)/giu;
const SHIPMENT_HINT = /versand|verschickt|versendet|unterwegs|zugestellt|shipped|dispatched|on its way/iu;
const ORDER_HINT = /bestell|order/iu;
// Summary lines start with a label; product names may contain the same words.
const LABEL_START = String.raw`^[\s\-*•·|]*`;
const TOTAL_LINE = new RegExp(
  `${LABEL_START}(?:gesamt|bestellsumme|summe|endbetrag|zu zahlen|order total|grand total|total)`,
  'iu',
);
const SUBTOTAL_LINE = /zwischensumme|subtotal/iu;
const NOT_ITEM_LINE = new RegExp(
  `${LABEL_START}(?:gesamt|bestellsumme|summe|zwischensumme|endbetrag|zu zahlen|versand|verpackung|lieferung|porto|mwst|ust\\b|umsatzsteuer|steuer|rabatt|gutschein|coupon|aktion|ersparnis|geschenk|zahlung|zahlungsart|payment|shipping|delivery|tax|subtotal|order total|grand total|total|discount|promotion|gift)`,
  'iu',
);
const QUANTITY = /\b(?:menge|anzahl|qty|quantity|stück)\s*:?\s*\d+\b/giu;

export function parseAmount(text) {
  const t = text.replace(/\s/g, '');
  let normal;
  if (/,\d{2}$/.test(t)) normal = t.replace(/\./g, '').replace(',', '.');
  else normal = t.replace(/,/g, '');
  const value = Number(normal);
  return Number.isFinite(value) ? Math.round(value * 100) : null;
}

function prices(line) {
  return [...line.matchAll(PRICE)].map((m) => parseAmount(m[1] ?? m[2])).filter((v) => v !== null);
}

export function htmlToText(html) {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/giu, ' ')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|tr|li|h\d|table)>/giu, '\n')
    .replace(/<\/t[dh]>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/gu, ' ')
    .replace(/&amp;/gu, '&')
    .replace(/&euro;/gu, '€')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'");
}

function bodyText(email) {
  const values = email.bodyValues ?? {};
  const pick = (parts) => (parts ?? []).map((p) => values[p.partId]?.value ?? '').join('\n');
  const text = pick(email.textBody);
  if (text.trim()) return text;
  return htmlToText(pick(email.htmlBody));
}

export function berlinDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
}

function cleanName(line) {
  return line
    .replace(PRICE, ' ')
    .replace(QUANTITY, ' ')
    .replace(/^[\s\-*•·|:>\d.)]+/u, '')
    .replace(/[\s\-*•·|:,;]+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Item lines carry a price. When the price stands on a line of its own (or
// next to a quantity), the name is the nearest text line above it.
function parseItems(lines) {
  const items = [];
  let lastText = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const linePrices = prices(line);
    if (NOT_ITEM_LINE.test(line)) {
      lastText = null;
      continue;
    }
    if (linePrices.length === 0) {
      const name = cleanName(line);
      // Lines that only hold a quantity, an order number or a label are no name.
      if (name.length >= 3 && /\p{L}{3}/u.test(name) && extractOrderNumbers(line).length === 0) lastText = name;
      continue;
    }
    let name = cleanName(line);
    if (name.length < 3 || !/\p{L}{3}/u.test(name)) name = lastText;
    if (name) items.push({ name, amount: linePrices[linePrices.length - 1] });
    lastText = null;
  }
  return items;
}

function parseTotal(lines) {
  let total = null;
  for (const line of lines) {
    if (!TOTAL_LINE.test(line) || SUBTOTAL_LINE.test(line)) continue;
    const p = prices(line);
    if (p.length) total = p[p.length - 1];
  }
  return total;
}

// Email → { id, kind: 'order' | 'shipment', orderNumbers, date, total, items }
// or null for mail that is neither an order nor a shipping confirmation or
// names no order number.
export function parseConfirmation(email) {
  const subject = email.subject ?? '';
  const text = bodyText(email);
  const orderNumbers = extractOrderNumbers(`${subject}\n${text}`);
  if (orderNumbers.length === 0) return null;
  let kind = null;
  if (SHIPMENT_HINT.test(subject)) kind = 'shipment';
  else if (ORDER_HINT.test(subject)) kind = 'order';
  if (!kind) return null;
  const lines = text.split(/\r?\n/u);
  return {
    id: email.id,
    kind,
    orderNumbers,
    date: berlinDate(email.receivedAt),
    total: parseTotal(lines),
    items: parseItems(lines),
  };
}
