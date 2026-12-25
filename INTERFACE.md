# 接口说明（INTERFACE）

本模块只做发前扣稿核对（扣住 → 核对 → 必要时改一次 → 发出）。  
只有 `createReview()` 参数非法时会抛 `TypeError`；`review.check()` 不抛错也不 reject，任何异常都会落到 `status: 'unchecked'` 和 `report.error`。

---

## 一、`createReview(options)`

```js
import {createReview, FORBIDDEN, KINDS, WHEN} from './index.mjs';
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `askModel` | `null` | 调小模型的异步函数。传 `null` 时只跑词表规则，每轮落为 `unchecked`（`model_not_configured`）或 `look`，不会返回 `clean` |
| `lookUp` | `null` | 翻记忆原话的异步函数。传 `null` 时，需要查旧事的句子记为没翻成，不会把没查成当成「没翻到」 |
| `when` | `'every'` | `'every'` 每轮都调小模型；`'past'` 仅当本轮文本或词表命中旧事线索时调小模型 |
| `settings` | 中性默认 | 称呼、常聊词、记忆/原话工具名等（见第六节） |
| `notes` | `[]` | 提醒纸条：`[{id?, when: ['触发词'], say: '提醒语'}]`，每轮最多命中 2 条 |
| `modelMs` | `20000` | 小模型单次调用超时（毫秒） |
| `lookUpMs` | `8000` | 单条旧事查询超时（毫秒）；同一轮多条并发查询，各自计上限 |
| `watch` | `null` | 调试回调，依次收到 `{input}` 与 `{plan}`。内含原文，不要写进长期日志 |

同一进程可创建多个互不干扰的 `review` 实例。`when` 也可在单次 `review.check(turn, {when})` 里覆盖。

---

## 二、调用小模型：`askModel({instructions, input, schema, signal, timeoutMs})`

- `instructions`：固定系统说明字符串，放入 system。
- `input`：本轮脱敏打包后的 JSON 字符串，放入 user。
- `schema`：期望返回的 JSON Schema 对象，支持严格结构化输出的服务可选用（未在各第三方供应商上逐一实测）。
- `signal`：超时或用户取消时触发，直接透传给 `fetch`。
- **返回值**：原样返回模型输出的文本字符串，不要提前 `JSON.parse`。

小模型应返回单段 JSON（允许外层带 Markdown 代码围栏，拒绝重复键或夹带多余解释）：

```json
{"v":2,"scope":"life","issues":[{"s":"s0","k":"current_conflict","e":["u0"],"q":""}]}
```

抛错、超时或格式不合格都会记为 `report.model.error`（`model_failed` / `model_timeout` / `model_bad_answer`），模块不自动重试，也不外泄底层异常信息。

---

## 三、翻旧话：`lookUp(query, {sentence, userMessage, scope, signal})`

单轮最多并发查询 4 件事，每件传一个关键词短语 `query`、`sentence`（触发句）、`userMessage`、`scope`（`'work' | 'life' | 'shared'`，仅供参考）和 `signal`。

返回数组（没翻到返回 `[]`）：

```js
[{text: '灯塔去年刷成了红色。', who: 'user', when: '2026-01-02', id: 'm1'}]
```

- `text`：原始对话文字。若是摘要，把 `who` 标成 `'document'`，不要冒充真人原话。单条超 4096 字节会按整句截取并标为节选（`whole: false`）；若目标句本身超长则记为 `too_long`，不当成没翻到。
- `who`：`'user' | 'assistant' | 'tool' | 'document'`，或 `settings` 里登记过的称呼；认不出的归为 `'document'`。助手以前说过的话只证明说过，不证明属实。
- `when`：日期字符串或 `Date`，可空；`id` 可选。
- 单件最多保留前 12 条，按相关度从高到低排。
- 如果用户明确说这轮不翻旧账，返回导出的哨兵 `FORBIDDEN`。
- 抛错、超时或返回非数组均记为「没翻成」（`report.lookUp.error`），不当成没翻到，也不因此逼改稿。

---

## 四、核对一轮：`await review.check(turn, options)`

### 输入 `turn`

| 字段 | 必填 | 说明 |
|---|---|---|
| `userMessage` | 是 | 用户本轮消息（字符串或文本块数组）。只发图/文件没写字可留空，并标 `hasImage` / `hasFile` |
| `reply` | 是 | 助手写好的完整草稿 |
| `recent` | 否 | 最近已发给用户的对话，旧的在前：`[{role: 'user'\|'assistant', content}]`（最多取最后 4 条） |
| `tools` | 否 | **本轮工具真实回执**：`[{name, arguments, result, ok}]`。失败标 `ok: false`。**本轮没调用任何工具也要显式传 `[]`**。参数超长会截短，优先保留结果 |
| `receiptsComplete` | 否 | 布尔值。**只有后端确认拿齐了本轮全部工具回执才传 `true`**。未传 `true`、或输入有裁剪（`omitted` / `report.notShown`）时，模块不会仅凭没看到回执质疑成功声明，而是在 `report.receiptsUnknown` 计数 |
| `given` | 否 | 本轮额外递给助手的参考材料（格式同 `lookUp` 返回，最多取 40 条） |
| `hasImage` / `hasFile` | 否 | 用户本轮是否附带图片 / 文件。纯文字审查器只知道附件存在，避免无端怀疑助手看图读文件 |
| `signal` | 否 | `AbortSignal`，用户取消时立刻中止 |

超长上限：草稿超过 32 KB 或用户消息超过 16 KB 直接返回 `unchecked`（`reply_too_long` / `user_message_too_long`）；草稿超 128 非空行或单句超 4096 字节时小模型跳过、仅走词表。

### 返回对象 `seen`

| 字段 | 说明 |
|---|---|
| `status` | `'clean'` 查完没问题 / `'look'` 有值得复看的问题 / `'skipped'` `when:'past'` 未命中旧事 / `'unchecked'` 没查成（原因看 `report.error`） |
| `issues` | `[{sentence, at, kind, why, evidence: [{text, who, when, whole}], note?}]`；`at` 为 `sentence` 在原 `reply` 中的字符起始偏移 |
| `mustChange` | 布尔值。命中说满话无原话支撑、对规则说话或纸条时为 `true`，原样交回会被 `finish()` 拒收 |
| `prompt()` | `status === 'look'` 时返回递给同一助手复看改稿的完整提示词，否则返回 `null` |
| `finish(answer)` | 校验助手针对 `prompt()` 的回答，返回 `{show, text, decision}` |
| `report` | 结构化诊断（无敏感原文）：`when`、`reason`、`error?`、`model`、`lookUp`、`unproved`、`notLookedUp?`、`dropped?`、`notShown?`、`receiptsUnknown?` |

### `issues[].kind` 枚举

`current_conflict`（与眼前冲突）、`current_repeat`（重复追问）、`current_unsupported`（无回执声称已做）、`history_dependency`（提及具体旧事）、`history_request`（用户查旧事）、`denied`（说不记得但翻到了）、`guessed`（说是猜的但翻到了）、`asked_known`（问了早说过的）、`too_sweeping`（满话无原话支撑）、`compare_past`（满话与旧话对照）、`forbidden`（用户不让翻）、`rule_talk`（对规则交差）、`note`（命中纸条）。

### `seen.finish(answer)` 判定

| 情况 | `show` | `text` | `decision` |
|---|---|---|---|
| `status !== 'look'` | `true` | 原稿 `reply` | `'as_written'` |
| 助手改写了有效新稿 | `true` | 新稿 `answer` | `'revised'` |
| 助手原样回传一次性 `keep` 令牌，或口头表示无需改动且 `mustChange === false` | `true` | 原稿 `reply` | `'kept'` |
| 回答为空、伪造协议 JSON、或在 `mustChange === true` 时拒绝修改 | `false` | `null` | `'refused'` |

不要绕过 `finish()` 直接把改稿回答发给用户。

### `report.error` 常见值

`bad_turn`、`bad_option`、`empty_reply`、`reply_too_long`、`user_message_too_long`、`model_not_configured`、`model_failed`、`model_timeout`、`model_bad_answer`、`look_up_not_configured`、`look_up_failed`、`look_up_timeout`、`look_up_not_a_list`、`look_up_bad_record`、`look_up_too_long`、`too_many_to_check`、`material_did_not_fit`、`cancelled`、`internal_error`。

---

## 五、扣稿封装与三家接入（`examples/`）

### `holdReply(review, turn, revise, {note})`（`examples/hold.mjs`）
- 先调 `review.check(turn)`；若 `status !== 'look'` 原样返回 `{text: turn.reply, changed: false, how}`（`how` 为 `'as_written'` 或 `'not_checked'`）。
- 若 `status === 'look'`，调一次 `revise(seen.prompt(), {signal})`（关掉全部工具、不自动重试），再交 `seen.finish(answer)`。
- 改稿失败或超时不堵聊天，返回 `{text: turn.reply, changed: false, how: 'revision_failed'}`；用户取消返回 `{text: null, changed: false, how: 'cancelled'}`。
- `changed: true` 代表发给用户的是改后的 `text`，下一轮会话不能继续沿用原草稿会话。

### 公共辅助（`examples/ways.mjs`）
- `textOnly(create, model, system)`：包装同一助手的无状态纯文字接口（关工具、拒收工具调用、单次请求），返回供三家入口使用的 `revise` 函数。
- `held(options, reply, receipt)`：统一封装超时控制、工具回执完整性合取（`receiptsComplete && receipt.receiptsComplete`）、`holdReply` 调用与已发布历史 `next` 组装。
- `ledger()`：按调用编号配对工具开始/结果，并产出 `{tools, receiptsComplete}`。

### 三家后端入口
- `claudeCode({events, sessionId, userMessage, recent, review, signal, receiptsComplete, hasImage, hasFile, revise, note, timeoutMs})`（`examples/claude-code/index.mjs`）
- `codex({rpc, threadId, turnId, userMessage, recent, review, signal, receiptsComplete, hasImage, hasFile, revise, note, timeoutMs})`（`examples/codex/index.mjs`）
- `agy({updates, sessionId, result, userMessage, recent, review, signal, receiptsComplete, hasImage, hasFile, revise, note, timeoutMs})`（`examples/agy/index.mjs`）

三者均返回 `{text, changed, how, next}`；缺少有效终稿事件或轮次/会话对不上时抛错拒收本轮，避免发出半截草稿。

---

## 六、`settings` 配置项

```js
{
  user: '用户',
  pronoun: 'TA',
  userNames: [],
  assistantNames: [],
  topicWords: [],
  ruleWords: [],
  memoryTools: [],
  originalTools: [],
}
```

- `user` / `pronoun`：提示词里对用户的称呼与代词。
- `userNames` / `assistantNames`：平时互称，避免被词表误当成要检索的陌生人名。
- `topicWords`：高频主题词列表，填了之后搜旧事更准。
- `memoryTools`：查记忆工具名（全名或去掉 MCP 前缀的短名均可）；本轮已查过记忆时不再重复翻旧账。
- `originalTools`：打开原话的工具名，用于核对带「原话」约束的纸条。
- `ruleWords`：助手可能用来指代系统规矩的词，命中后触发 `rule_talk` 替换。
