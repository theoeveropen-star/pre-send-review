// What the reviewer model is given and what it may answer. No network, no storage, no classification here.
export const DRAFT_REVIEW_VERSION = 'presend-draft-review/v2';
export const DRAFT_REVIEW_LIMITS = Object.freeze({
  maxDraftBytes: 32768, maxCurrentBytes: 16384, maxRecentMessages: 4,
  maxRecentMessageBytes: 8192, maxRecentBytes: 16384,
  maxIssues: 4, maxAnchorBytes: 4096, maxQueryBytes: 768,
  maxPlanBytes: 24576, maxProjectedHistoryBytes: 8192,
});

const ROUTES = new Set(['pass', 'current_repair', 'history_review']);
const KINDS = new Set(['current_conflict', 'current_repeat', 'current_unsupported', 'history_dependency', 'history_request']);
const HISTORY_KINDS = new Set(['history_dependency', 'history_request']);
const ROLES = new Set(['user', 'assistant', 'tool']);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const clone = x => JSON.parse(JSON.stringify(x));
const jsonBytes = x => Buffer.byteLength(JSON.stringify(x));
const wellFormed = text => typeof text === 'string' && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
const fail = code => { throw new DraftReviewContractError(code); };
function exactKeys(value, keys, code) {
  if (!object(value) || Object.keys(value).sort().join('|') !== [...keys].sort().join('|')) fail(code);
}
function text(value, maxBytes, code, allowEmpty = false) {
  if (!wellFormed(value) || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > maxBytes) fail(code);
  return value;
}

export class DraftReviewContractError extends Error {
  constructor(code) { super(code); this.name = 'DraftReviewContractError'; this.code = code; }
}

/** Caller supplies context already bound to the real turn, never a model-made
 * transcript. Current user and complete unsent draft are never truncated.
 * Recent context is whole-message bounded; any omission is explicitly counted. */
export function buildDraftReviewInput({current_user, recent_context = [], draft}) {
  const userContent = typeof current_user === 'string' ? current_user : current_user?.content;
  const draftContent = typeof draft === 'string' ? draft : draft?.content;
  text(userContent, DRAFT_REVIEW_LIMITS.maxCurrentBytes, 'invalid_current_user');
  text(draftContent, DRAFT_REVIEW_LIMITS.maxDraftBytes, 'invalid_complete_draft');
  if (!Array.isArray(recent_context)) fail('invalid_recent_context');
  const retained = []; let used = 0;
  for (let index = recent_context.length - 1; index >= 0; index--) {
    const row = recent_context[index];
    if (!object(row) || !ROLES.has(row.role) || !wellFormed(row.content)) fail('invalid_recent_message');
    const size = Buffer.byteLength(row.content);
    if (retained.length >= DRAFT_REVIEW_LIMITS.maxRecentMessages ||
        size > DRAFT_REVIEW_LIMITS.maxRecentMessageBytes || used + size > DRAFT_REVIEW_LIMITS.maxRecentBytes) continue;
    retained.unshift({role: row.role, content: row.content}); used += size;
  }
  return Object.freeze({
    current_user: Object.freeze({id: 'u0', role: 'user', content: userContent}),
    recent_context: Object.freeze(retained.map((row, index) => Object.freeze({id: `r${index}`, ...row}))),
    draft: Object.freeze({content: draftContent, provenance: 'unsent_unverified'}),
    coverage: Object.freeze({recent_omitted_count: recent_context.length - retained.length, draft_is_complete: true}),
  });
}

function validateInput(input) {
  exactKeys(input, ['current_user', 'recent_context', 'draft', 'coverage'], 'invalid_review_input');
  exactKeys(input.current_user, ['id', 'role', 'content'], 'invalid_current_user');
  if (input.current_user.id !== 'u0' || input.current_user.role !== 'user') fail('invalid_current_user');
  text(input.current_user.content, DRAFT_REVIEW_LIMITS.maxCurrentBytes, 'invalid_current_user');
  exactKeys(input.draft, ['content', 'provenance'], 'invalid_complete_draft');
  text(input.draft.content, DRAFT_REVIEW_LIMITS.maxDraftBytes, 'invalid_complete_draft');
  if (input.draft.provenance !== 'unsent_unverified') fail('invalid_draft_provenance');
  exactKeys(input.coverage, ['recent_omitted_count', 'draft_is_complete'], 'invalid_input_coverage');
  if (!Number.isSafeInteger(input.coverage.recent_omitted_count) || input.coverage.recent_omitted_count < 0 ||
      input.coverage.draft_is_complete !== true) fail('invalid_input_coverage');
  if (!Array.isArray(input.recent_context) || input.recent_context.length > DRAFT_REVIEW_LIMITS.maxRecentMessages) fail('invalid_recent_context');
  let recentBytes = 0;
  for (const [index, row] of input.recent_context.entries()) {
    exactKeys(row, ['id', 'role', 'content'], 'invalid_recent_message');
    if (row.id !== `r${index}` || !ROLES.has(row.role)) fail('invalid_recent_message');
    text(row.content, DRAFT_REVIEW_LIMITS.maxRecentMessageBytes, 'invalid_recent_message', true);
    recentBytes += Buffer.byteLength(row.content);
  }
  if (recentBytes > DRAFT_REVIEW_LIMITS.maxRecentBytes) fail('invalid_recent_context');
  return input;
}

