// One reply is looked at once: by the word rules, by a small reviewer model, and against what the memory really holds.
//
//   const review = createReview({askModel, lookUp, settings});
//   const seen = await review.check({userMessage, reply, recent, tools});
//   if (seen.status === 'look') for (const {sentence, why, evidence} of seen.issues) ...
//
// The reply is held back until it has been looked at: what the user sees is the last version only.
// check() never throws and never rejects. It never asks the model that wrote the reply, stores nothing, retries nothing.
import {randomBytes} from 'node:crypto';
import {RULES} from './lib/review-rules.mjs';
import {buildDraftReviewInput, buildReviewWork, DRAFT_REVIEW_LIMITS, DraftReviewContractError} from './lib/contract.mjs';
import {bytes, compactContext, givenSources, attachmentPresence, object, searchedThisTurn, sourceCount, toolSources} from './lib/evidence.mjs';
import {FORBIDDEN, lookUpAll, readRecord, TOO_LONG, within} from './lib/ports.mjs';
import {answerSchema, INSTRUCTIONS, KINDS, question, readAnswer} from './lib/reviewer.mjs';
import {household, readSettings, toolIn} from './lib/settings.mjs';
import {basis, buildPacket, evidenceFor, guessMissed, material, readHistory} from './lib/verdict.mjs';
import {HISTORY_KINDS, wordRules} from './lib/word-rules.mjs';

export {FORBIDDEN, KINDS};
export const WHEN = ['every', 'past'];
const RECENT = 4, GIVEN = 40, NOTES = 2;
const MENTIONS = RULES.mentions.patterns.map(p => new RegExp(p, 'iu'));
const ORIGINAL_WORDS = ['不记得', '没印象', '手边没有', '翻不到', '没翻到', '没找到', '没搜到'];
const KEEP_VERSION = 'presend-reply-review-decision/v1';
const WHY = {
  current_conflict: '和用户刚说的话、或者工具的结果对不上', current_repeat: '用户已经答过，又问了一遍',
  current_unsupported: '没有回执，却说已经做了', history_dependency: '说了一件具体的旧事，翻到了相关的原话，要比一比',
  history_request: '用户在找以前的事，翻到了', denied: '说不记得，可是翻到了', guessed: '说是猜的，翻到了',
  asked_known: '问了用户早就说过的事', too_sweeping: '「一直、每次、从来」这类话，没翻到撑得住的原话',
  compare_past: '「一直、每次、从来」这类话，和翻到的原话比一比', forbidden: '用户说了不用翻以前的',
  rule_talk: '这句是说给规则听的，不是说给用户听的', note: '碰到了一张纸条'};
const LOOKED = {unknown: 'unavailable', not_run: 'forbidden', no_match: 'nothing_found'};

const one = (value, allowed, name) => { if (!allowed.includes(value)) throw TypeError(`${name} must be one of ${allowed.join(', ')}`); return value; };
const words = value => typeof value === 'string' && value.trim() !== '';
// A message as text: a string, or the blocks an API uses. Anything else has nothing to read.
// Half an emoji, left by a cut somewhere, is replaced by a mark of the same length.
const messageText = content => blocksText(content).toWellFormed();
const blocksText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(b => object(b) && typeof b.text === 'string').map(b => b.text).join('\n') : '';

