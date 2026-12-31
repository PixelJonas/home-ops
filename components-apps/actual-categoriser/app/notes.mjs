const MAX_NAME = 60;
const PREFIX = 'Amazon: ';

// Product names as they go into the notes: one line, at most MAX_NAME
// characters, cut at a word boundary.
export function shortName(name) {
  const flat = name.replace(/[\s|;]+/gu, ' ').trim();
  if (flat.length <= MAX_NAME) return flat;
  const cut = flat.slice(0, MAX_NAME);
  const space = cut.lastIndexOf(' ');
  return (space > 20 ? cut.slice(0, space) : cut).trim();
}

// Appends the product names that the notes do not hold yet. Existing notes
// are kept as they are; a second run with the same products adds nothing.
export function mergeNotes(existing, productNames) {
  const notes = existing ?? '';
  const missing = [];
  for (const raw of productNames) {
    const name = shortName(raw);
    if (name && !notes.includes(name) && !missing.includes(name)) missing.push(name);
  }
  if (missing.length === 0) return notes;
  const addition = PREFIX + missing.join('; ');
  return notes.trim() ? `${notes} | ${addition}` : addition;
}
