# 在自己的后端接 codex

后端收到 app-server 的 turn/completed 后，用这轮的 threadId 和 turnId 调用。rpc 是后端已连接的 app-server 方法，接受方法名、参数和带 signal 的选项，返回响应中的 result。用 thread/turns/list 回读完整的一轮，取最后一条答复，忽略进度消息。工具证据来自这一轮落定的命令、文件改动、搜索和 MCP 结果。

在收到第一条事件前就关掉向前端转发原生流的那段代码。前端只收已提交的发件箱记录。下面的 `review` 是已配置的 `createReview()` 实例，`history` 里只有已经发给用户的对话。把 `commit` 换成自己的存储方法，一次提交终稿、发件箱记录和下一轮历史，按本次请求的唯一编号去重。

```js
import {codex} from './examples/codex/index.mjs'
import {textOnly} from './examples/ways.mjs'

const complete = client.chat.completions
const out = await codex({
  rpc, threadId, turnId, userMessage, recent: history, review, signal,
  receiptsComplete: allToolsObserved,
  revise: textOnly(complete.create.bind(complete), writerModel, systemMessage),
  note: ({how}) => counters.add(how),
  timeoutMs: 30_000
})
if (out.text !== null && !signal.aborted) {
  await commit({requestId, text: out.text, history: out.next, resumeId: null}, signal)
}
```

`client` 用后端已经授权、指向同一个助手的无状态文字接口，示例采用 Chat Completions 的调用格式。不要把用户数据转给其他服务。只有后端确认拿齐本轮所有工具回执，才让 `allToolsObserved` 为真。无法确定就给 false。工具没执行、被拒绝或还在跑时，不能拼出成功回执。

审查提出修改时，将当前问题、草稿和核对材料交给同一助手一次。没有工具，拒收工具调用，关闭自动重试。没有可用的纯文字接口时省略 `revise`，记录修改失败并保留原稿。工具权限由实际执行层关闭，不能只靠一句提醒。换用自己的 `revise(messages, {signal})` 时也要做到这几点。

到时、审查异常或无效改稿都放行原稿，并用 `note` 记下原因。用户取消则不入队。缺少有效终稿事件或轮次对不上时直接拒绝本轮，不会误发中间内容。下一轮新开会话，从已提交的 `out.next` 恢复。原生草稿会话和临时改稿请求都不能续接。若原生客户端自行保留历史，仍需按自己的留存规则管理。

本例用本地模拟命令行验证，未调用真实供应商。运行 `node --test test/ways.test.mjs` 可复验三种接法。
