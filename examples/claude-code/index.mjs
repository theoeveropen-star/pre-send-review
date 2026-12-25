// Collect the completed stream-json events for this request in the backend only.
// Claude Code emits tool_use in an assistant message and tool_result in a user message.
// Keep the result event, not text deltas, thinking blocks or intermediate assistant text.
import {cancelled, held, ledger, requireTurn} from '../ways.mjs';

export async function claudeCode({events, sessionId, ...options}) {
  if (options.signal?.aborted) return cancelled();
  requireTurn(sessionId && Array.isArray(events));
  const calls = ledger();
  let final;
  for (const event of events) {
    if (event.session_id !== sessionId) continue;
    requireTurn(!final);
    if (event.type === 'result') {
      requireTurn(!event.is_error && event.subtype === 'success');
      final = event;
    }
    const parts = event.message?.content;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (event.type === 'assistant' && part.type === 'tool_use') calls.start(part.id,part.name,part.input);
      if (event.type === 'user' && part.type === 'tool_result') calls.finish(part.tool_use_id,part.content,!part.is_error);
      if (part.type === 'server_tool_use') calls.missing();
    }
  }
  requireTurn(final);
  return held(options,final.result,calls.read());
}
