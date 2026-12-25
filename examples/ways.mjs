// The backend owns the conversation. Buffer native output for ONE turn only.
// Do not stream drafts to the frontend or persist either native session as the next one.
import {holdReply} from './hold.mjs';

export const cancelled = () => ({text:null, changed:false, how:'cancelled', next:null});
export function requireTurn(ok) {
  if (!ok) throw new Error('incomplete_or_unbound_turn');
}

// Only completed native results can match a call. Missing, duplicate and unbound rows
// disable conclusions based on absence. They never become proof of success.
export function ledger() {
  const pending = new Map(), done = new Set(), tools = [];
  let complete = true;
  return {
    missing() { complete = false; },
    start(id, name, args) {
      if (!id || !name || pending.has(id) || done.has(id)) { complete = false; return; }
      pending.set(id, {name, arguments:args ?? {}});
    },
    finish(id, result, ok) {
      if (!pending.has(id) || result === undefined || typeof ok !== 'boolean') { complete = false; return; }
      tools.push({...pending.get(id), result, ok});
      pending.delete(id);
      done.add(id);
    },
    read() { return {tools, receiptsComplete:complete && !pending.size}; }
  };
}

// A backend with a stateless text endpoint for the SAME assistant can use this directly.
// Pass the backend's already configured completion method, bound to its client. No new endpoint.
// No session, tool list, function dispatch or retry. Never let an SDK run tools automatically.
export function textOnly(create, model, system) {
  if (!model || typeof create !== 'function') throw Error('missing_text_model');
  return async (messages, {signal}) => {
    const answer = await create({model, stream:false, store:false,
      messages:system ? [{role:'system', content:system}, ...messages] : messages,
      tools:[], tool_choice:'none'}, {signal, maxRetries:0});
    const choice = answer.choices?.[0], message = choice?.message;
    if (choice?.finish_reason !== 'stop' || message?.tool_calls?.length || message?.function_call ||
        message?.refusal || typeof message?.content !== 'string') throw Error('not_a_text_answer');
    return message.content;
  };
}

function bounded(call, signal) {
  return new Promise((resolve,reject) => {
    const stop = () => reject(Error('stopped'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort',stop,{once:true});
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return call();
    }).then(resolve,reject).finally(() => signal.removeEventListener('abort',stop));
  });
}

export async function held({review, userMessage, recent = [], signal, revise, note, timeoutMs = 30000,
                            hasImage = false, hasFile = false, receiptsComplete = false}, reply, receipt) {
  if (signal?.aborted) return cancelled();
  requireTurn(typeof reply === 'string' && reply.trim() && typeof userMessage === 'string');
  requireTurn(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647);
  const clock = new AbortController(), deadline = clock.signal;
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const history = recent.filter(x => ['user','assistant'].includes(x.role) && typeof x.content === 'string')
    .map(({role,content}) => ({role,content}));
  const current = {role:'user',content:userMessage};
  let asked = false, result, summary;
  const timer = setTimeout(() => clock.abort(), timeoutMs);
  try {
    const turn = {userMessage, recent:history, hasImage, hasFile, reply, signal:stop, tools:receipt.tools,
      receiptsComplete:receiptsComplete === true && receipt.receiptsComplete};
    result = await bounded(() => holdReply(review,turn,async prompt => {
      if (asked || stop.aborted || typeof revise !== 'function') return null;
      asked = true;
      const messages = [...history, current, {role:'assistant',content:reply}, {role:'user',content:prompt}];
      // This operation has no access to the normal dispatch loop. Never resume it.
      return revise(structuredClone(messages), {signal:stop});
    }, {note: row => { summary = row; }}), stop);
  } catch {
    result = {text:reply, changed:false, how:asked ? 'revision_failed' : 'not_checked'};
  } finally { clearTimeout(timer); }
  if (signal?.aborted) result = cancelled();
  else if (deadline.aborted) result = {text:reply, changed:false, how:'timeout'};
  // Bounded, non-content event. Do not log prompts, exception messages, receipts or a draft.
  try { Promise.resolve(note?.({how:result.how, status:summary?.status ?? null})).catch(() => {}); } catch {}
  if (signal?.aborted || result.text === null) return cancelled();
  // The caller atomically commits only this final turn to its own history/outbox. Use it
  // for the next fresh native session. Neither the draft id nor the revision id is reusable.
  return {...result,next:[...history, current, {role:'assistant',content:result.text}]};
}