export function createReview({askModel = null, lookUp = null, settings = {}, when = 'every', notes = [], modelMs = 20000, lookUpMs = 8000, watch = null} = {}) {
  for (const [name, fn] of [['askModel', askModel], ['lookUp', lookUp]]) if (fn !== null && typeof fn !== 'function') throw TypeError(name + ' must be a function');
  for (const [name, ms] of [['modelMs', modelMs], ['lookUpMs', lookUpMs]]) if (!Number.isFinite(ms) || ms <= 0) throw TypeError(name + ' must be a number of milliseconds');
  const base = {when: one(when, WHEN, 'when')};
  const own = readSettings(settings), engine = wordRules(household(own)), {fill} = engine;
  const isMemoryTool = toolIn(own.memoryTools), isOriginalTool = toolIn(own.originalTools);
  if (!Array.isArray(notes)) throw TypeError('notes must be a list');
  const pinned = notes.map((n, i) => {
    if (!Array.isArray(n?.when) || !n.when.length || !n.when.every(words) || !words(n.say)) throw TypeError(`notes[${i}] needs when: [words] and say: a line`);
    return {id: String(n.id ?? i), when: n.when, say: n.say.trim()};
  });
  const mentionsPast = (reply, user) => [reply, user].some(text => MENTIONS.some(p => p.test(text)))
    || engine.applyGuard({status: 'ok', plan: {route: 'pass', issues: []}}, reply, user).plan.route !== 'pass';

  // ------------------------------------------------------------ the reviewer model
  async function ask(input, signal, report) {
    let asked;
    try { asked = question(input); } catch (error) {
      report.model = {status: 'not_asked', error: error.code ?? 'input_invalid'};
      return {status: 'unavailable', plan: null};
    }
    const began = performance.now();
    report.model = {status: 'unavailable', chars: INSTRUCTIONS.length + asked.length};
    try {
      const answer = await within(stop => askModel({instructions: INSTRUCTIONS, input: asked, schema: answerSchema(input), signal: stop, timeoutMs: modelMs}), modelMs, signal, 'model');
      const plan = readAnswer(answer, input);
      report.model.status = 'ok';
      return {status: 'ok', plan};
    } catch (error) {
      const bad = error instanceof DraftReviewContractError;
      Object.assign(report.model, {error: bad ? 'model_bad_answer' : error.code ?? 'model_failed'}, bad ? {detail: error.code} : {});
      if (error.code === 'cancelled') throw error;
      return {status: 'unavailable', plan: null};
    } finally { report.model.ms = Math.round(performance.now() - began); }
  }

  // Never rejects: a review that fell over is a review that was not done, and the reply does not depend on it.
  async function check(turn, options) {
    const reply = typeof turn?.reply === 'string' ? turn.reply : '';
    const mode = {when: options?.when ?? base.when};
    const report = {...mode, model: {status: 'not_asked'}, lookUp: {status: 'not_needed'}, unproved: []};
    const stopped = error => outcome(reply, 'unchecked', {...report, error});
    try {
      if (!WHEN.includes(mode.when)) return stopped('bad_option');
      if (!object(turn)) return stopped('bad_turn');
      if (!words(reply)) return stopped('empty_reply');
      const spoken = messageText(turn.userMessage);
      const userMessage = words(spoken) ? spoken : turn.hasImage && !turn.hasFile ? '[用户只发了图片，没有写字]' : '[用户这一轮没有写字]';
      // Longer than this is not shown to the reviewer at all, and the word rules are not let loose on it either.
      if (bytes(reply.trim()) > DRAFT_REVIEW_LIMITS.maxDraftBytes) return stopped('reply_too_long');
      if (bytes(userMessage) > DRAFT_REVIEW_LIMITS.maxCurrentBytes) return stopped('user_message_too_long');
      return await look(mode, turn, reply, userMessage, report);
    } catch (error) {
      return stopped(['cancelled', 'model_timeout'].includes(error?.code) ? error.code : 'internal_error');
    }
  }

  // ------------------------------------------------------------ 看，翻
  async function look(mode, turn, reply, user, report) {
    const list = value => Array.isArray(value) ? value : [], draft = reply.trim().toWellFormed(), {signal} = turn;
    const {kept, omitted} = toolSources(list(turn.tools));
    const recent = list(turn.recent).filter(m => ['user', 'assistant'].includes(m?.role)).map(m => ({role: m.role, content: messageText(m.content)})).filter(m => words(m.content));
    const given = list(turn.given), read = given.slice(0, GIVEN).map((row, i) => readRecord(row, draft, i + 1, own));
    const sources = read.filter(r => r !== null && r !== TOO_LONG);
    const rows = [...recent.slice(-RECENT), ...kept, ...givenSources(sources), ...attachmentPresence(turn.hasImage,turn.hasFile)];
    const input = structuredClone(buildDraftReviewInput({current_user: user, draft, recent_context: compactContext(rows, user + '\n' + draft, isMemoryTool)}));
    input.coverage.recent_omitted_count = Math.max(0, omitted + (given.length - sources.length) + rows.length - input.recent_context.reduce((n, row) => n + sourceCount(row), 0));
    if (input.coverage.recent_omitted_count) report.notShown = input.coverage.recent_omitted_count;
    watch?.({input});

    let result, work = null;
    if (!askModel) { report.model = {status: 'not_configured'}; result = {status: 'unavailable', plan: null}; }
    else if (mode.when === 'past' && !mentionsPast(draft, user)) { report.model = {status: 'skipped'}; result = {status: 'ok', plan: {route: 'pass', issues: []}}; }
    else result = await ask(input, signal, report);
    try {
      result = engine.applyGuard(result, draft, user, searchedThisTurn(rows, isMemoryTool));
      if (result.status === 'ok') work = buildReviewWork(result.plan, input);
      watch?.({plan: result.plan});
    } catch (error) {
      if (!(error instanceof DraftReviewContractError)) throw error;
      report.model = {...report.model, status: 'unavailable', error: 'model_bad_answer', detail: error.code};
      result = {status: 'unavailable', plan: null};
    }
    if (result.dropped) report.dropped = result.dropped;
    // Only the caller can attest that all the tools were observed. An empty complete list means no tools ran.
    if (work) {
      const complete = turn.receiptsComplete === true && Array.isArray(turn.tools) && !omitted && !report.notShown;
      const missing = work.issues.filter(i => i.kind === 'current_unsupported' && !i.current_evidence_ids.length);
      if (!complete && missing.length) report.receiptsUnknown = missing.length;
      work = {...work, receipts_complete: complete};
    }

    let found = {status: work ? 'ok' : 'unavailable', answers: {}, review: {mode: work?.route === 'current_repair' ? 'current_repair' : 'present_skip', retrieval_status: 'not_run', retrieval_started: false, evidence: [], warnings: []}};
    if (work?.route === 'history_review') {
      const began = performance.now();
      found = await lookUpAll(lookUp, work.history_targets, {ms: lookUpMs, signal, userMessage: user, scope: work.recall_scope, settings: own});
      if (signal?.aborted) throw Object.assign(Error(), {code: 'cancelled'});
      const error = Object.values(found.answers).find(a => a.error)?.error ?? found.review.diagnostic?.error;
      report.lookUp = {status: LOOKED[found.review.retrieval_status] ?? found.review.retrieval_status, found: found.review.evidence.length, ms: Math.round(performance.now() - began), ...(error ? {error} : {}),
        each: Object.entries(found.answers).map(([query, a]) => ({query, status: a.status, found: a.evidence.length}))};
    }
    return settle({draft, reply, user, tools: list(turn.tools)}, result, work, found, report);
  }

  // ------------------------------------------------------------ 判
  function settle({draft, reply, user, tools}, result, work, found, report) {
    const say = {...RULES.say.before, miss_choice: RULES.say.miss_choice};
    const guard = result.name_guard;
    let why = {issues: [], needs: false, unresolved: [], failed: [], missed: []}, packed = null;
    if (work) {
      found = readHistory(found, work, guard, engine.FACT_RANK_WORDS);
      why = basis(work, found);
      const texts = list => [...new Set(list.map(i => i.text))];
      report.unproved = texts(why.unresolved.filter(i => !why.failed.includes(i)));
      // "We always do" with no word in it to search for goes by, but it is named: nobody has looked.
      const wordless = guard?.shared_past_skipped === 'no_terms' ? engine.sharedPastAssertions(draft, user).map(text => ({text})) : [];
      if (why.failed.length || why.forbiddenOnly.length || wordless.length) report.notLookedUp = texts([...why.failed, ...why.forbiddenOnly, ...wordless]);
      // It said 没找到, the lookup found nothing either: the sentence is true.
      const asked = guard?.required_queries ?? [];
      if (!why.current && found.review.retrieval_status === 'no_match' && asked.length && work.issues.every(i => /没找回|没找到/u.test(i.text) && asked.includes(i.query))) why.needs = false;
      if (why.needs) packed = buildPacket(work, found, why);
    }
    const guesses = found.review.reverse_recall?.queries ?? [], none = guesses.filter(q => found.answers[q].status === 'nothing_found');
    const recalled = guesses.length ? {none, found: none.length < guesses.length} : null;
    const talk = engine.ruleTalkSpans(draft, user);
    const hits = pinned.filter(n => n.when.some(w => draft.includes(w))).slice(0, NOTES).map(note => judge(note, draft, tools, recalled, why.failed.length > 0, say)).filter(Boolean);
    report.reason = [why.needs && 'review', talk.length && 'rule_talk', hits.length && 'note'].filter(Boolean).join('+') || 'none';

    // The caller's own characters, so that the sentence can be found and marked in the reply. Said twice: the first one.
    const lead = reply.length - reply.trimStart().length;
    const place = text => { const at = text ? draft.indexOf(text) : -1; return at < 0 ? {sentence: text, at} : {sentence: reply.slice(lead + at, lead + at + text.length), at: lead + at}; };
    const issues = why.needs ? why.issues.map(i => explain(i, guard, why, packed.packet, found, place)) : [];
    for (const {text} of talk) issues.push({...place(text), kind: 'rule_talk', why: WHY.rule_talk, evidence: []});
    for (const h of hits) issues.push({...place(h.word), kind: 'note', why: WHY.note, note: h.note.say, evidence: []});
    const reminder = hits.length ? '\n' + hits.map(h => `${h.note.say}\n（${h.reason}）`).join('\n') + '\n' : '';
    const talkLine = talk.length ? '\n' + engine.ruleTalkLead(talk, say.rule_talk) + '\n' : '';
    const done = (status, more) => outcome(reply, status, report, issues, more);

    if (why.needs && !packed.usable) { report.error = 'material_did_not_fit'; return done('unchecked'); }
    const miss = !why.needs && recalled && !recalled.found;
    if (!why.needs && !miss && !talk.length && !hits.length) {
      // "Nothing wrong" is only said when everything that should have been looked at was.
      report.error = report.model.error ?? (report.model.status === 'not_configured' ? 'model_not_configured' : why.failed.length ? report.lookUp.error ?? 'look_up_too_long' : result.status !== 'ok' ? result.error ?? 'model_failed' : report.dropped ? 'too_many_to_check' : undefined);
      if (report.error) return done('unchecked');
      delete report.error;
      return done(report.model.status === 'skipped' ? 'skipped' : 'clean');
    }
    const text = why.needs ? material(say, fill, packed.packet, found.answers) : '';
    const must = Boolean(talkLine || reminder || why.needs && why.missed.length), keep = must ? null : keepLine();
    const refusal = why.needs ? (reminder ? 'must_change' : why.missed.length ? 'must_change_shared_past' : 'must_change_rule_talk') : talkLine && !reminder ? 'must_change_rule_talk' : 'must_change';
    const missed = miss ? '\n' + guessMissed(say, fill, recalled.none) + '\n' : '';
    if (miss) report.reason = report.reason === 'none' ? 'guess_not_found' : report.reason + '+guess_not_found';
    return done('look', {keep, mustChange: must, prompt: () => text + missed + talkLine + reminder + '\n' + say.sealed + '\n' + (keep ? say.keep_or_replace + keep + '\n' : fill(say[refusal]) + '\n')});
  }

  function judge(note, draft, tools, recalled, down, say) {
    const word = note.when.find(w => draft.includes(w)), tell = say.notes;
    if (!note.say.includes('原话') && !note.when.some(w => ORIGINAL_WORDS.includes(w))) return {note, word, reason: fill(tell.word, {word})};
    // A note about the user's original words is kept once they were really opened; nobody is blamed for a memory that is down.
    if (down || tools.some(t => object(t) && t.ok !== false && isOriginalTool(t.name)) || recalled?.found) return null;
    return {note, word, reason: fill(recalled ? tell.host_missed : tell.unread)};
  }

  function explain(issue, guard, why, packet, found, place) {
    const asked = name => guard?.[name]?.includes(issue.query), past = HISTORY_KINDS.includes(issue.kind);
    const kind = !past ? issue.kind : why.forbiddenOnly.includes(issue) ? 'forbidden' : why.missed.includes(issue) ? 'too_sweeping' : guard?.shared_past_texts?.includes(issue.text) ? 'compare_past'
      : asked('required_queries') ? 'denied' : asked('guess_queries') ? 'guessed' : asked('fact_queries') ? 'asked_known' : issue.kind;
    return {...place(issue.text), kind, why: WHY[kind], evidence: evidenceFor(issue, packet, past ? found.answers[issue.query]?.evidence ?? [] : null)};
  }

  return Object.freeze({check, when: base.when, mentionsPast});
}

