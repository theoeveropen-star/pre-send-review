// Buffer only session/update notifications between this session/prompt and its result.
// Serialize requests per session. Pass its confirmed result and its updates together.
// A thought chunk or a tool's text is never an answer.
import {cancelled, held, ledger, requireTurn} from '../ways.mjs';

export async function agy({updates, sessionId, result, ...options}) {
  if (options.signal?.aborted) return cancelled();
  requireTurn(sessionId && result?.stopReason === 'end_turn' && Array.isArray(updates));
  const calls = ledger(), body = [];
  for (const {method,params} of updates) {
    if (method !== 'session/update' || params?.sessionId !== sessionId) continue;
    const row = params.update;
    if (row.sessionUpdate === 'agent_message_chunk') {
      const block = row.content, audience = block?.annotations?.audience;
      if (block?.type === 'text' && typeof block.text === 'string' &&
          (audience == null || (Array.isArray(audience) && audience.includes('user')))) body.push(block.text);
    }
    if (['tool_call','tool_call_update'].includes(row.sessionUpdate)) {
      if (row.sessionUpdate === 'tool_call') calls.start(row.toolCallId,row.title || row.kind,row.rawInput);
      if (['completed','failed'].includes(row.status)) {
        calls.finish(row.toolCallId,row.rawOutput ?? row.content,row.status === 'completed');
      }
    }
  }
  return held(options,body.join(''),calls.read());
}
