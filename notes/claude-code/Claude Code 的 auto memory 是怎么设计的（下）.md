# Claude Code 的 auto memory 是怎么设计的（下）【粗稿 v2】

> 【粗稿说明】事实和代码都从 2.1.88 源码核实过。行文是代拟的，观点处标了【TODO】等你来写。

上篇顺着常规路径走完了：索引进上下文，模型自己 Read/Write。这篇看源码里剩下的东西——那些还没进文档、藏在功能开关后面的路径。

## startRelevantMemoryPrefetch

回到 src/query.ts。queryLoop 的 while 循环开始之前，有这么一段：

```typescript
// Fired once per user turn — the prompt is invariant across loop iterations,
// so per-iteration firing would ask sideQuery the same question N times.
// Consume point polls settledAt (never blocks). `using` disposes on all
// generator exit paths — see MemoryPrefetch for dispose/telemetry semantics.
using pendingMemoryPrefetch = startRelevantMemoryPrefetch(
  state.messages,
  state.toolUseContext,
)
```

注释交代了两件事：每个用户 turn 只触发一次；消费的地方只轮询、从不阻塞（"never blocks"）。先记住这两句，往实现里看（src/utils/attachments.ts）。

函数进来先是一串提前返回：

```typescript
if (
  !isAutoMemoryEnabled() ||
  !getFeatureValue_CACHED_MAY_BE_STALE('tengu_moth_copse', false)
) {
  return undefined
}

const lastUserMessage = messages.findLast(m => m.type === 'user' && !m.isMeta)
if (!lastUserMessage) {
  return undefined
}

const input = getUserMessageText(lastUserMessage)
// Single-word prompts lack enough context for meaningful term extraction
if (!input || !/\s/.test(input.trim())) {
  return undefined
}

const surfaced = collectSurfacedMemories(messages)
if (surfaced.totalBytes >= RELEVANT_MEMORIES_CONFIG.MAX_SESSION_BYTES) {
  return undefined
}
```

一条条看。tengu_moth_copse 是控制这个功能的开关，默认关——Claude Code 的开关都是这种随机双词的代号，从名字上猜不出功能。第二个检查是取最后一条真实的用户消息（isMeta 的注入消息不算）。第三个：如果用户输入连一个空格都没有——比如只发了一个"继续"——直接放弃，注释说单词输入提取不出有意义的检索词。最后一个是总量闸门：MAX_SESSION_BYTES 是 60KB，本次会话已经通过这条路塞给主模型的记忆超过这个数，就不再塞了。

【TODO：这一串防御性检查本身值得点评。提示词路径上不存在这种东西——模型想读多少读多少。程序路径把节流做成了硬编码】

闸门都过了，启动检索：

```typescript
const promise = getRelevantMemoryAttachments(
  input,
  toolUseContext.options.agentDefinitions.activeAgents,
  toolUseContext.readFileState,
  collectRecentSuccessfulTools(messages, lastUserMessage),
  controller.signal,
  surfaced.paths,
)
```

注意这是发出去就不管了，主模型该干嘛干嘛。检索本身在 getRelevantMemoryAttachments 里，一路跟到 src/memdir/findRelevantMemories.ts，谜底在这：

```typescript
const result = await sideQuery({
  model: getDefaultSonnetModel(),
  system: SELECT_MEMORIES_SYSTEM_PROMPT,
  ...
  max_tokens: 256,
  output_format: {
    type: 'json_schema',
    schema: {
      type: 'object',
      properties: {
        selected_memories: { type: 'array', items: { type: 'string' } },
      },
      ...
    },
  },
})
```

判断哪条记忆相关的不是向量检索，也不是关键词匹配，是 Sonnet。程序把记忆目录扫一遍，取每个文件 frontmatter 里的 name 和 description 拼成清单，连同用户的问题一起发给 Sonnet，让它返回一个 JSON 数组，最多挑 5 个文件名。

给 Sonnet 的系统提示词不长，全文是：

> You are selecting memories that will be useful to Claude Code as it processes a user's query. You will be given the user's query and a list of available memory files with their filenames and descriptions.
>
> Return a list of filenames for the memories that will clearly be useful to Claude Code as it processes the user's query (up to 5). Only include memories that you are certain will be helpful based on their name and description.
> - If you are unsure if a memory will be useful in processing the user's query, then do not include it in your list. Be selective and discerning.
> - If there are no memories in the list that would clearly be useful, feel free to return an empty list.
> - If a list of recently-used tools is provided, do not select memories that are usage reference or API documentation for those tools (Claude Code is already exercising them). DO still select memories containing warnings, gotchas, or known issues about those tools — active use is exactly when those matter.

