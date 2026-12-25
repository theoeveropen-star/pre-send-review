// A reviewer model behind an OpenAI-style /v1/chat/completions address. Copy it and change what your provider needs.
//   REVIEW_BASE_URL=https://api.openai.com  REVIEW_MODEL=...  REVIEW_API_KEY=...   (never write the key into a file you share)
//   REVIEW_EXTRA='{"temperature":0}'   your provider's own switches, merged into the request as they are
//   REVIEW_SCHEMA=1                    ask for an answer held to the schema, where the provider can do that
for (const name of ['REVIEW_BASE_URL', 'REVIEW_MODEL', 'REVIEW_API_KEY'])
  if (!process.env[name]) console.error(`presend-review: ${name} is not set, every turn will come back unchecked (model_failed)`);

export default async function askModel({instructions, input, schema, signal}) {
  const {REVIEW_BASE_URL: base, REVIEW_MODEL: model, REVIEW_API_KEY: key, REVIEW_EXTRA: extra, REVIEW_SCHEMA: strict} = process.env;
  const answer = await fetch(base.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/chat/completions', {
    method: 'POST', signal, headers: {'content-type': 'application/json', authorization: 'Bearer ' + key},
    body: JSON.stringify({model, messages: [{role: 'system', content: instructions}, {role: 'user', content: input}],
      ...(strict ? {response_format: {type: 'json_schema', json_schema: {name: 'review', strict: true, schema}}} : {}), ...JSON.parse(extra || '{}')})});
  if (!answer.ok) throw Error('HTTP ' + answer.status);
  return (await answer.json()).choices[0].message.content;
}
