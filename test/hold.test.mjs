// The whole way of one reply, with stand-ins: held, looked at, changed at most once, sent.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createReview} from '../index.mjs';
import {holdReply} from '../examples/hold.mjs';

const answers = text => createReview({askModel: async () => text, lookUp: async () => [], modelMs: 60});
const wrong = answers('{"v":2,"scope":"life","issues":[{"s":"s0","k":"current_conflict","e":["u0"],"q":""}]}'), fine = answers('{"v":2,"scope":"life","issues":[]}');
const turn = {userMessage: '灯塔是绿色的', reply: '灯塔是蓝色。'}, never = async () => { throw Error('must not be asked'); };

test('nothing wrong: sent as it was, the assistant is not asked again', async () => {
  assert.deepEqual(await holdReply(fine, turn, never), {text: '灯塔是蓝色。', changed: false, how: 'as_written'});
});
test('something wrong: asked once, the new one is sent', async () => {
  let asked = 0;
  assert.deepEqual(await holdReply(wrong, turn, async () => { asked++; return '灯塔是绿色。'; }), {text: '灯塔是绿色。', changed: true, how: 'revised'});
  assert.equal(asked, 1);
});
test('the assistant stands by it: the draft is sent', async () => {
  const keep = async prompt => prompt.split('\n').find(line => line.startsWith('{"version"'));
  assert.deepEqual(await holdReply(wrong, turn, keep), {text: '灯塔是蓝色。', changed: false, how: 'kept'});
});
test('a lost, empty or broken revision never blocks the chat, and is asked for only once', async () => {
  for (const bad of [async () => { throw Error('gone'); }, async () => '', async () => undefined, async () => '{"action":"keep"}']) {
    let asked = 0;
    assert.deepEqual(await holdReply(wrong, turn, async p => { asked++; return bad(p); }), {text: '灯塔是蓝色。', changed: false, how: 'revision_failed'});
    assert.equal(asked, 1);
  }
});
test('the reviewer is down or slow: sent as it was, and noted', async () => {
  for (const askModel of [async () => { throw Error('SECRET'); }, () => new Promise(() => {})]) {
    const rows = [], out = await holdReply(createReview({askModel, modelMs: 40}), turn, never, {note: row => { rows.push(row); throw Error('disk full'); }});
    assert.deepEqual([out.text, out.how, rows[0].how], ['灯塔是蓝色。', 'not_checked', 'not_checked']);
    assert.doesNotMatch(JSON.stringify(rows), /SECRET|灯塔/);
  }
});
test('the user stopped it: nothing is sent', async () => {
  const stop = new AbortController();
  assert.equal((await holdReply(wrong, {...turn, signal: stop.signal}, async () => { stop.abort(); return '灯塔是绿色。'; })).text, null);
  assert.equal((await holdReply(fine, {...turn, signal: AbortSignal.abort()}, never)).text, null);
});
