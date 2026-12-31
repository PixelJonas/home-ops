// Amazon order numbers look like 302-1234567-1234567.
const ORDER_NUMBER = /(?<!\d)(\d{3})[- ](\d{7})[- ](\d{7})(?!\d)/g;

// Distinct order numbers in the text, normalised to the dashed form.
export function extractOrderNumbers(text) {
  if (!text) return [];
  const found = new Set();
  for (const m of text.matchAll(ORDER_NUMBER)) found.add(`${m[1]}-${m[2]}-${m[3]}`);
  return [...found];
}

export function isAmazon(text, pattern) {
  return Boolean(text) && pattern.test(text);
}
