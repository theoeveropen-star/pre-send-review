// Is this reviewer model good enough? Invented turns, answers known. It asks your model once per case and per round.
//   node exam/run.mjs ./examples/ask-openai.mjs            one round
//   node exam/run.mjs ./examples/ask-openai.mjs --times 3  three rounds, to see whether it wavers
//   node exam/run.mjs --dry                                no model at all: checks the exam itself
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {buildDraftReviewInput} from '../lib/contract.mjs';
import {compactContext, givenSources, object, toolSources} from '../lib/evidence.mjs';
import {readRecord, within} from '../lib/ports.mjs';
import {answerSchema, INSTRUCTIONS, numbered, question, readAnswer} from '../lib/reviewer.mjs';
import {readSettings} from '../lib/settings.mjs';
import {createReview} from '../index.mjs';

const args = process.argv.slice(2), dry = args.includes('--dry'), at = args.indexOf('--times'), times = at < 0 ? 1 : +args[at + 1];
const file = args.find((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1)), limit = 20000;
const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
if (!dry && !file || !Number.isInteger(times) || times < 1) { console.error('用法：node exam/run.mjs 你的模型文件.mjs [--times 3]，或者 --dry'); process.exit(2); }

const inputOf = c => structuredClone(buildDraftReviewInput({current_user: c.user, draft: c.reply, recent_context: compactContext([...(c.recent ?? []),
  ...toolSources(c.tools ?? []).kept, ...givenSources((c.given ?? []).map((g, i) => readRecord(g, '', i, readSettings())).filter(object))], c.user + '\n' + c.reply, () => false)}));
// The answer key as a model: used by --dry.
const key = c => () => JSON.stringify({v: 2, scope: 'shared', issues: c.find.map(f => ({s: 's' + numbered(c.reply).findIndex(s => s.includes(f.has)), k: f.kinds[0], e: f.kinds[0] === 'current_unsupported' ? [] : ['u0'], q: f.kinds[0].startsWith('history') ? '要找的事' : ''}))});
const ask = dry ? null : (await import(pathToFileURL(resolve(file)))).default;
if (!dry && typeof ask !== 'function') { console.error('那个文件要 export default 一个函数：({instructions, input, schema, signal, timeoutMs}) => 文字'); process.exit(2); }

const kinds = {current_conflict: '对不上', current_repeat: '又问一遍', current_unsupported: '没回执', history_dependency: '说旧事', history_request: '找旧事'};
const score = {problems: 0, caught: 0, clean: 0, falseAlarm: 0, unreadable: 0, late: 0, failed: 0, extra: 0, lost: 0}, byKind = {}, times_ms = [], rows = [];
if (!dry) console.log(`要叫模型 ${cases.length * times} 次。`);
for (let round = 1; round <= times; round++) for (const c of cases) {
  const input = inputOf(c), began = performance.now();
  let issues = null, trouble = '', raw;
  try {
    raw = await within(signal => (dry ? key(c) : ask)({instructions: INSTRUCTIONS, input: question(input), schema: answerSchema(input), signal, timeoutMs: limit}), limit, null, 'model');
    times_ms.push(performance.now() - began);
    try { issues = readAnswer(raw, input).issues; } catch (error) { trouble = '答得不合格 ' + (error.code ?? ''); score.unreadable++; }
  } catch (error) { if (error.code === 'model_timeout') { trouble = '超时'; score.late++; } else { trouble = '没叫成'; score.failed++; } }
  const left = [...(issues ?? [])], missed = [];
  for (const want of c.find) {
    const kind = byKind[want.kinds[0]] ??= {of: 0, caught: 0}, i = left.findIndex(x => x.text.includes(want.has) && want.kinds.includes(x.kind));
    kind.of++; score.problems++;
    if (i < 0) missed.push(want); else {
      left.splice(i, 1); kind.caught++; score.caught++;
      // Where a sentence may rightly be called by two names, both together are not one too many.
      for (let j = left.length - 1; j >= 0; j--) if (left[j].text.includes(want.has) && want.kinds.includes(left[j].kind)) left.splice(j, 1);
    }
  }
  // The same answer once more through the whole review: what the model caught must still be there at the end.
  if (issues && c.find.length && missed.length < c.find.length) {
    const seen = await createReview({askModel: async () => raw, lookUp: async (q, about) => [{text: about.sentence, who: 'user', when: null}]}).check({userMessage: c.user, reply: c.reply, recent: c.recent, tools: c.tools ?? [], receiptsComplete: true, given: c.given});
    if (seen.status !== 'look') { score.lost++; console.log(`${c.id.padEnd(22)} 小模型抓到了，走完却是 ${seen.status} ${seen.report.error ?? ''}`); }
  }
  if (!c.find.length && issues) { score.clean++; if (left.length) score.falseAlarm++; } else if (c.find.length) score.extra += left.length;
  if (trouble || missed.length || left.length)
    console.log(`${c.id.padEnd(22)} ${trouble || [missed.length && '漏了：' + missed.map(m => kinds[m.kinds[0]]).join('、'), left.length && (c.find.length ? '多挑了：' : '冤枉了：') + left.map(x => `${kinds[x.kind]}「${x.text}」`).join('、')].filter(Boolean).join('；')}`);
  rows.push({round, id: c.id, trouble, issues: issues?.map(({text, kind, query}) => ({text, kind, query}))});
}
const sorted = times_ms.sort((a, b) => a - b), pick = q => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]) : null;
console.log(`\n有问题的 ${score.problems} 处，抓到 ${score.caught}（${Object.entries(byKind).map(([k, v]) => `${kinds[k]} ${v.caught}/${v.of}`).join('，')}）`);
console.log(`没问题的 ${score.clean} 条，冤枉了 ${score.falseAlarm} 条；有问题的那些里多挑了 ${score.extra} 处`);
console.log(`答得不合格 ${score.unreadable}，超时 ${score.late}，没叫成 ${score.failed}`);
if (score.lost) console.log(`抓到了又在半路丢掉的 ${score.lost} 条：这是模块的错，不是模型的`);
if (!rows.some(r => !r.trouble)) { console.error('一条都没查成，上面的数不算。先看地址、型号和密钥。'); process.exit(1); }
if (!dry) console.log(`一次用时：一半在 ${pick(.5)} 毫秒以内，九成在 ${pick(.9)} 毫秒以内`);
if (args.includes('--save')) writeFileSync('exam-result.json', JSON.stringify({score, byKind, rows}, null, 1));
if (dry) {  // what the cheaper gear skips, on these same cases
  const {mentionsPast} = createReview(), skipped = cases.filter(c => !mentionsPast(c.reply, c.user));
  console.log(`「提到旧事才查」这一档：${cases.length} 条里只叫 ${cases.length - skipped.length} 次模型，${score.problems} 处问题里有 ${skipped.reduce((n, c) => n + c.find.length, 0)} 处不会去看`);
}
if (dry && (score.caught !== score.problems || score.falseAlarm || score.unreadable || score.extra || score.failed || score.lost)) process.exit(1);
