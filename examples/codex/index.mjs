// After turn/completed, read the committed turn from the same app-server thread.
// A delta or a commentary item is never the final answer. Exclude other turns by id.
import {cancelled, held, ledger, requireTurn} from '../ways.mjs';

export async function codex({rpc, threadId, turnId, ...options}) {
  if (options.signal?.aborted) return cancelled();
  requireTurn(threadId && turnId);
  const result = await rpc('thread/turns/list',
    {threadId, limit:1, sortDirection:'desc', itemsView:'full'}, {signal:options.signal});
  const turn = result.data?.find(row => row.id === turnId);
  requireTurn(turn?.status === 'completed' && Array.isArray(turn.items));
  const calls = ledger();
  let reply;
  for (const item of turn.items) {
    if (item.type === 'agentMessage') {
      if (item.phase == null || item.phase === 'final_answer') reply = item.text;
      continue;
    }
    if (['userMessage','reasoning','plan'].includes(item.type)) continue;
    if (!['mcpToolCall','commandExecution','fileChange','webSearch'].includes(item.type)) {
      calls.missing();
      continue;
    }
    const {id, status} = item;
    calls.start(id,item.tool || item.type,item.arguments ?? item.command ?? item.query);
    if (!['completed','failed','declined'].includes(status)) { calls.missing(); continue; }
    const output = item.result ?? item.aggregatedOutput ?? item.output ?? item.changes ?? item.error;
    calls.finish(id,output,status === 'completed' && !item.error && !item.result?.isError &&
      (item.exitCode == null || item.exitCode === 0));
  }
  return held(options,reply,calls.read());
}