前面几条是标准的"宁缺毋滥"。最后一条很细：如果给了最近使用的工具列表，这些工具的用法文档、API 文档类记忆不要选——Claude Code 正在用它们，说明已经会用了；但同一批工具的 warnings、gotchas、known issues 要选，"active use is exactly when those matter"。

这个"最近使用的工具"哪来的？就是上面传进去的 collectRecentSuccessfulTools。看它的注释：

> Tools that succeeded (and never errored) since the previous real turn boundary. The memory selector uses this to suppress docs about tools that are working — surfacing reference material for a tool the model is already calling successfully is noise.
>
> Any error → tool excluded (model is struggling, docs stay available).

只统计从上一个真实 turn 到现在没出过错的工具。出过一次错就从列表里去掉——模型在这个工具上碰壁了，文档就要留着给它。选择器提示词里为什么防这个，selectRelevantMemories 里也有注释：

> The selector otherwise matches on keyword overlap ("spawn" in query + "spawn" in a memory description → false positive).

用户问题里有 spawn，某条记忆的 description 里也有 spawn，字面上高度相关，选进去却是噪音。

【TODO：这里可以停下来说一句"相关性"到底是什么。它不是语义相似度，是和对话状态挂钩的动态判断——同一条记忆，模型顺风时是噪音，碰壁时是救命的。这也解释了为什么这活要交给一个模型而不是嵌入检索】

Sonnet 选完，程序把选中的文件读出来（超过行数或字节限制会截断，截断了就在结尾提示模型用 Read 看全文），打包成一种 type 为 relevant_memories 的 attachment。然后呢？回 query.ts 找消费的地方：

```typescript
if (
  pendingMemoryPrefetch &&
  pendingMemoryPrefetch.settledAt !== null &&
  pendingMemoryPrefetch.consumedOnIteration === -1
) {
  const memoryAttachments = filterDuplicateMemoryAttachments(
    await pendingMemoryPrefetch.promise,
    toolUseContext.readFileState,
  )
  for (const memAttachment of memoryAttachments) {
    const msg = createAttachmentMessage(memAttachment)
    yield msg
    toolResults.push(msg)
  }
  pendingMemoryPrefetch.consumedOnIteration = turnCount - 1
}
```

位置在工具执行完、收集 tool_result 的地方。条件是 settledAt !== null——检索完成了才消费，没完成就跳过，下一轮迭代再看。也就是说注入永远搭 tool_result 的便车，从来不为它单独等待。还有个 filterDuplicateMemoryAttachments：readFileState 里记录着模型这轮已经 Read 过的文件，模型自己已经读过的记忆，后台不再重复塞。常规路径和这条实验路径是同时活着的，靠去重协调。

注入的每条记忆都带一个头，标注保存了多久（"saved 3 days ago" 这类）。这个头是创建 attachment 时算好存起来的，不是渲染时现算，理由在注释里：

> Computed once at attachment-creation time so the rendered bytes are stable across turns — recomputing memoryAge(mtimeMs) at render time calls Date.now(), so "saved 3 days ago" becomes "saved 4 days ago" across turns → different bytes → prompt cache bust.

"3 days ago" 下一轮变成 "4 days ago"，字节变了，prompt cache 就作废了。为了缓存命中率，把相对时间冻结在创建那一刻。

【TODO：这种级别的细节要不要多留几个，还是点到为止。我倾向留这一个就够，它最能说明"上下文的每个字节都是钱"】

## 那句 system-reminder

新版提示词最后一句说 "Recalled memories appearing inside `<system-reminder>` blocks are background context"——可是常规路径里记忆正文是 tool_result，不在 system-reminder 里，这句话说给谁听的？

跟一下上面那些 attachment 的去向就知道了。src/utils/messages.ts：

```typescript
/**
 * Ensure all text content in attachment-origin messages carries the
 * <system-reminder> wrapper. ...
 */
function ensureSystemReminderWrap(msg: UserMessage): UserMessage {
  const content = msg.message.content
  if (typeof content === 'string') {
    if (content.startsWith('<system-reminder>')) return msg
    return {
      ...msg,
      message: { ...msg.message, content: wrapInSystemReminder(content) },
    }
  }
  ...
}
```

所有 attachment 来源的消息，发给 API 前统一包进 `<system-reminder>`。relevant_memories 是 attachment，所以走 prefetch 注入的记忆正文，模型看到时就躺在 system-reminder 块里。提示词那句话就是给这条路径写的——提示词已经按新设计更新了，文档还停在旧设计，两边不同步，那句话才显得没头没尾。

