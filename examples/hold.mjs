// Look first, send afterwards. The user only ever sees what holdReply() returns.
//   review          from createReview()
//   turn            {userMessage, reply, recent, tools, signal}: reply is the draft, tools are this turn's real receipts
//   revise(prompt)  asks the same assistant once more, with every tool call refused; returns its answer as text
//   note(row)       optional: hears how it ended, without anybody's words
// It never blocks the conversation: a review that is down, a lost answer or a refused one sends the draft as it was.
// changed: true means the draft was not sent, so the saved conversation must continue from text, not from the draft.
export async function holdReply(review, turn, revise, {note = null} = {}) {
  const seen = await review.check(turn), tell = how => { try { Promise.resolve(note?.({how, status: seen.status, reason: seen.report.reason ?? null, error: seen.report.error ?? null})).catch(() => {}); } catch { /* a log that fails is not the user's problem */ } };
  if (turn.signal?.aborted) { tell('cancelled'); return {text: null, changed: false, how: 'cancelled'}; }
  if (seen.status !== 'look') { const how = seen.status === 'unchecked' ? 'not_checked' : 'as_written'; tell(how); return {text: turn.reply, changed: false, how}; }
  let answer = null;
  try { answer = await revise(seen.prompt(), {signal: turn.signal}); } catch { /* asked once, never twice */ }
  if (turn.signal?.aborted) { tell('cancelled'); return {text: null, changed: false, how: 'cancelled'}; }
  const out = seen.finish(answer);
  const how = !out.show ? 'revision_failed' : out.decision;
  tell(how);
  return {text: out.show ? out.text : turn.reply, changed: how === 'revised', how};
}
