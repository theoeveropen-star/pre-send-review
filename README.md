<p align="center"><img src="docs/pig.png" width="560" alt="小猪拿着红笔，信寄出去之前先改一遍"></p>

# pre-send-review：回复发出去之前，先对一遍

给有自己前后端、后面接着 Claude Code、Codex 或 AGY 的开发者用。

<p align="center">
  <img src="booklet/01.png" width="205" alt="发前先对一遍 · 小猪介绍书封面">
  <img src="booklet/02.png" width="205" alt="为什么要先看一遍">
  <img src="booklet/03.png" width="205" alt="专抓哪四样">
  <img src="booklet/07.png" width="205" alt="冰箱贴">
</p>

<details>
<summary>翻看其余四页（共 8 页小猪介绍书，另附单文件离线网页 booklet/小猪带你逛审查.html）</summary>
<p align="center">
  <img src="booklet/04.png" width="205" alt="只盯真假，不管说情话">
  <img src="booklet/05.png" width="205" alt="一次回复怎么走">
  <img src="booklet/06.png" width="205" alt="没查成怎么办">
  <img src="booklet/08.png" width="205" alt="给会接后端的你：怎么接与没试过的">
</p>
</details>

助手写完一条回复，先扣在后端不发，拿它跟三样东西对一遍：用户这一轮说的话、这一轮工具真实返回的回执、你记忆库里翻出来的原话。没问题原样发；对不上就让同一个助手（关掉全部工具）自己改一次再发。用户从头到尾只看见终稿。

## 它查哪四种错

1. **和眼前对不上**：用户刚说「改到周四下午」，回复还写「周三下午见」；或者用户已经答过，又反问一遍。
2. **没做说做了**：本轮确认交齐了工具回执、手里却没有成功回执，回复却说「邮件已经帮你发过去了」。
3. **编往事、说满话**：写着「我们每天晚上都会散步」「你去年买的那盏绿灯」，记忆里却翻不到撑得住的原话。
4. **说忘了、问早说过的事**：回复说「我不记得你吃不吃香菜了」，其实记忆库里翻得出原话。

日常闲聊、安慰、表达想法不用交凭据，它只盯真假。

## 一次回复怎么走

```text
模型写出草稿 + 本轮工具真实回执（先扣住，不往前端流原生草稿）
   │
   ▼
review.check(turn)  ── 没查成 / 超时 / 没问题 ──▶ 原稿照发（note 记一笔）
   │
   ▼ 挑出问题（status === 'look'）
同一助手无工具改一次 revise(seen.prompt())
   │
   ├─ 改好 / 核对后保留原稿 ──▶ 发终稿；下一轮从终稿历史新开会话
   ├─ 改坏 / 超时 ──────────▶ 原稿照发（note 记一笔，不卡死聊天）
   └─ 用户中途取消 ──────────▶ 不入队、不发送
```

## 三十行以内接进来

一个 Node 22 原生模块，零外部依赖，不起进程，不存数据库。直接套 `holdReply`：

```js
import {createReview} from './index.mjs';
import {holdReply} from './examples/hold.mjs';
import askModel from './examples/ask-openai.mjs';

const review = createReview({
  askModel,                               // 调一个小模型做快速分类，返回原始文本
  lookUp: async (query, {signal}) =>      // 翻你的记忆库，返回 [{text, who, when}]
    (await memory.search(query, {signal})).map(m => ({text: m.text, who: m.role, when: m.date})),
});

const out = await holdReply(
  review,
  {
    userMessage,                          // 用户这一句
    reply: draft,                         // 助手刚写好的草稿
    recent: history,                      // 最近几轮已发给用户的对话
    tools,                                // 本轮工具真实回执；没调工具传 []
    receiptsComplete: allToolsObserved,   // 只有确认拿齐本轮全部回执才传 true
    hasImage, hasFile, signal,            // 有图或文件时显式标明；用户取消时中止 signal
  },
  (prompt, {signal}) => askSameAssistantNoTools(prompt, {signal}),
  {note: row => metrics.record(row)},     // 只记状态与错误码，不含用户原话
);

if (out.text !== null && !signal?.aborted) {
  await sendAndCommit(out.text, {changed: out.changed});
}
```

**关键约定**：
- `turn.tools` 放本轮工具的**真实回执**；没调用任何工具也要显式传 `tools: []`。
- 只有后端能确定拿齐了本轮全量工具回执、且没有漏记时，才传 `receiptsComplete: true`。没交全或输入因太长被裁剪时，模块不会只凭「没看见回执」断言成功声明有错，只在 `report.receiptsUnknown` 里计数。
- 用户发了图片或文件时，传 `hasImage: true` / `hasFile: true`（纯文字审查器只知道附件存在，避免误判助手乱讲）。
- 改过稿（`out.changed === true`）后，没发出去的草稿不能留在下一轮会话里；下一轮从真正发给用户的历史重新接续。

