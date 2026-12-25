// What a lookup means for the reply, and the material handed to the assistant. Pure: no model, no lookup, no clock.
import {RULES} from './review-rules.mjs';
import {bytes, compact, counter, parsed, referencesAndTexts} from './evidence.mjs';
import {SENTENCES} from './ports.mjs';
import {HISTORY_KINDS} from './word-rules.mjs';

const CURRENT_KINDS = ['current_conflict', 'current_repeat', 'current_unsupported'];
const {records: MAX_RECORDS, record_chars: MAX_CHARS, attributes} = RULES.guess;
const ATTR_NAMES = new Set(attributes.map(([name]) => name));
// A record that does not fit is dropped whole. One the reviewer pointed at is quoted instead, whole sentences only, in the
// largest of these sizes that still fits.
const ROOM = 16000, LIMIT = 18000, QUOTE_ROOMS = [3000, 1500, 700];
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const size = value => bytes(compact(value));
const textOf = record => typeof record.text === 'string' ? record.text : '';
const words = query => query.split(/\s+/u).filter(Boolean);

// ---------------------------------------------------------------- 翻到的，哪几条算数
const cutTo = record => { const chars = Array.from(textOf(record)); return chars.length <= MAX_CHARS ? record : {...record, text: chars.slice(0, MAX_CHARS).join(''), text_state: 'excerpt', truncated: true, review_excerpt: true}; };

// The host's own questions get at most two quotes, each a bounded excerpt. A search that ranks by any shared word is never
// empty, so keep only records that name the subject, most query words first. A question whose own record would be left
// out by that keeps its best one: "it was not among the two shown" is not "nothing was found".
function relevantQuotes(evidence, answers, queries, extra) {
  const terms = queries.map(words), heads = terms.map(ts => ts.find(t => !ATTR_NAMES.has(t)));
  const wanted = [...new Set([...terms.flat(), ...extra])], hits = r => wanted.filter(w => textOf(r).includes(w)).length;
  const relevant = evidence.filter(r => heads.some(h => h && textOf(r).includes(h))).sort((a, b) => hits(b) - hits(a));
  const chosen = relevant.slice(0, MAX_RECORDS);
  for (const {evidence: own} of Object.values(answers)) {
    const mine = relevant.filter(r => own.includes(r));
    if (mine.length && !mine.some(r => chosen.includes(r))) chosen.push(mine[0]);
  }
  const kept = structuredClone(chosen).map(cutTo);
  return {relevant, chosen, kept, capped: chosen.length < evidence.length || kept.some(r => r.review_excerpt)};
}

// Which of the found records answer the host's own questions. Only a question that was really answered is spoken of
// later: a lookup that failed, was forbidden, or found something too long to show is never "nothing found".
export function readHistory(found, work, guard, rankWords) {
  if (work.route !== 'history_review') return found;
  const review = {...found.review, evidence: [...found.review.evidence]}, asked = name => guard?.[name] ?? [];
  const answered = query => ['ok', 'nothing_found'].includes(found.answers[query]?.status), fact = asked('fact_queries'), attrs = asked('fact_attrs');
  const pairs = asked('shared_past_queries').map((query, i) => [query, asked('shared_past_texts')[i]]).filter(([query]) => answered(query));
  if (pairs.length) {
    review.shared_past = {queries: pairs.map(p => p[0]), texts: pairs.map(p => p[1]), found: review.evidence.length};
    if (guard.shared_past_trigger === 'assertion') review.shared_past.trigger = 'assertion';
  }
  const own = [...asked('guess_queries'), ...fact], history = work.issues.filter(i => HISTORY_KINDS.includes(i.kind));
  if (own.some(answered) && history.length && history.every(i => own.includes(i.query))) {
    const {relevant, chosen, kept, capped} = relevantQuotes(review.evidence, found.answers, own, attrs.flatMap(attr => rankWords[attr] ?? []));
    // Each question keeps only what is still shown for it.
    found = {...found, answers: Object.fromEntries(Object.entries(found.answers).map(([query, a]) => {
      const left = a.evidence.filter(r => relevant.includes(r)).map(r => kept[chosen.indexOf(r)]).filter(Boolean);
      return [query, a.status !== 'ok' ? a : {...a, status: left.length ? 'ok' : a.cut ? 'too_long' : 'nothing_found', evidence: left}];
    }))};
    review.evidence = kept;
    const guess = asked('guess_queries').filter(answered);
    if (guess.length) review.reverse_recall = {queries: guess, found: kept.length, capped};
  }
  const facts = fact.map((query, i) => [query, attrs[i]]).filter(([query]) => answered(query));
  if (facts.length) {
    const heads = facts.map(([query]) => words(query)[0]).filter(Boolean);
    review.fact_questions = {queries: facts.map(f => f[0]), attrs: facts.map(f => f[1]), found: review.evidence.filter(r => heads.some(h => textOf(r).includes(h))).length};
  }
  return {...found, review};
}

