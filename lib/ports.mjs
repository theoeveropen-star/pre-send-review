// The two questions that leave this module: ask the reviewer model, look something up. Both are functions the caller brings.
// Each is waited for only so long, and a function that ignores its signal is left behind, never awaited.
import {bytes} from './evidence.mjs';

export const FORBIDDEN = Symbol('the user said not to look');  // return it from lookUp: neither "nothing found" nor a failure
const RECORDS = 12, RECORD_BYTES = 4096, EXCERPT_BYTES = 1500;
const KNOWN = ['user', 'assistant', 'tool', 'document'];

export class PortError extends Error {
  constructor(code) { super(code); this.code = code; }
}

// Its own timer, not AbortSignal.timeout: that one does not keep a short process alive until the answer.
export async function within(call, ms, signal, name) {
  if (signal?.aborted) throw new PortError('cancelled');
  const stop = new AbortController(); let timer, cancel;
  const ended = new Promise((_, reject) => {
    const end = code => { reject(new PortError(code)); stop.abort(); };
    timer = setTimeout(() => end(name + '_timeout'), ms);
    cancel = () => end('cancelled');
    signal?.addEventListener('abort', cancel, {once: true});
  });
  try {
    return await Promise.race([Promise.resolve().then(() => call(stop.signal)), ended]);
  } catch (error) {
    // Only a code leaves here. What the caller's function said may quote the conversation.
    throw error instanceof PortError ? error : new PortError(name + '_failed');
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
}

// Whole sentences only, Chinese or English. '.' ends one only before a space, so 3.5 and v2.0 stay in one piece.
export const SENTENCES = /(?<=[。！？!?；;\n])|(?<=\.)(?=\s)/u;
function excerpt(text, query) {
  const terms = query.split(/\s+/u).filter(Boolean), pieces = text.split(SENTENCES).map((piece, at) => ({piece, at, hits: terms.filter(t => piece.includes(t)).length}));
  const best = pieces.reduce((n, p) => Math.max(n, p.hits), 0), kept = []; let used = 0;
  for (const p of pieces.sort((a, b) => b.hits - a.hits || a.at - b.at)) {
    if (used + bytes(p.piece) > EXCERPT_BYTES) continue;
    used += bytes(p.piece); kept.push(p);
  }
  // The sentence that was searched for did not fit: the others would only look like an answer.
  if (!kept.some(p => p.hits === best && p.piece.trim())) return '';
  return kept.sort((a, b) => a.at - b.at).map(p => p.piece).join('').trim();
}

export const TOO_LONG = Symbol('found, but no whole sentence of it fits');
// {text, who, when, id?} -> one record of evidence, TOO_LONG, or null for a row with nothing in it.
// who: user, assistant, tool, document, or a name from settings.
export function readRecord(row, query, n, settings) {
  try { return readRow(row, query, n, settings); } catch { return null; }  // a row that cannot even be read is an empty one
}
function readRow(given, query, n, settings) {
  if (given === null || typeof given !== 'object' || typeof given.text !== 'string' || !given.text.trim()) return null;
  const row = {id: given.id, who: given.who, when: given.when, text: given.text.toWellFormed()};
  const who = KNOWN.includes(row.who) ? row.who : [settings.user, ...settings.userNames].includes(row.who) ? 'user'
    : settings.assistantNames.includes(row.who) ? 'assistant' : 'document';
  const when = row.when instanceof Date && !Number.isNaN(+row.when) ? row.when.toISOString() : ['string', 'number'].includes(typeof row.when) && row.when !== '' ? String(row.when) : null;
  const long = bytes(row.text) > RECORD_BYTES, text = long ? excerpt(row.text, query) : row.text;
  if (!text) return TOO_LONG;
  const id = ['string', 'number'].includes(typeof row.id) ? String(row.id) : 'h' + n;
  return {source_id: id, source_type: who, text, date: when, ...(long ? {text_state: 'excerpt'} : {})};
}

// One call per question, side by side. Every question keeps its own answer: ok, nothing_found, forbidden, too_long or failed.
// Returns the shape verdict.mjs reads, with answers: {question: {status, evidence}}.
export async function lookUpAll(lookUp, targets, {ms, signal, userMessage, scope, settings}) {
  const settled = await Promise.all(targets.map(async ({text, query}) => {
    if (!lookUp) return {status: 'failed', error: 'look_up_not_configured'};
    try {
      const rows = await within(stop => lookUp(query, {sentence: text, userMessage, scope, signal: stop}), ms, signal, 'look_up');
      if (rows === FORBIDDEN) return {status: 'forbidden'};
      if (!Array.isArray(rows)) return {status: 'failed', error: 'look_up_not_a_list'};
      return {rows, query};
    } catch (error) { return {status: 'failed', error: error.code}; }
  }));
  const evidence = [], seen = new Map(), answers = {}; let n = 0;
  settled.forEach((one, i) => {
    let {status, error} = one, cut = false; const mine = [];
    if (one.rows) {
      const read = one.rows.map(row => readRecord(row, one.query, ++n, settings));
      for (const record of read) {
        if (record === null || record === TOO_LONG) continue;
        const same = JSON.stringify([record.text, record.source_type, record.date]);
        if (!seen.has(same)) {
          if (evidence.length >= RECORDS) { cut = true; continue; }
          seen.set(same, record); evidence.push(record);
        }
        mine.push(seen.get(same));
      }
      status = mine.length ? 'ok' : !read.length ? 'nothing_found' : read.every(r => r === null) ? 'failed' : 'too_long';
      cut ||= read.includes(TOO_LONG);
      if (status === 'failed') error = 'look_up_bad_record';
    }
    answers[targets[i].query] = {status, evidence: mine, ...(cut ? {cut} : {}), ...(error ? {error} : {})};
  });
  const all = Object.values(answers), any = status => all.some(a => a.status === status);
  const review = (retrieval_status, retrieval_started, warnings, more = {}) => ({status: retrieval_status === 'unknown' ? 'unavailable' : 'ok', answers,
    review: {mode: retrieval_status === 'unknown' ? 'unavailable' : 'reviewed', retrieval_status, retrieval_started, evidence, warnings, ...more}});
  const missing = any('failed') || any('too_long'), told = any('forbidden') ? ['user_forbidden'] : [];
  if (evidence.length) return missing ? review('partial', true, ['partial_history_unavailable', ...told]) : review('ok', true, told);
  const code = all.find(a => a.error)?.error ?? 'look_up_too_long';
  if (missing) return review('unknown', null, [code, ...told], {diagnostic: {error: code}});
  return any('forbidden') ? review('not_run', false, told) : review('no_match', true, []);
}