【TODO：可以点一句：判断一个 agent 产品实际在跑什么，提示词比文档可信，提示词跟代码一起发版】

## 对话结束之后：stopHooks

到这里，"读"的实验路径讲完了。"写"的还有两条，入口在同一个地方。src/query/stopHooks.ts，一轮对话彻底结束（模型给出最终回复、没有工具调用）时：

```typescript
void extractMemoriesModule!.executeExtractMemories(
  stopHookContext,
  toolUseContext.appendSystemMessage,
)
...
if (!toolUseContext.agentId) {
  void executeAutoDream(stopHookContext, toolUseContext.appendSystemMessage)
}
```

两个 void 开头的调用——发出去就不等结果，主流程不受影响。第一个是每轮的记忆提取，第二个是隔很久跑一次的整理，只在主对话触发（agentId 存在说明这是个 subagent，不跑）。一个个看。

## extractMemories

src/services/extractMemories/extractMemories.ts。runExtraction 进来第一件事：

```typescript
// Mutual exclusion: when the main agent wrote memories, skip the
// forked agent and advance the cursor past this range so the next
// extraction only considers messages after the main agent's write.
if (hasMemoryWritesSince(messages, lastMemoryMessageUuid)) {
  logForDebugging(
    '[extractMemories] skipping — conversation already wrote to memory files',
  )
  ...
  return
}
```

lastMemoryMessageUuid 是个游标，记着上次提取处理到哪条消息。hasMemoryWritesSince 翻游标之后的消息，看主模型有没有自己 Write/Edit 过记忆目录里的文件——写过就整个跳过，游标直接推到最新。也就是说每一轮，"主模型实时写"和"后台补写"最多发生一个。为什么可以这么武断地跳过？文件头的注释说得直白：

> The main agent's prompt has full save instructions — when it writes memories, the forked extraction is redundant.

主模型的系统提示词里本来就有完整的保存指令，它自己动手了，后台再来一遍就是重复劳动。

没跳过的话，fork 一个 agent 出来干活：

```typescript
const result = await runForkedAgent({
  promptMessages: [createUserMessage({ content: userPrompt })],
  cacheSafeParams,
  canUseTool,
  querySource: 'extract_memories',
  forkLabel: 'extract_memories',
  skipTranscript: true,
  // Well-behaved extractions complete in 2-4 turns (read → write).
  // A hard cap prevents verification rabbit-holes from burning turns.
  maxTurns: 5,
})
```

runForkedAgent 是什么？文件头注释：

> Uses the forked agent pattern (runForkedAgent) — a perfect fork of the main conversation that shares the parent's prompt cache.

fork 出来的 agent 带着主对话完整的消息前缀和系统提示词。这么做是为了省钱：提取记忆需要读整个对话，如果开一个全新对话去做，整段上下文要重新计费；fork 的话前缀全部命中主对话的 prompt cache，实际成本只有新增的那段提取指令。

但它的权限是锁死的。canUseTool 传的是 createAutoMemCanUseTool，逐条看这个函数：Read/Grep/Glob 无条件放行；Bash 只放行通过 isReadOnly 检查的命令，拒绝时的提示是 "Only read-only shell commands are permitted in this context (ls, find, grep, cat, stat, wc, head, tail, and similar)"；Edit/Write 只放行 file_path 落在记忆目录内的调用；其余一切工具——MCP、Agent、能写文件系统的 Bash——统统拒绝。一个只能看和记笔记的 agent。

maxTurns: 5 配合提示词里的打法说明。给它的提示词（buildExtractAutoOnlyPrompt）开头就教怎么省轮次：

> You have a limited turn budget. FileEdit requires a prior FileRead of the same file, so the efficient strategy is: turn 1 — issue all FileRead calls in parallel for every file you might update; turn 2 — issue all FileWrite/FileEdit calls in parallel. Do not interleave reads and writes across multiple turns.

第一轮并行读完所有可能要改的文件，第二轮并行写完，不许交错。而且程序把记忆目录的清单预先拼进提示词（复用了 prefetch 那套 frontmatter 扫描），agent 连 ls 都不用跑。还有一条禁令：

> You MUST only use content from the last ~N messages to update your persistent memories. Do not waste any turns attempting to investigate or verify that content further — no grepping source files, no reading code to confirm a pattern exists, no git commands.

不许查证。有意思的是主模型的提示词是反着要求的——推荐记忆之前必须先验证文件还在不在。一个负责记，一个负责用，可信度的检查放在用的那一端。