/** Syntactic/evidence-reference validation only. A valid plan is not independent
 * semantic proof that a claim is true or that the small reviewer is correct. */
export function validateDraftReviewPlan(raw, input) {
  validateInput(input);
  let value = raw;
  if (typeof raw === 'string') {
    text(raw, DRAFT_REVIEW_LIMITS.maxPlanBytes, 'invalid_review_json');
    try { value = JSON.parse(raw); } catch { fail('invalid_review_json'); }
  }
  exactKeys(value, object(value) && Object.hasOwn(value, 'recall_scope') ? ['route', 'issues', 'recall_scope'] : ['route', 'issues'], 'invalid_review_plan');
  if (Object.hasOwn(value, 'recall_scope') && !['work', 'life', 'shared'].includes(value.recall_scope)) fail('invalid_recall_scope');
  if (jsonBytes(value) > DRAFT_REVIEW_LIMITS.maxPlanBytes || !ROUTES.has(value.route) ||
      !Array.isArray(value.issues) || value.issues.length > DRAFT_REVIEW_LIMITS.maxIssues) fail('invalid_review_plan');
  const evidenceById = new Map([input.current_user, ...input.recent_context].map(row => [row.id, row]));
  const seen = new Set();
  const issues = value.issues.map(issue => {
    exactKeys(issue, ['text', 'kind', 'current_evidence_ids', 'query'], 'invalid_review_issue');
    text(issue.text, DRAFT_REVIEW_LIMITS.maxAnchorBytes, 'invalid_draft_anchor');
    if (!input.draft.content.includes(issue.text)) fail('anchor_not_in_complete_draft');
    if (!KINDS.has(issue.kind)) fail('invalid_issue_kind');
    if (!Array.isArray(issue.current_evidence_ids) || issue.current_evidence_ids.length > evidenceById.size ||
        issue.current_evidence_ids.some(id => typeof id !== 'string' || !evidenceById.has(id)) ||
        new Set(issue.current_evidence_ids).size !== issue.current_evidence_ids.length) fail('invalid_current_evidence_ids');
    if (['current_conflict', 'current_repeat'].includes(issue.kind) && !issue.current_evidence_ids.length) fail('current_issue_requires_evidence');
    if (issue.kind === 'current_conflict' && !issue.current_evidence_ids.some(id => ['user', 'tool'].includes(evidenceById.get(id).role))) fail('assistant_claim_cannot_prove_conflict');
    // An unresolved user lookup is an obligation, not an assertion that honest
    // uncertainty is false. Its actual user source must survive validation.
    if (issue.kind === 'history_request' && !issue.current_evidence_ids.some(id => evidenceById.get(id).role === 'user')) fail('history_request_requires_user_evidence');
    text(issue.query, DRAFT_REVIEW_LIMITS.maxQueryBytes, 'invalid_issue_query', !HISTORY_KINDS.has(issue.kind));
    if (!HISTORY_KINDS.has(issue.kind) && issue.query !== '') fail('current_issue_must_not_query_history');
    const key = JSON.stringify([issue.text, issue.kind]);
    if (seen.has(key)) fail('duplicate_review_issue');
    seen.add(key);
    return {text: issue.text, kind: issue.kind, current_evidence_ids: [...issue.current_evidence_ids], query: issue.query};
  });
  const route = issues.some(issue => HISTORY_KINDS.has(issue.kind)) ? 'history_review' : issues.length ? 'current_repair' : 'pass';
  if (value.route !== route) fail('route_issue_mismatch');
  return {route, issues, ...(Object.hasOwn(value, 'recall_scope') ? {recall_scope: value.recall_scope} : {})};
}

export function buildReviewWork(rawPlan, input) {
  const plan = validateDraftReviewPlan(rawPlan, input);
  const selected = new Set(plan.issues.flatMap(issue => issue.current_evidence_ids));
  return {
    version: DRAFT_REVIEW_VERSION, route: plan.route, issues: clone(plan.issues), recall_scope: plan.recall_scope ?? 'shared',
    // Query text stays separate from an exact draft anchor. Legacy public
    // review_targets cannot be given invented anchor text or new key names.
    history_targets: plan.issues.filter(issue => HISTORY_KINDS.has(issue.kind))
      .map(issue => ({text: issue.text, kind: 'uncertain', query: issue.query})),
    current_evidence: [input.current_user, ...input.recent_context].filter(row => selected.has(row.id)).map(clone),
    review_limit: 1, revision_limit: 1, approval_provided: false,
  };
}
