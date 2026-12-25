// The one place that reads review_rules.json: word rules, limits and everything the review says to the assistant.
// Forms of address are the caller's (settings.mjs), so they are bound here and never written into the rules.
import {readFileSync} from 'node:fs';

export const RULES = JSON.parse(readFileSync(new URL('./review_rules.json', import.meta.url), 'utf8'));
const SLOT = /\{(\|?)([a-z_]+)\}/gu;
export const escapeRe = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

// {name} takes a value, {|name} an optional '|a|b' tail. One pass: filled-in words are never read again.
export const fillWith = HOUSEHOLD => (text, slots = {}, quote = value => value) => {
  const all = {...HOUSEHOLD, ...slots};
  return text.replace(SLOT, (_, bar, name) => {
    if (all[name] === undefined) throw Error('review_rule_slot_missing');
    const found = Array.isArray(all[name]) ? all[name].map(quote).join('|') : String(all[name]);
    return found ? bar + found : '';
  });
};
// Test patterns carry no state; matchAll, match and replace-all need the g form.
export const patternWith = fill => (text, flags = '', parts = {}) => new RegExp(fill(text, parts, escapeRe), flags + 'u');
// Longest word first, so a short stop word never eats the head of a long one.
// An empty list matches nothing.
export const anyOf = words => !words.length ? /(?!)/gu : new RegExp([...new Set(words)]
  .sort((a, b) => (b.length - a.length) || (a < b ? -1 : a > b ? 1 : 0)).map(escapeRe).join('|'), 'gu');