## 三家现成接法（可直接照抄）

三个目录都基于 `examples/hold.mjs` 与公共辅助 `examples/ways.mjs`（`held`、`textOnly`、`ledger`）：

| 后端线路 | 入口 | 怎么拿草稿与回执 | 详细说明 |
|---|---|---|---|
| **Claude Code** | `examples/claude-code/index.mjs` | 收集同一次 `stream-json` 终态 `result`，按调用编号配对 `tool_use` 与 `tool_result` | [examples/claude-code/README.md](examples/claude-code/README.md) |
| **Codex** | `examples/codex/index.mjs` | 读指定 `threadId` / `turnId` 的完整记录，取最后答复与已落定命令/改动/MCP 结果 | [examples/codex/README.md](examples/codex/README.md) |
| **AGY (ACP)** | `examples/agy/index.mjs` | 收集同一会话单次 `session/prompt` 期间公开 `session/update`，等 `end_turn` 按 `toolCallId` 核对回执 | [examples/agy/README.md](examples/agy/README.md) |

三家接法共用同一条红线：**关闭原生流直出**（只把 `commit` 后的终稿给前端）；改稿时由宿主调用同一助手的**无状态纯文字接口**（`textOnly`，关工具、不落盘、不自动重试，没有这个接口时留空 `revise` 直接放行原稿并记录）；**CLI 原草稿会话不续接**，下一轮从 `out.next` 里的已发布历史新开。

## 多花多少、等多久

- **小模型调用**：默认每轮调用一次小模型（也可设 `when: 'past'`，只在提到旧事时调用）。固定系统说明约 1.6 KB，输入正文上限 16 KB（普通聊天通常几百字），小模型只回一小段编号 JSON，不写正文。
- **改稿调用**：只有挑出问题（`status === 'look'`）的那几轮，才会再调一次主模型无工具改稿，且一轮最多改一次。
- **超时保护**：默认小模型上限 `modelMs: 20000`、翻旧话上限 `lookUpMs: 8000`（均可调小）。任何一步超时、报错或改稿失败，默认放行原稿并记入 `note`，不把聊天堵死。
- **参考数据（来自作者自家同规则 Python 线上版 30 天）**：约七成二直接放行；约两成八进复看，其中近六成改写、四成多保留原稿。小模型用低成本快速档（关思考、温度 0）时，单次核对中位数约 0.9 秒，九成在 1.7 秒内；换不同供应商和思考档位会变化。

## 跑一遍离线测试与考模型

先本地验证模块和三家假命令行接法（不联网、不花钱）：

```sh
node --test
node exam/run.mjs --dry
```

想测你自选的小模型能不能守住格式、抓得准不准，可以跑包里 35 道编的题（会调 35 次小模型）：

```sh
REVIEW_BASE_URL=https://api.openai.com REVIEW_MODEL=<你的模型名> REVIEW_API_KEY=<你的Key> \
  node exam/run.mjs ./examples/ask-openai.mjs --times 3
```

## 纸条（可选）

想让助手少说某些听烦的口头禅，可以配 `notes`（默认空，一轮最多触发两条）：

```js
createReview({askModel, lookUp, notes: [{when: ['多喝热水'], say: '别说这四个字，直接说打算怎么陪对方'}]})
```

## 没试过的（先说清楚）

- 这份 JS 公开版与三家接法示例只用本地模拟命令行和预置答案跑通，**没连过真实外部模型供应商、真实 CLI 线上版本或你的生产数据库/发件箱锁**。
- `askModel` 里的 `schema` 参数没在各家第三方接口的严格结构化输出上逐一实测。
- 35 道考题是编出来的，比真实聊天干净；跑满分不代表真实对话零漏抓，也不能把模块当成「事实全真担保」。
- 写代码的工程会话里，「这个接口没找到」「每次重启都要等」容易撞上记忆词表，建议按会话场景自行跳过审查。

详细接口参数、返回结构与错误码看 [INTERFACE.md](INTERFACE.md)；测试范围与未覆盖项看 [VALIDATION.md](VALIDATION.md)。

---

**旧版说明**：早期 V5（2026-10-31，基于 Claude Code 2.1.284 Stop Hook 的单机版）保留在仓库 [`v5-20261031`](https://github.com/theoeveropen-star/pre-send-review/tree/v5-20261031) 标签与历史 Release 中。本仓库采用 MIT 许可证。
