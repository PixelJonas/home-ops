import { readFile } from 'node:fs/promises';
import { SafeError } from './errors.mjs';
import { DEFAULT_HEALTH_URL } from './midgard.mjs';
import { DEFAULT_LITELLM_URL, DEFAULT_MODEL, DEFAULT_TIMEOUT_SECONDS, NONE } from './model.mjs';

export const MAX_TARGETS = 20;

// JS `\b` knows only ASCII word characters, even with the `u` flag: it finds
// no boundary after the "é" of "Café" and a false one inside "Autoöl". Rules
// are written for German text, so `\b` outside a character class becomes a
// boundary that counts every letter and digit as a word character.
const WORD = '[\\p{L}\\p{N}_]';
const UNICODE_BOUNDARY = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;

export function unicodeBoundaries(source) {
  let out = '';
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1] ?? '';
      out += !inClass && next === 'b' ? UNICODE_BOUNDARY : ch + next;
      i += 1;
    } else {
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      out += ch;
    }
  }
  return out;
}

export function compileRule(source) {
  return new RegExp(unicodeBoundaries(source), 'iu');
}

function compileRules(list, where) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new SafeError(`${where} must be a list`);
  return list.map((source, i) => {
    try {
      return compileRule(source);
    } catch {
      throw new SafeError(`${where}[${i}] is not a valid regular expression`);
    }
  });
}

function positiveInt(value, fallback, where) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) throw new SafeError(`${where} must be a non-negative integer`);
  return value;
}

// Validates the parsed config file and compiles its rules. The file names at
// most MAX_TARGETS target categories, each mapped by name to an Actual
// category. A target with `create` names the Actual group (`group`) that a
// write run creates its category in when it is missing; an `income` target
// maps to an income category and is created in the first income group.
export function parseConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new SafeError('config must be an object');
  const categories = raw.categories;
  if (!Array.isArray(categories) || categories.length === 0) {
    throw new SafeError('config.categories must be a non-empty list');
  }
  if (categories.length > MAX_TARGETS) {
    throw new SafeError(`config.categories has ${categories.length} targets, at most ${MAX_TARGETS} allowed`);
  }
  const keys = new Set();
  const targets = categories.map((c, i) => {
    const where = `config.categories[${i}]`;
    if (typeof c.key !== 'string' || !/^[a-z][a-z0-9_]*$/.test(c.key)) {
      throw new SafeError(`${where}.key must be a lower-case identifier`);
    }
    if (keys.has(c.key)) throw new SafeError(`${where}.key is a duplicate`);
    if (c.key === 'out_of_scope') throw new SafeError(`${where}.key out_of_scope is reserved for the evaluation`);
    if (c.key === NONE) throw new SafeError(`${where}.key none is reserved for the model's answer`);
    keys.add(c.key);
    if (typeof c.actualName !== 'string' || c.actualName.trim() === '') {
      throw new SafeError(`${where}.actualName must be a non-empty string`);
    }
    for (const flag of ['income', 'create']) {
      if (c[flag] !== undefined && typeof c[flag] !== 'boolean') throw new SafeError(`${where}.${flag} must be true or false`);
    }
    const income = c.income === true;
    const create = c.create === true;
    // The income target is given by the sign of the amount alone, so it has
    // no rules, and it goes into the budget's income group.
    if (income && ((c.bookingRules ?? []).length || (c.itemRules ?? []).length)) {
      throw new SafeError(`${where} is an income target and takes no rules`);
    }
    if (income && c.group !== undefined) throw new SafeError(`${where} is an income target and takes no group`);
    if (!income && c.group !== undefined && (typeof c.group !== 'string' || c.group.trim() === '')) {
      throw new SafeError(`${where}.group must be a non-empty string`);
    }
    if (create && !income && c.group === undefined) throw new SafeError(`${where}.create needs a group`);
    return {
      key: c.key,
      actualName: c.actualName,
      income,
      create,
      group: income ? null : c.group ?? null,
      bookingRules: compileRules(c.bookingRules, `${where}.bookingRules`),
      itemRules: compileRules(c.itemRules, `${where}.itemRules`),
    };
  });
  if (targets.filter((t) => t.income).length > 1) throw new SafeError('config.categories has more than one income target');

  // Write mode sets a category only for these target keys; the others stay
  // suggestions in the report. Empty unless Jonas fills it.
  const allowed = raw.allowedTargets ?? [];
  if (!Array.isArray(allowed)) throw new SafeError('config.allowedTargets must be a list');
  allowed.forEach((key, i) => {
    if (!keys.has(key)) throw new SafeError(`config.allowedTargets[${i}] is not a target key`);
  });

  // The model run sets a category only for a key in both allowedTargets and
  // this list, filled by a PR once the model evaluation measured the key at
  // 95 % precision over at least 30 predictions. Every other answer stays a
  // suggestion in the model report.
  const modelAllowed = raw.modelAllowedTargets ?? [];
  if (!Array.isArray(modelAllowed)) throw new SafeError('config.modelAllowedTargets must be a list');
  modelAllowed.forEach((key, i) => {
    if (!keys.has(key)) throw new SafeError(`config.modelAllowedTargets[${i}] is not a target key`);
  });

  let amazonPattern;
  try {
    amazonPattern = compileRule(raw.amazonPattern ?? 'amazon|amzn');
  } catch {
    throw new SafeError('config.amazonPattern is not a valid regular expression');
  }

  return {
    serverURL: raw.actual?.serverURL,
    reportPath: raw.report?.path,
    lookbackDays: positiveInt(raw.lookbackDays, 90, 'config.lookbackDays'),
    mailbox: raw.mail?.mailbox ?? 'Amazon',
    mailLookbackDays: positiveInt(raw.mail?.lookbackDays, 180, 'config.mail.lookbackDays'),
    daysBefore: positiveInt(raw.matching?.daysBefore, 14, 'config.matching.daysBefore'),
    daysAfter: positiveInt(raw.matching?.daysAfter, 3, 'config.matching.daysAfter'),
    amazonPattern,
    targets,
    allowedTargets: new Set(allowed),
    modelAllowedTargets: new Set(modelAllowed),
    // The local model on Midgard (model.mjs, midgard.mjs). model.mjs
    // refuses a name outside its two allowed models.
    model: {
      name: raw.model?.name ?? DEFAULT_MODEL,
      litellmURL: raw.model?.litellmURL ?? DEFAULT_LITELLM_URL,
      healthURL: raw.model?.healthURL ?? DEFAULT_HEALTH_URL,
      timeoutSeconds: positiveInt(raw.model?.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 'config.model.timeoutSeconds'),
    },
  };
}

export async function loadConfig(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new SafeError('cannot read the config file');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SafeError('the config file is not valid JSON');
  }
  return parseConfig(raw);
}
