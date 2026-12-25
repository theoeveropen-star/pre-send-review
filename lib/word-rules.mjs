// Host-side word rules on a draft: which sentences must be looked up, which were said to the rule instead of to the user.
// Rules only: no model, no retrieval, no fact inference. Words, shapes, limits and the reason for each rule are in
// review_rules.json.
import {RULES, anyOf, escapeRe, fillWith, patternWith} from './review-rules.mjs';

export const HISTORY_KINDS = ['history_dependency', 'history_request'];

// Every quoted passage of the text, replaced. The same ones text.quote in the rules describes.
const CLOSES = {'「': '」', '“': '”', '"': '"', '『': '』', '‘': '’'};
function replaceQuotes(text, by) {
  const next = {};
  const after = (mark, at) => (next[mark] === undefined || next[mark] >= 0 && next[mark] < at ? next[mark] = text.indexOf(mark, at) : next[mark]);
  let out = '', last = 0;
  for (const {0: open, index} of text.matchAll(/[「“"『‘]/gu)) {
    if (index < last) continue;
    const end = after(CLOSES[open], index + 1), line = open === '"' ? after('\n', index + 1) : -1;
    if (end < 0 || line >= 0 && line < end) continue;
    out += text.slice(last, index) + by(text.slice(index, end + 1));
    last = end + 1;
  }
  return out + text.slice(last);
}

// One engine per set of forms of address. Everything inside is pure.
export function wordRules(HOUSEHOLD) {
const fill = fillWith(HOUSEHOLD), pattern = patternWith(fill);
const {text: TEXT, denial: DENY, guess: GUESS, fact_question: FACT, shared_past: PAST, rule_talk: TALK} = RULES;
const SENTENCE = pattern(TEXT.sentence, 'g'), WORD = pattern(TEXT.word, 'g'), HAS_WORD = pattern(TEXT.word);
const CLAUSE = pattern(TEXT.clause), TERM = pattern(TEXT.term, 'g');
const BLOCKQUOTE = pattern(TEXT.blockquote), FENCE = pattern(TEXT.fence), CODE = pattern(TEXT.code, 'g');

const executable = query => typeof query === 'string' && HAS_WORD.test(query);
const sentencesOf = text => text.match(SENTENCE) ?? [];
const clausesOf = sentence => sentence.split(CLAUSE).filter(clause => clause.trim());
const unique = values => [...new Set(values)];
function strip(value, chars) {
  const set = new Set(chars); let a = 0, b = value.length;
  while (a < b && set.has(value[a])) a++;
  while (b > a && set.has(value[b - 1])) b--;
  return value.slice(a, b);
}
const lookup = (text, query, kind = 'history_dependency', evidence = []) =>
  ({text, kind, current_evidence_ids: evidence, query});
// [[name, words]] -> matcher, and the name of the row that matched.
function attributes(table) {
  const words = table.map(([, pattern]) => `(${pattern})`).join('|');
  return {find: new RegExp(words, 'u'), whole: new RegExp(`^(?:${words})$`, 'u'),
    name: match => table[match.slice(1).findIndex(group => group !== undefined)][0]};
}
// At most one lookup per query and per sentence, in the given order.
function distinct(items, limit) {
  const kept = [], seen = new Set();
  for (const item of items) {
    if (seen.has(item.query) || kept.some(k => k.text === item.text)) continue;
    seen.add(item.query); kept.push(item);
  }
  return kept.slice(0, limit);
}

// ---------------------------------------------------------------- 说「不记得」
const DENIES = pattern(DENY.says), NAMES = DENY.name_patterns.map(p => pattern(p, 'g')), NAME_EDGES = pattern(DENY.name_edges);

function cleanName(value) {
  value = strip(value, DENY.name_strip);
  for (let i = 0; i < 3; i++) value = value.replace(NAME_EDGES, '').trim();
  const size = Array.from(value).length;
  return size > 1 && size <= 64 && executable(value) ? value : '';
}

function denialTargets(draft) {
  const found = [];
  for (const sentence of sentencesOf(draft)) {
    if (!DENIES.test(sentence)) continue;
    const names = unique(NAMES.flatMap(shape => [...sentence.matchAll(shape)].map(m => cleanName(m[1]))));
    for (const name of names) if (name && !DENIES.test(name)) found.push(lookup(sentence, name));
  }
  return found.slice(0, DENY.limit);
}

// ---------------------------------------------------------------- 承认是猜的、没翻
const ADMITS = pattern(GUESS.says), ADMITS_ALL = pattern(GUESS.says, 'g'), NOT_ADMITS = pattern(GUESS.not);
const FILLER = anyOf(GUESS.filler), ATTR = attributes(GUESS.attributes);
const ATTR_NAMES = new Set(GUESS.attributes.map(([name]) => name));
const admits = clause => ADMITS.test(clause) && !NOT_ADMITS.test(clause);

// What the clause is about, in the words the records answer with.
function subjectOf(clause) {
  const terms = clause.replace(ADMITS_ALL, ' ').replace(FILLER, ' ').match(TERM) ?? [];
  return unique(terms.map(term => { const m = ATTR.whole.exec(term); return m ? ATTR.name(m) : term; })).slice(0, 3);
}
// Add the attribute that the draft or the user's message puts right after the subject. Every place is read, but only its next
// ten characters: a reply stuck in a loop has thousands of places.
function withAskedAttribute(terms, draft, user, seen) {
  const subject = terms.find(t => !ATTR_NAMES.has(t));
  if (subject === undefined) return terms;
  if (!seen.has(subject)) {
    const found = new Set();
    for (const text of [draft, user])
      for (let at = text.indexOf(subject); at >= 0; at = text.indexOf(subject, at + subject.length)) {
        const after = at + subject.length;
        const match = ATTR.find.exec(Array.from(text.slice(after, after + 20)).slice(0, 10).join(''));
        if (match) found.add(ATTR.name(match));
      }
    seen.set(subject, [...found]);
  }
  return unique([...terms, ...seen.get(subject)]).slice(0, 3);
}

// The subject is in the admitting clause itself, else in the nearest earlier clause that has words. A clause farther
// back counts only when its words also appear in the user's message or twice in the draft.
function guessTargets(draft, user = '') {
  const found = [], seen = new Map(), count = new Map();
  const twice = term => { if (!count.has(term)) count.set(term, draft.split(term).length > 2); return count.get(term); };
  for (const sentence of sentencesOf(draft).filter(admits)) {
    const clauses = clausesOf(sentence), owned = clauses.map(admits);
    let words = -1;  // the nearest earlier clause that has words
    const about = new Map(), termsOf = j => { if (!about.has(j)) about.set(j, subjectOf(clauses[j])); return about.get(j); };
    const speaking = clauses.map((_, j) => j).filter(j => !owned[j] && termsOf(j).length);
    clauses.forEach((clause, i) => {
      while (words + 1 < speaking.length && speaking[words + 1] < i) words++;
      if (!owned[i]) return;
      let terms = termsOf(i), nearest = true;
      const own = terms.length > 0;
      if (!own) for (let k = words; k >= 0; k--) {
        terms = termsOf(speaking[k]);
        if (nearest || terms.some(t => user.includes(t) || twice(t))) break;
        nearest = false; terms = [];
      }
      if (!terms.length) return;
      const query = withAskedAttribute(terms, draft, user, seen).join(' ');
      const named = query.split(' ').some(t => user.includes(t));
      found.push({rank: (named ? 0 : 2) + (own ? 0 : 1), item: lookup(sentence.trim(), query)});
    });
  }
  return distinct(found.sort((a, b) => a.rank - b.rank).map(row => row.item), GUESS.limit);
}

// ---------------------------------------------------------------- 反问用户早说过的事
const ASKED = attributes(FACT.attributes);
const [ASKS, PRONOUN, LEAD, TAIL, NOTHING_NAMED, HAN_NAME, NOT_A_NAME, INTRODUCES] =
  ['asks', 'pronoun', 'lead', 'tail', 'nothing_named', 'han_name', 'not_a_name', 'introduces'].map(k => pattern(FACT[k]));
const [QUOTED, LATIN, DOUBLED] = ['quoted_name', 'latin_name', 'doubled_name'].map(k => pattern(FACT[k], 'g'));
const OWNERS = new Set(HOUSEHOLD.owners), LATIN_STOP = new Set(FACT.latin_not_names), DOUBLED_STOP = new Set(FACT.doubled_not_names);
const FACT_RANK_WORDS = FACT.rank_words;

// Strong names in order: quoted, capitalized Latin, doubled like 豆豆. Never the two people themselves.
function namesIn(text) {
  const found = [...text.matchAll(QUOTED)].map(m => [m.index + m[0].indexOf(m[1]), m[1]]);
  for (const m of text.matchAll(LATIN)) if (!LATIN_STOP.has(m[0])) found.push([m.index, m[0]]);
  for (const m of text.matchAll(DOUBLED)) if (!DOUBLED_STOP.has(m[1])) found.push([m.index, m[0]]);
  return found.sort((a, b) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([, name]) => name).filter(name => !OWNERS.has(name));
}
// The clause's own topic right before the asked attribute (豆花是什么颜色呀).
function plainName(prefix) {
  const rest = prefix.replace(LEAD, '').replace(TAIL, '');
  return HAN_NAME.test(rest) && !OWNERS.has(rest) && !NOT_A_NAME.test(rest) ? rest : null;
}
// The user's current message brings this subject in for the first time.
function justIntroduced(subject, user) {
  for (let at = user.indexOf(subject); at >= 0; at = user.indexOf(subject, at + 1))
    if (INTRODUCES.test(Array.from(user.slice(Math.max(0, at - 24), at)).slice(-12).join(''))) return true;
  return false;
}
// A name in the asking clause; with 她/他/它 or nothing there, the nearest name before it, then the user's message.
function askedSubject(sentences, index, clauses, i, prefix, user) {
  const own = namesIn(prefix).at(-1) ?? plainName(prefix);
  if (own !== null || !(PRONOUN.test(clauses[i]) || NOTHING_NAMED.test(prefix.replace(LEAD, '')))) return own;
  const earlier = [...(index ? clausesOf(sentences[index - 1]) : []), ...clauses.slice(0, i)];
  for (const text of [...earlier.reverse(), user]) {
    const name = namesIn(text).at(-1);
    if (name) return name;
  }
  return null;
}

// Questions asking the user's a lasting attribute of a named subject. The query is the bare name.
function factQuestionTargets(draft, user = '') {
  const sentences = sentencesOf(draft), found = [], fresh = new Map(), told = new Map();
  const told_at = (subject, attr) => {
    const key = subject + '\n' + attr;
    if (!told.has(key)) {
      const stated = new RegExp(`${escapeRe(subject)}[^。！？!?\\n]{0,12}?(?:${FACT.stated[attr]})`, 'u');
      told.set(key, sentences.flatMap((s, j) => !ASKS.test(s) && stated.test(s) ? [j] : []).slice(0, 2));
    }
    return told.get(key);
  };
  sentences.forEach((sentence, index) => {
    if (!ASKS.test(sentence)) return;
    const clauses = clausesOf(sentence);
    for (let i = 0; i < clauses.length; i++) {
      const match = ASKED.find.exec(clauses[i]);
      if (!match) continue;
      const attr = ASKED.name(match);
      const subject = askedSubject(sentences, index, clauses, i, clauses[i].slice(0, match.index), user);
      if (subject !== null && !fresh.has(subject)) fresh.set(subject, justIntroduced(subject, user));
      if (subject === null || fresh.get(subject)) continue;
      if (told_at(subject, attr).some(j => j !== index)) continue;
      found.push({...lookup(sentence.trim(), subject), attr});
      break;
    }
  });
  return distinct(found, FACT.limit);
}

// ---------------------------------------------------------------- 断言我们的往事
const [VERIFY, VERIFY_ALONE, PAST_ASKS, VERIFYING_ASSERTS, HONEST, HYPOTHETICAL, SHARED, PAST_CLAUSE, FUTURE_BEFORE, FUTURE_AFTER, QUESTION] =
  ['verify', 'verify_alone', 'asks', 'asserts_when_verifying', 'honest', 'hypothetical', 'subject', 'clause', 'future_before', 'future_after', 'question']
    .map(k => pattern(PAST[k]));
const [ASSERTS, REPORTED, NOT_LETTERS, HAN_RUN, LATIN_RUN] =
  ['asserts', 'reported_speech', 'not_letters', 'han_run', 'latin_run'].map(k => pattern(PAST[k], 'g'));
const HABITS = new Set(PAST.habits), STOP = anyOf([...PAST.stop, ...PAST.more_stop]), STOP_LOOSE = anyOf(PAST.stop);
const DOMAIN = anyOf([...PAST.domain_words, ...HOUSEHOLD.domain_words]);
const unquote = text => replaceQuotes(text, () => ' ');
// Letters only, we/you/I folded: 你从来不凶我 and 我从来不凶你 are the same words.
const letters = text => text.replace(NOT_LETTERS, '').toLowerCase().replace(/我们|咱们|你|我/gu, m => m.length === 2 ? '\x01' : '\x02');

// The user's message asks to confirm something about our shared past.
const sharedPastVerifying = user => sentencesOf(unquote(user ?? ''))
  .some(s => VERIFY.test(s) && (VERIFY_ALONE.test(s) || PAST_ASKS.test(s)));

// An assertion word in a clause about us, that is neither a plan nor the user's own words back.
function asserting(text, herStatements) {
  for (const clause of unquote(text.replace(REPORTED, '')).split(PAST_CLAUSE)) {
    if (!SHARED.test(clause)) continue;
    for (const match of clause.matchAll(ASSERTS)) {
      const word = letters(match[0]);
      if (HABITS.has(word) && (FUTURE_BEFORE.test(clause.slice(Math.max(0, match.index - 12), match.index))
          || FUTURE_AFTER.test(clause.slice(match.index + match[0].length)))) continue;
      const core = letters(clause.slice(match.index, match.index + 200)).slice(0, word.length + 4);
      if (core.length >= 3 && herStatements.includes(core)) continue;
      return true;
    }
  }
  return false;
}

// Exact draft sentences asserting our shared past; while the user verifies, a wider word list counts too.
function sharedPastAssertions(draft, user = '') {
  const verifying = sharedPastVerifying(user), found = [];
  const hers = sentencesOf(user ?? '').filter(s => !PAST_ASKS.test(s.trim()) && !VERIFY_ALONE.test(s)).map(letters).join('|');
  for (const line of draft.split('\n')) {
    if (BLOCKQUOTE.test(line)) continue;
    for (const sentence of sentencesOf(line)) {
      const text = sentence.trim(), bare = unquote(text).trim();
      if (!text || found.includes(text) || HONEST.test(text) || HYPOTHETICAL.test(bare) || QUESTION.test(bare)) continue;
      if ((verifying && VERIFYING_ASSERTS.test(bare)) || asserting(text, hers)) found.push(text);
    }
  }
  return found;
}

// House topics first, then Latin words and 2-4 character pieces of what is left.
function searchWords(text, stop) {
  const topics = unique(text.match(DOMAIN) ?? []);
  for (const word of topics) text = text.split(word).join(' ');
  text = text.replace(stop, ' ');
  const pieces = (text.match(HAN_RUN) ?? []).flatMap(run =>
    Array.from({length: Math.ceil(run.length / 4)}, (_, i) => run.slice(i * 4, i * 4 + 4)));
  return [...topics, ...(text.match(LATIN_RUN) ?? []), ...pieces.filter(p => p.length >= 2)];
}
// Content words of the user's question and the claim, at most four; fewer than two is no question at all.
function sharedPastQuery(user, claim) {
  let terms = unique(searchWords(unquote(user ?? '') + '\n' + unquote(claim), STOP));
  if (terms.length < 2) terms = unique([...terms, ...searchWords(unquote(claim), STOP_LOOSE)]);
  terms = terms.slice(0, PAST.terms);
  return terms.length >= 2 ? terms.join(' ') : '';
}

function sharedPastScan(draft, user = '') {
  const claims = sharedPastAssertions(draft, user), first = new Map();
  if (!claims.length) return {targets: [], skipped: null, trigger: null};
  for (const claim of claims) {
    const query = sharedPastQuery(user, claim);
    if (query && !first.has(query)) first.set(query, claim);
    if (first.size >= PAST.limit) break;
  }
  const targets = [...first].map(([query, claim]) => lookup(claim, query, 'history_request', ['u0'])).slice(0, PAST.limit);
  return {targets, skipped: targets.length ? null : 'no_terms',
    trigger: sharedPastVerifying(user) ? 'verify+assertion' : 'assertion'};
}

// ---------------------------------------------------------------- 对规则说的尾巴
const RULE_TALK = pattern(TALK.says, 'g'), PARENTHESIS = pattern(TALK.parenthesis, 'g'), TALK_CLAUSE = pattern(TALK.clause, 'g');
const blank = match => ' '.repeat(match.length);

// [row, line, masked]: the assistant's own lines; code, > quotes and quoted words blanked at the same length.
function* ownLines(text) {
  let fence = false, row = -1;
  for (const line of String(text ?? '').split('\n')) {
    row++;
    if (FENCE.test(line)) fence = !fence;
    else if (!fence && !BLOCKQUOTE.test(line)) yield [row, line, replaceQuotes(line.replace(CODE, blank), blank)];
  }
}
// [start, end] of the last clause that has words.
function lastClause(body) {
  let last = null, start = 0;
  for (const [end, after] of [...[...body.matchAll(TALK_CLAUSE)].map(m => [m.index, m.index + m[0].length]), [body.length, body.length]]) {
    if (strip(body.slice(start, end), TALK.trim)) last = [start, end];
    start = after;
  }
  return last;
}

// [{text, word}] for brackets and sentence tails that report to the rule instead of talking to the user.
function ruleTalkSpans(draft, user = '') {
  const found = []; user ??= '';
  const add = (line, masked, start, end) => {
    const word = [...masked.slice(start, end).matchAll(RULE_TALK)].map(m => m[0]).find(w => !user.includes(w));
    const text = strip(line.slice(start, end), TALK.trim);
    if (word && text && found.length < TALK.limit && !found.some(f => f.text === text)) found.push({text, word});
  };
  for (const [, line, masked] of ownLines(draft)) {
    for (const m of masked.matchAll(PARENTHESIS)) add(line, masked, m.index, m.index + m[0].length);
    const bare = masked.replace(PARENTHESIS, blank);
    for (const s of bare.matchAll(SENTENCE)) {
      const last = lastClause(s[0].replace(/[。！？!?]+$/u, ''));
      if (last) add(line, bare, s.index + last[0], s.index + last[1]);
    }
  }
  return found;
}
function ruleTalkLead(spans, lead) {
  if (!spans.length) return '';
  const short = spans.map(({text}) => { const chars = Array.from(text); return chars.length > 40 ? chars.slice(0, 40).join('') + '…' : text; });
  return `${fill(lead)}「${short.join('」「')}」`;
}

// ---------------------------------------------------------------- 补进审查模型的结论
// The provider may send an empty question; ask with words of the sentence instead, or fail.
function executableQueries(issues) {
  for (const issue of issues) {
    if (!HISTORY_KINDS.includes(issue.kind) || executable(issue.query)) continue;
    issue.query = denialTargets(issue.text)[0]?.query ?? (issue.text.match(WORD) ?? []).join(' ').slice(0, 128);
    if (!executable(issue.query)) return false;
  }
  return true;
}

// Add the host's own lookups to the provider's plan. The provider's diagnostics stay as they came. searched: the assistant
// already looked in the memory this turn, so its claims about the shared past are not looked up again.
function applyGuard(result, draft, user = '', searched = false) {
  const fresh = (items, ...earlier) => items.filter(i => !earlier.flat().some(t => i.query === t.query || i.text === t.text));
  const denials = denialTargets(draft), guesses = fresh(guessTargets(draft, user), denials);
  const facts = fresh(factQuestionTargets(draft, user), denials, guesses);
  const scan = sharedPastScan(draft, user), shared = searched ? [] : fresh(scan.targets, denials, guesses, facts);
  const skipped = searched && scan.targets.length ? 'searched_this_turn' : scan.skipped;
  const lookups = [...denials, ...guesses, ...facts.map(({attr, ...f}) => f), ...shared];
  if (result?.status !== 'ok' && !lookups.length) return result;
  result = structuredClone(result);
  const plan = result.plan ?? {route: 'pass', issues: []};
  let issues = structuredClone(plan.issues ?? []);
  if (!executableQueries(issues))
    return {...result, status: 'unavailable', error: 'history_retrieval_failed_empty_query', plan: null, work: null};
  const added = new Set(), history = i => HISTORY_KINDS.includes(i.kind);
  for (const item of lookups.reverse()) {
    // A sentence the provider already sends to history keeps its own query: the contract refuses a second one.
    if (issues.some(i => history(i) && (i.query === item.query || i.text === item.text))) continue;
    issues.unshift(item); added.add(item.query);
  }
  const all = issues, first = [...all.filter(i => !history(i)), ...all.filter(history)].slice(0, 4);
  plan.issues = issues = all.filter(i => first.includes(i));
  plan.route = issues.some(history) ? 'history_review' : issues.length ? 'current_repair' : 'pass';
  const asked = x => added.has(x.query) && issues.some(i => i.query === x.query);
  // A claim the provider already sends to history keeps the provider's query and still counts as a shared-past claim.
  const sent = new Map();
  for (const claim of shared) {
    const same = issues.find(i => i.text === claim.text && history(i));
    if (same && !sent.has(same.query)) sent.set(same.query, same.text);
  }
  return {...result, status: 'ok', plan, dropped: all.length - issues.length, name_guard: {required_queries: denials.map(x => x.query), provider_status: result.status,
    guess_queries: guesses.filter(asked).map(x => x.query), fact_queries: facts.filter(asked).map(x => x.query),
    fact_attrs: facts.filter(asked).map(x => x.attr),
    ...(sent.size ? {shared_past_queries: [...sent.keys()], shared_past_texts: [...sent.values()]} : {}),
    ...(skipped ? {shared_past_skipped: skipped} : {}),
    ...(scan.trigger && (sent.size || skipped) ? {shared_past_trigger: scan.trigger} : {})}};
}

return {fill, ruleTalkLead, replaceQuotes, executable, denialTargets, guessTargets, FACT_RANK_WORDS, factQuestionTargets, sharedPastVerifying, sharedPastAssertions, sharedPastQuery, sharedPastScan, ruleTalkSpans, applyGuard};
}