提取成功后游标才前移；失败不动，下次把这段消息重试一遍。界面上偶尔闪过的 "Saved 2 memories" 就是这个 agent 干完活的回执。

## autoDream

第二个 void 调用。src/services/autoDream/autoDream.ts，文件头注释把机制概括完了：

> Background memory consolidation. Fires the /dream prompt as a forked subagent when time-gate passes AND enough sessions have accumulated.
>
> Gate order (cheapest first):
>   1. Time: hours since lastConsolidatedAt >= minHours (one stat)
>   2. Sessions: transcript count with mtime > lastConsolidatedAt >= minSessions
>   3. Lock: no other process mid-consolidation

名字就叫 dream。三道门按成本从低到高排：距上次整理超过 minHours（默认 24 小时）——查一次锁文件的时间戳就够；这期间至少 minSessions（默认 5）个会话的转录文件被动过——Claude Code 把每次对话存成一个 JSONL 转录，数一下修改时间晚于上次整理的文件个数；最后抢锁，防止多个进程同时整理写坏记忆目录。

光时间到了不跑，是因为 dream 是全量整理，成本不低——三天没用，today 随口问一句，时间门过了但没有新东西可整理，会话门把这种空转拦下来。

跑起来还是 runForkedAgent + createAutoMemCanUseTool，和 extract 同一套壳子，但给的提示词完全不同（consolidationPrompt.ts）。开头：

> # Dream: Memory Consolidation
>
> You are performing a dream — a reflective pass over your memory files. Synthesize what you've learned recently into durable, well-organized memories so that future sessions can orient quickly.

后面是四个阶段。Phase 1 Orient：ls 记忆目录、读 MEMORY.md、浏览已有的主题文件，"so you improve them rather than creating duplicates"。Phase 2 Gather recent signal：找值得持久化的新东西，列的来源里有一条是 "Existing memories that drifted — facts that contradict something you see in the codebase now"，还允许 grep 会话转录：

> Transcript search — if you need specific context (e.g., "what was the error message from yesterday's build failure?"), grep the JSONL transcripts for narrow terms
>
> Don't exhaustively read transcripts. Look only for things you already suspect matter.

注意这个特权。全量转录是和单次对话绑定的持久化，正常情况下记忆系统不碰它——dream 是唯一被明确授权去翻所有历史转录的，但也只许带着怀疑去查证，不许通读。Phase 3 Consolidate：合并进已有文件而不是新建近似重复、相对日期转绝对日期、"Deleting contradicted facts — if today's investigation disproves an old memory, fix it at the source"。Phase 4 Prune and index：把 MEMORY.md 修回 200 行 / 25KB 以内，砍过时指针，"Resolve contradictions — if two files disagree, fix the wrong one"。

整理失败会回滚锁的时间戳，下次重试；成功了锁的 mtime 就是新的 lastConsolidatedAt。

和 extract 放在一起看就清楚了：extract 每轮跑、只看游标后的增量、禁止翻历史；dream 一天最多一次、看全量、特许翻全部转录。一个防"这轮有东西没记下来"，一个防"记下来的东西随时间腐烂"。

【TODO：Codex 的 dream 对照放这里。连名字和比喻都一样——"agent 在没人打扰的时候整理自己的记忆"。上篇说 Codex 只有事后路径没有实时路径，看完这篇可以补全对比：Claude Code 是实时为主、extract 兜底、dream 定期整理，三层】

## 总结

四条路径，两条读两条写：

| | 谁执行 | 什么时候 | 干什么 |
|------|--------|----------|--------|
| 常规读写 | 主模型 | 对话中 | 按提示词自主 Read/Write |
| prefetch | 程序 + Sonnet | 每个用户 turn，后台 | 挑最多 5 条相关记忆注入 |
| extract | fork 的受限 agent | 每轮对话结束 | 主模型没写记忆时兜底提取 |
| dream | fork 的受限 agent | ≥24h 且 ≥5 会话 | 全量整理：合并、纠错、剪枝 |

【TODO：结尾观点你来。我留一个供参考的方向：常规路径的哲学是"相信模型的判断"，这三条实验路径全是程序在补位——不指望模型每次都想起该想起的（prefetch），不指望它每次都记下该记的（extract），不指望记忆自己保持干净（dream）。两种思路在同一个代码库里并存，哪边是未来，看功能开关最后开成什么样】

【TODO：配图。四条路径一张总图；prefetch 的时序（fire 点和 collect 点在 queryLoop 里的位置）适合画一张】
