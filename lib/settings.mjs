// How the two people call each other, what they often talk about, and which tools look things up. Neutral until filled in.
export const DEFAULTS = Object.freeze({
  user: '用户',            // 递给助手的话里怎么叫用户
  pronoun: 'TA',           // 她 / 他 / TA
  userNames: [],           // 助手平时怎么叫用户：昵称、爱称
  assistantNames: [],      // 用户平时怎么叫助手
  topicWords: [],          // 两个人常聊的事；翻旧话时先拿这些词去搜
  ruleWords: [],           // 助手拿来指代「规矩」的说法；对着它交差的话要换掉
  memoryTools: [],         // 查记忆的工具名；这一轮用过，就不再替它翻「我们一直」那类话
  originalTools: [],       // 能打开原话的工具名；只有纸条用得上
});

export function readSettings(given = {}) {
  const out = {...DEFAULTS};
  for (const [key, value] of Object.entries(given)) {
    if (!(key in DEFAULTS)) throw TypeError(`settings.${key} is not a setting`);
    const many = Array.isArray(DEFAULTS[key]);
    if (many ? !Array.isArray(value) || value.some(v => typeof v !== 'string' || !v.trim()) : typeof value !== 'string' || !value.trim())
      throw TypeError(`settings.${key} must be ${many ? 'a list of words' : 'a word'}`);
    out[key] = many ? value.map(v => v.trim()) : value.trim();
  }
  return out;
}

// The words review_rules.json leaves open.
export const household = s => ({user: s.user, her: s.pronoun,
  // Never the subject of a lookup: the two people themselves, and parents.
  owners: [s.user, ...s.userNames, ...s.assistantNames, '爸爸', '妈妈'],
  endearments: s.userNames, vocatives: s.userNames, rule_words: s.ruleWords, domain_words: s.topicWords});

// 'mcp__memory__search' and 'memory.search' are both found under 'search'.
export const toolIn = listed => name => typeof name === 'string'
  && [name, name.split('.').at(-1), name.split('__').at(-1)].some(n => listed.includes(n));