// ---------------------------------------------------------------- 有没有问题
// Missing history is a gap in support, not a mistake. One exception: a sweeping claim about the shared past.
export function basis(work, found) {
  const {review} = found, issues = work.issues ?? [], given = new Set((work.current_evidence ?? []).map(row => row.id));
  // An empty ledger counts only when it covered this entire turn.
  const current = issues.filter(i => CURRENT_KINDS.includes(i.kind) && ((i.kind === 'current_unsupported' && !i.current_evidence_ids.length && work.receipts_complete === true) || i.current_evidence_ids.some(id => given.has(id))));
  const history = issues.filter(i => HISTORY_KINDS.includes(i.kind));
  // Every question is judged by its own answer: what was found for one proves nothing about the next.
  const got = i => found.answers?.[i.query]?.status, available = history.filter(i => got(i) === 'ok'), forbidden = history.filter(i => got(i) === 'forbidden');
  const claims = review.shared_past?.texts ?? [];
  const open = history.filter(i => !available.includes(i) && !forbidden.includes(i));
  const missed = open.filter(i => claims.includes(i.text) && got(i) === 'nothing_found'), unresolved = open.filter(i => !missed.includes(i)), gap = unresolved.length > 0;
  const toFix = issues.filter(i => current.includes(i) || missed.includes(i) || available.includes(i) || forbidden.includes(i));
  const failed = history.filter(i => ['failed', 'too_long'].includes(got(i)));
  return {issues: toFix, current: current.length, forbidden: forbidden.length > 0, forbiddenOnly: forbidden, missed, gap, unresolved, failed, needs: toFix.length > 0};
}

// ---------------------------------------------------------------- 材料
// [where it is from, its text] for every text inside one record; packets and tool replies are JSON.
function passages(content, label = {}) {
  const value = typeof content === 'string' ? parsed(content) : content;
  if (!object(value)) return typeof content === 'string' ? [[label, content]] : [];
  // Who said it, when, and how much it proves travel with every quote.
  label = {...label};
  for (const key of ['role', 'tool', 'kind', 'source_label', 'event_time']) if (value[key]) label[key] = value[key];
  if (value.eligibility?.proof_scope) label.proof_scope = value.eligibility.proof_scope;
  if (Array.isArray(value.messages)) return value.messages.filter(object).flatMap(m => passages(m.content, {...label, role: m.role}));
  if ('delivered_response' in value || 'excerpts' in value)
    return referencesAndTexts(value.delivered_response ?? value.excerpts)[1].map(text => [label, text]);
  return typeof value.content === 'string' ? passages(value.content, label) : [[label, content]];
}

// The sentences of one record that share most words with the listed ones, or null. Every run is exact text.
function quote(record, wanted, room) {
  const sentences = [], count = counter(wanted);
  passages(record.content).forEach(([label, text], source) => {
    let start = 0;
    for (const piece of text.split(SENTENCES)) {
      const low = piece.toLowerCase();
      if (piece.trim()) sentences.push({hits: count(low), source, start, end: start + piece.length, label, piece});
      start += piece.length;
    }
  });
  const about = sentences.some(s => s.hits) ? sentences.filter(s => s.hits) : sentences, place = (a, b) => a.source - b.source || a.start - b.start;
  let chosen = [], best = null;
  for (const sentence of [...about].sort((a, b) => b.hits - a.hits || place(a, b))) {
    const trial = [...chosen, sentence].sort(place), runs = [];
    trial.forEach((s, i) => {
      const last = trial[i - 1];
      if (last && last.source === s.source && last.end === s.start) runs.at(-1).text += s.piece;
      else runs.push({...s.label, text: s.piece});
    });
    const {content, ...rest} = record;
    const made = {...rest, text_state: 'excerpt', excerpts: runs, coverage: 'Exact sentences of a longer record; the rest is not shown here.'};
    if (size(made) <= room) { chosen = trial; best = made; }
  }
  return best;
}

function quoteTheRest(packet, records, shown) {
  const asked = packet.issues.map(i => i.text + ' ' + i.query).join(' ').toLowerCase();
  const wanted = [...new Set([...(asked.match(/[a-z0-9_]{3,}/gu) ?? []),
    ...(asked.match(/[\u3400-\u9fff]{2,}/gu) ?? []).flatMap(run => Array.from({length: run.length - 1}, (_, i) => run.slice(i, i + 2)))])];
  for (const record of records.filter(r => !shown.includes(r)))
    for (const room of QUOTE_ROOMS) {
      const made = quote(record, wanted, room);
      if (!made) continue;
      packet.current_evidence.push(made);
      if (size(packet) <= ROOM - 64) {
        packet.current_evidence_excerpted = (packet.current_evidence_excerpted ?? 0) + 1;
        packet.current_evidence_omitted -= 1;
        break;
      }
      packet.current_evidence.pop();
    }
  if (packet.current_evidence_omitted === 0) delete packet.current_evidence_omitted;
  const order = new Map(records.map((r, n) => [r.id, n]));
  packet.current_evidence.sort((a, b) => order.get(a.id) - order.get(b.id));
}

