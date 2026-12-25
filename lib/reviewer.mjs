// The question for the reviewer model, and how its short answer is read. The model points at numbered pieces of the reply
// and never repeats them; a piece it misquoted could not be found again.
import {readFileSync} from 'node:fs';
import {buildReviewWork, DraftReviewContractError, DRAFT_REVIEW_LIMITS, validateDraftReviewPlan} from './contract.mjs';
import {bytes} from './evidence.mjs';
import {HISTORY_KINDS} from './word-rules.mjs';

export const INSTRUCTIONS = readFileSync(new URL('./reviewer-instructions.txt', import.meta.url), 'utf8');
export const PLAN_VERSION = 'presend-span-plan/v1';
export const KINDS = ['current_conflict', 'current_repeat', 'current_unsupported', ...HISTORY_KINDS];
const SPAN_BYTES = 4096, SPANS = 128, ANSWER_BYTES = 8192, QUERY_CHARS = 128;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const invalid = (code = 'invalid_span_plan') => { throw new DraftReviewContractError(code); };

// The whole reply as numbered pieces: joined again they are the reply, character for character.
export function numbered(reply) {
  let spans = [];
  for (const line of reply.match(/[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029])|[^\n\r\v\f\x1c-\x1e\x85\u2028\u2029]+/gu) ?? []) {
    const pieces = bytes(line) <= SPAN_BYTES ? [line]
      : line.match(/.+?(?:[。！？!?；;]["”’」』)]*[ \t]*|[.](?=\s|$)["”’」』)]*[ \t]*|(?=\n?$))/gsu) ?? [];
    if (pieces.join('') !== line) invalid('reply_sentence_too_long');
    for (const piece of pieces) {
      if (bytes(piece) > SPAN_BYTES) invalid('reply_sentence_too_long');
      if (!piece.trim() && spans.length && bytes(spans.at(-1) + piece) <= SPAN_BYTES) spans[spans.length - 1] += piece;
      else spans.push(piece);
    }
  }
  while (spans.length > 1 && !spans[0].trim() && bytes(spans[0] + spans[1]) <= SPAN_BYTES) spans.splice(0, 2, spans[0] + spans[1]);
  if (!spans.length || spans.join('') !== reply || spans.some(s => !s.trim()) || spans.length > SPANS) invalid('reply_too_many_lines');
  let spare = SPANS - spans.length;
  return spans.flatMap(span => {
    const sentences = span.split(/(?<=[。！？!?；;])(?=[^。！？!?；;”’」』)\s])/u);
    if (sentences.length - 1 > spare || sentences.some(s => !s.trim())) return [span];
    spare -= sentences.length - 1;
    return sentences;
  });
}

export function question(input) {
  validateDraftReviewPlan({route: 'pass', issues: []}, input);
  const {content, ...draft} = input.draft;
  return JSON.stringify({...input, draft: {...draft,
    segments: numbered(content).map((text, i) => ({id: 's' + i, content: text})), projection_version: PLAN_VERSION}});
}

// For models that can be held to a schema. The answer is checked again here either way.
export function answerSchema(input) {
  const ids = [input.current_user.id, ...input.recent_context.map(row => row.id)], spans = numbered(input.draft.content).map((_, i) => 's' + i);
  const issue = (kinds, q) => ({type: 'object', additionalProperties: false, required: ['s', 'k', 'e', 'q'], properties: {
    s: {type: 'string', enum: spans}, k: {type: 'string', enum: kinds}, e: {type: 'array', items: {type: 'string', enum: ids}}, q}});
  return {type: 'object', additionalProperties: false, required: ['v', 'scope', 'issues'], properties: {v: {type: 'integer', enum: [2]},
    scope: {type: 'string', enum: ['work', 'life', 'shared']}, issues: {type: 'array', items: {anyOf: [
      issue(KINDS.slice(0, 3), {type: 'string', enum: ['']}), issue(KINDS.slice(3), {type: 'string'})]}}}};
}

// A model without a JSON mode likes to wrap its answer in one code fence.
function unfenced(text) {
  const lines = text.trim().split('\n');
  return lines.length > 2 && /^```[a-z]*\s*$/u.test(lines[0]) && lines.at(-1).trim() === '```' ? lines.slice(1, -1).join('\n') : text;
}
// JSON.parse lets the last of two equal keys win: "issues" said once with a problem and once empty would read as fine.
const keysWritten = text => [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)].filter(m => m[1]).length;
const routeFor = issues => issues.some(i => HISTORY_KINDS.includes(i.kind)) ? 'history_review' : issues.length ? 'current_repair' : 'pass';

// Every item is checked on its own first, so a good one never rescues a bad one; then the same sentence listed twice
// becomes one problem with both questions.
export function readAnswer(raw, input) {
  if (typeof raw !== 'string' || bytes(raw) > ANSWER_BYTES) invalid();
  let value;
  const text = unfenced(raw);
  try { value = JSON.parse(text); } catch { invalid(); }
  if (!object(value) || Object.keys(value).sort().join() !== 'issues,scope,v' || value.v !== 2
      || !['work', 'life', 'shared'].includes(value.scope) || !Array.isArray(value.issues) || value.issues.length > 4
      || keysWritten(text) !== 3 + 4 * value.issues.length || !/"v"\s*:\s*2\s*[,}]/u.test(text)) invalid();
  const pieces = numbered(input.draft.content), merged = new Map();
  for (const item of value.issues) {
    const at = object(item) && typeof item.s === 'string' ? /^s(\d+)$/u.exec(item.s) : null, text = at && 's' + +at[1] === item.s ? pieces[+at[1]] : undefined;
    if (text === undefined || Object.keys(item).sort().join() !== 'e,k,q,s' || !KINDS.includes(item.k)
        || !Array.isArray(item.e) || typeof item.q !== 'string' || Array.from(item.q).length > QUERY_CHARS) invalid();
    // A model may leave the question empty: then the sentence itself is the question.
    const query = HISTORY_KINDS.includes(item.k) && !item.q.trim() ? Array.from(text.split(/\s+/u).filter(Boolean).join(' ')).slice(0, QUERY_CHARS).join('') : item.q;
    const issue = {text, kind: item.k, current_evidence_ids: item.e, query};
    const [checked] = validateDraftReviewPlan({route: routeFor([issue]), issues: [issue], recall_scope: value.scope}, input).issues;
    const key = JSON.stringify([text, item.k]), same = merged.get(key);
    if (!same) { merged.set(key, checked); continue; }
    same.current_evidence_ids.push(...checked.current_evidence_ids.filter(id => !same.current_evidence_ids.includes(id)));
    const both = same.query + ' ' + checked.query;
    if (!same.query.includes(checked.query) && bytes(both) <= DRAFT_REVIEW_LIMITS.maxQueryBytes) same.query = both;
  }
  const issues = [...merged.values()];
  return validateDraftReviewPlan({route: routeFor(issues), issues, recall_scope: value.scope}, input);
}
export {buildReviewWork};