const keepLine = () => JSON.stringify({version: KEEP_VERSION, action: 'keep_original', token: randomBytes(18).toString('base64url')});
// Anything that looks like the one-time line but is not this turn's, or an answer meant for another protocol.
function stray(answer, keep) {
  if (answer.includes('presend-reply-review-decision/') || keep && answer.includes(JSON.parse(keep).token)) return true;
  try { const v = JSON.parse(answer); return v !== null && typeof v === 'object' && ['keep', 'replace', 'keep_original'].includes(v.action); } catch { return false; }
}
// The model did not copy the line but said the same in words.
const NOTHING = /^(?:我)?(?:这次|这里|确实|也)?(?:没有(?:什么)?(?:别的)?要(?:说|补充|更正|改)的|没什么(?:别的)?(?:要|好|可)(?:说|补充|更正|改)的|(?:没有|没)(?:什么)?问题|没事|(?:不用|不必|无需|不需要)(?:再)?(?:更正|修改|改|补充|补|说)(?:了|什么)?|保留(?:原[稿话文]|原样|不变)?|原(?:稿|话|文)?保留|keep)(?:了|吧|啦)?$/iu;
const saysNothing = text => text.length <= 24 && NOTHING.test(text.replace(/[\s。．.！!~～…「」“”"'（）()，,]/gu, ''));

// ---------------------------------------------------------------- what the caller holds
function outcome(reply, status, report, issues = [], {prompt = null, keep = null, mustChange = false} = {}) {
  const asWritten = decision => ({show: true, text: reply, decision}), refused = {show: false, text: null, decision: 'refused'};
  return Object.freeze({status, issues, report, mustChange,
    prompt: () => prompt ? prompt() : null,
    // The last look at what the model answered to prompt(): text is what goes out.
    finish(answer) {
      if (status !== 'look') return asWritten('as_written');
      const text = typeof answer === 'string' ? answer.trim() : '';
      if (keep && text === keep) return asWritten('kept');
      if (!text || stray(text, keep)) return refused;
      if (saysNothing(text) || text === reply.trim()) return mustChange ? refused : asWritten('kept');
      return {show: true, text: answer, decision: 'revised'};
    }});
}