const HISTORY_FIELDS = ['mode', 'retrieval_status', 'retrieval_started', 'evidence', 'warnings', 'diagnostic'];
export function buildPacket(work, found, why = basis(work, found)) {
  const {review} = found;
  const history = Object.fromEntries(HISTORY_FIELDS.filter(k => k in review).map(k => [k, k === 'evidence' ? [] : structuredClone(review[k])]));
  const packet = {route: work.route, issues: structuredClone(why.issues), current_evidence: [], history, approval_provided: false};
  if (why.gap) packet.support_gap = {status: 'unresolved', history_status: history.retrieval_status, issue_count: why.unresolved.length, revision_required: false,
    scope: 'History not established; missing evidence alone does not require changing the draft or adding uncertainty.'};
  for (const name of ['reverse_recall', 'fact_questions', 'shared_past']) if (review[name]) packet[name] = structuredClone(review[name]);
  if (packet.shared_past) packet.shared_past.miss = why.missed.length > 0;
  const fit = (name, records, into) => {
    for (const record of records) {
      into.push(record);
      if (size(packet) > ROOM) { into.pop(); packet[name + '_evidence_omitted'] = (packet[name + '_evidence_omitted'] ?? 0) + 1; }
    }
  };
  const current = work.current_evidence ?? [];
  fit('current', current, packet.current_evidence);
  const shown = [...packet.current_evidence];
  fit('history', review.evidence, history.evidence);
  if (packet.issues.length && packet.current_evidence_omitted) quoteTheRest(packet, current, shown);
  // An issue whose evidence did not fit is not raised: the assistant could only guess what was meant.
  const usable = packet.issues.length > 0 && !packet.current_evidence_omitted && size(packet) <= LIMIT;
  return {packet, usable};
}

// ---------------------------------------------------------------- 递给助手的话
const cut = (word, limit) => { const chars = Array.from(word); return chars.length > limit ? chars.slice(0, limit).join('') + '…' : word; };
const quoted = (list, limit = Infinity) => list.map(w => `「${cut(w, limit)}」`).join('、');

// What was found and what was not are two sentences, each naming only its own questions.
export const guessMissed = (say, fill, queries) => fill(say.reverse_recall_miss, {asked: quoted(queries), place: say.place}) + fill(say.miss_choice);
function leads(say, fill, {reverse_recall: guess, fact_questions: fact, shared_past: shared}, answers) {
  const is = status => query => answers[query]?.status === status, found = is('ok'), none = is('nothing_found');
  let said = '';
  if (guess?.queries.some(found)) said += fill(say.reverse_recall_found, {asked: quoted(guess.queries.filter(found)), place: say.place});
  if (guess?.queries.some(none)) said += guessMissed(say, fill, guess.queries.filter(none));
  if (fact?.found && fact.queries.some(found)) said += fill(say.fact_question, {place: say.place,
    asked: fact.queries.map((q, i) => found(q) ? `「${q}」` + (fact.attrs[i] ? `（${fact.attrs[i]}）` : '') : '').filter(Boolean).join('、')});
  const pairs = shared?.queries.map((q, i) => [q, shared.texts[i]]) ?? [], ok = pairs.filter(p => found(p[0])), missed = pairs.filter(p => none(p[0]));
  const each = (list, limit) => ({asked: quoted(list.map(p => p[0])), texts: quoted(list.map(p => p[1]), limit)});
  if (ok.length) said += (shared.trigger === 'assertion' ? '' : fill(say.shared_past_asked)) + fill(say.shared_past_found, each(ok, 30));
  if (missed.length) {
    const [first, last] = say.shared_past_miss;
    said += fill(first, each(missed, 60)) + fill(say.miss_choice) + last;
  }
  return said;
}
export function material(say, fill, packet, answers) {
  const past = status => packet.shared_past?.queries.some(q => answers[q]?.status === status);
  const unsupported = packet.issues.filter(i => i.kind === 'current_unsupported' && !i.current_evidence_ids.length);
  const warning = unsupported.length ? fill(say.no_receipt, {texts: quoted(unsupported.map(i => i.text), 60)}) : '';
  return fill(say.opening) + leads(say, fill, packet, answers) + warning + fill(say.guidance)
    + (past('ok') ? say.shared_past_found_rule ?? '' : '') + (past('nothing_found') ? say.shared_past_miss_rule ?? '' : '') + say.format + compact(packet) + say.closing;
}

// ---------------------------------------------------------------- 给前端看的那几句
// The few sentences behind one issue, each with who said it and when.
export function evidenceFor(issue, packet, history) {
  if (history) return history.slice(0, 4).map(r => ({text: r.text, who: r.source_type, when: r.date, id: r.source_id, whole: r.text_state !== 'excerpt'}));
  const wanted = [...new Set((issue.text.match(/[\u3400-\u9fff]{2,}/gu) ?? []).flatMap(run => Array.from({length: run.length - 1}, (_, i) => run.slice(i, i + 2))))];
  return packet.current_evidence.filter(r => issue.current_evidence_ids.includes(r.id)).flatMap(record => {
    const made = 'content' in record ? quote(record, wanted, 900) : record;
    return (made?.excerpts ?? []).map(e => ({text: e.text.trim(), who: e.role ?? record.role, when: e.event_time ?? null, ...(e.tool ? {tool: e.tool} : {}), whole: false}));
  });
}
