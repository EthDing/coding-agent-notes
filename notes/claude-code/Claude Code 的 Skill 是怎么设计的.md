# Claude Code 的 Skill 是怎么设计的

Claude Code 的[官方文档](https://code.claude.com/docs/zh-CN/skills)把 Skill 描述成一组可复用的说明：写一个 `SKILL.md`，Claude 在任务相关时自动使用，或者用户通过 `/skill-name` 主动调用。

第一眼看上去，这和 auto memory 的设计很像。Memory 会先把 `MEMORY.md` 索引放进上下文，模型觉得某条记忆相关，再用 Read 读取具体文件；Skill 也只把名称和描述提前放进上下文，完整正文等到调用时才加载。两者都是渐进式披露，目的都是不让大量暂时无关的内容挤占上下文。

如果只看到这里，很容易把 Skill 理解成一种“提示词索引”：程序负责告诉模型有哪些提示词，模型发现相关内容后再把文件读进来。

但文档里还有一些不太像提示词的功能：`allowed-tools` 可以改变权限，`!`command`` 会在模型看到正文之前执行命令，`context: fork` 会启动一个 subagent。一个普通的 Markdown 文件显然做不到这些事情。

所以这篇文章想回答的问题是：**Skill 有多少逻辑是提示词完成的，又有多少是 Claude Code 硬编码完成的？**

本文主要对照 2.1.89 的抓包提示词、2.1.88 附近的源码快照，以及当前官方文档。Skill 后来增加过字段和动态发现等功能，下面只追踪最核心的本地 Skill 路径。

## 模型最开始看到了什么

先不看 `SKILL.md`，直接看真正发给模型的内容。

在 2.1.89 的抓包中，模型会收到一个叫 Skill 的工具。工具提示词大概说了这些事情：

> 可用的 skills 会出现在对话中的 system-reminder 消息里。如果某个 skill 和用户的任务匹配，必须先调用 Skill 工具；不要猜测不存在的名称。如果当前轮已经出现 `<command-name>`，说明 skill 已经加载，不要重复调用。

另外还有一条 `system-reminder`：

```text
The following skills are available for use with the Skill tool:

- update-config: Use this skill to configure the Claude Code harness...
- pdf: Read, create, inspect, render, and verify PDF files...
```

可以看到，模型最开始拿到的不是 `SKILL.md`，也不是 Skill 文件路径，而是一张非常简单的清单：

```text
skill 名称 → 一段 description
```

提示词负责告诉模型如何使用这张清单：判断用户的任务和哪一条 description 匹配，匹配时调用 Skill 工具。至于模型究竟能不能理解“用户现在想处理 PDF”和“pdf skill”之间的关系，没有额外的关键词匹配器，还是依赖模型自己的判断。

最新版的提示词更短，但逻辑没有变化：可用 Skill 以一行描述出现在 system-reminder 中，任务匹配时先调用 Skill；调用后，Skill 的说明会进入当前轮，取代模型原来的默认做法。

所以 Skill 的第一部分确实是提示词逻辑：

1. 程序暴露一张名称和描述清单。
2. 提示词要求模型检查有没有匹配的 Skill。
3. 模型完成语义匹配，并决定是否调用。

这里还没有任何神秘的东西。

## 这张清单是怎么生成的

下面开始看硬编码部分。

Claude Code 会从企业、用户、项目和插件等位置收集 Skills。项目 Skill 的典型目录是：

```text
.claude/skills/
└── my-skill/
    ├── SKILL.md
    ├── references.md
    └── scripts/
```

源码里的 `loadSkillsFromSkillsDir`（`src/skills/loadSkillsDir.ts`）只认目录形式：遍历 `.claude/skills/` 下的子目录，然后读取每个目录里的 `SKILL.md`。单独丢一份 `foo.md` 在这里不会被当成 Skill。

读到文件以后，程序把它拆成两部分：

```markdown
---
name: my-skill
description: Explain when this skill should be used
allowed-tools: Read Grep
context: fork
---

这里是正文，调用后交给模型。
```

上面是 YAML frontmatter，下面是 Markdown 正文。`parseSkillFrontmatterFields` 会从 frontmatter 中抽取 description、allowed-tools、model、context、agent 等字段，`createSkillCommand` 再把这些内容组装成一个内部的 Command 对象。

注意，这时正文已经被 Claude Code 读进内存了，但还没有发送给模型。进入上下文的只是名称和 description。

清单由 `getSkillListingAttachments`（`src/utils/attachments.ts`）生成，最终变成一种 `skill_listing` attachment；渲染消息时再被包装成前面看到的 system-reminder。源码甚至专门给这张清单规定了上下文预算：默认占上下文窗口的 1%，单条描述也有长度上限。原因很直接——这张清单只用于发现，完整内容反正会在调用时加载，过长的 description 只会浪费第一轮上下文。

支持文件也不会自动进入上下文。`SKILL.md` 只需要告诉模型某份参考资料在什么位置、什么时候读取；真正需要时，模型再用普通 Read 工具读取。这一层和 memory 的主体文件很像。

到这里可以画出 Skill 的前半段：

```mermaid
flowchart LR
    A["磁盘中的 SKILL.md"] --> B["解析 frontmatter 和正文"]
    B --> C["名称 + description"]
    C --> D["skill_listing attachment"]
    D --> E["system-reminder 进入上下文"]
    E --> F["模型判断是否相关"]
    F -->|"相关"| G["调用 Skill 工具"]
```

## 调用 Skill 不是 Read 文件

这是 Skill 和 memory 一个很重要的区别。

模型读取具体记忆文件时，真的会发出一个 Read tool_use；但调用 Skill 时，它发出的是：

```json
{
  "skill": "my-skill",
  "args": "optional arguments"
}
```

也就是说，模型并不知道 `SKILL.md` 在磁盘上的位置，也不负责自己 Read 入口文件。Claude Code 有一个专门的 SkillTool，接到名称后在已经加载的 Command 列表里查找对应 Skill。

`SkillTool.call`（`src/tools/SkillTool/SkillTool.ts`）找到 Command 以后，普通 inline Skill 会进入 `processPromptSlashCommand`，再调用 Command 的 `getPromptForCommand`。这个函数会做几件事：

1. 在正文前面补充 Skill 的根目录，方便模型寻找支持文件。
2. 替换 `$ARGUMENTS`、`${CLAUDE_SKILL_DIR}`、`${CLAUDE_SESSION_ID}` 等变量。
3. 执行正文里的动态上下文命令。
4. 把最终正文包装成一条 meta user message，重新送进 queryLoop。

于是调用后的路径是：

```mermaid
flowchart LR
    A["模型调用 Skill(name)"] --> B["SkillTool 查找 Command"]
    B --> C["展开参数和动态内容"]
    C --> D["完整 Skill 正文成为 meta user message"]
    D --> E["下一次模型请求"]
    E --> F["模型按照正文继续使用普通工具"]
```

这里说“成为一条消息”很重要。SkillTool 不是读取正文、执行正文里的每一个步骤，再把最终结果返回给模型；它只是把一套新的说明插进对话。正文写着“先读测试，再修改代码”，真正决定读什么文件、调用什么工具的仍然是模型，后续工具调用也继续走正常的 ReAct 循环。

官方文档把这个过程称为 [Skill 内容生命周期](https://code.claude.com/docs/zh-CN/skills#skill-content-lifecycle)：完整正文在调用时作为一条消息进入对话，并在会话剩余部分保持在那里。源码还用 `addInvokedSkill` 记录调用过的 Skill；发生 compact 时，`createSkillAttachmentIfNeeded` 会把最近使用的 Skill 正文重新附加到摘要后面，避免 compact 把指导原则一起压没。

所以“按需加载”只发生在第一次调用之前。调用以后，它更像当前会话新增的一段长期上下文。

## 动态上下文到底是谁执行的

官方文档支持在 Skill 正文中这样写：

```markdown
## Current changes

!`git diff HEAD`

## Instructions

Summarize the changes above.
```

表面上看，正文里出现了一个命令。一个自然的猜测是：模型读到这里以后，按照说明主动调用 Bash。

但这样有一个问题：如果命令是模型执行的，模型第一次看到的应该还是 `!`git diff HEAD``，然后下一轮才能看到 Bash 结果。文档却明确说，命令会在 Claude 看到 Skill 内容之前执行，模型只看到替换后的结果。

源码里的 `executeShellCommandsInPrompt`（`src/utils/promptShellExecution.ts`）正好解释了这一点。它用固定语法扫描正文中的 `!`command`` 和 ````!` 代码块，取出命令，调用 BashTool 或 PowerShellTool，最后用输出替换原来的占位符：

```text
原始正文
  ↓
找到 !`git diff HEAD`
  ↓
执行 git diff HEAD
  ↓
把命令位置替换成 stdout
  ↓
最终正文交给模型
```

这个行为完全是自动的。模型只决定“调用这个 Skill”，不需要再决定“执行里面的动态命令”。

不过它也没有完整走一遍普通的模型工具调用路径。这里不存在 assistant 发出的 Bash tool_use，因此不需要经过 runTools 的并发调度、工具结果配对等外层逻辑。`executeShellCommandsInPrompt` 直接调用 `hasPermissionsToUseTool` 检查权限，再调用 shell tool 的 `call`。换句话说，它复用了普通工具链路的**权限判断和工具实现**，而不是伪造一轮完整的 ReAct 工具调用。

我觉得这是一个很自然的边界：动态上下文只是“渲染提示词”，没有必要让主模型为了拿到一份 diff 多转一轮；但命令仍然具有真实副作用，所以不能绕过现有权限系统。

## allowed-tools 为什么能改变权限

`allowed-tools` 一开始比较反直觉。Skill 是项目里的一份 Markdown 文件，为什么它有资格让某些工具不再询问用户？如果它可以随便改变权限，那项目中的不可信文本岂不是能给自己授权？

先看它实际上改变了什么。

普通 inline Skill 展开以后，SkillTool 会返回一个 `contextModifier`。如果 frontmatter 中有 `allowed-tools`，这个 modifier 会把规则合并进当前 `toolPermissionContext.alwaysAllowRules.command`。后续模型按照 Skill 正文调用 Bash、Read 等工具时，仍然进入 Claude Code 原来的权限判断：

```text
checkPermissionsAndCallTool
  → canUseTool
  → hasPermissionsToUseTool
  → hasPermissionsToUseToolInner
  → 工具自己的 checkPermissions
```

只是这次权限上下文里多了 Skill 提供的 allow rule，所以匹配的调用可以得到 allow。

因此，`allowed-tools` 并没有创造第二套权限系统，也没有修改一个全局的“万能开关”。它只是向现有权限判断临时叠加规则。Skill 结束、上下文恢复后，这层规则也不会变成永久配置。

那不可信 Skill 怎么办？这里还有另一层检查。Skill 本身也是一个工具调用，`SkillTool.checkPermissions` 会先处理用户对 Skill 工具配置的 deny/allow rule。源码还维护了一份 `SAFE_SKILL_PROPERTIES`：只有安全属性的 Skill 可以自动放行；如果 Skill 带有不在安全列表中的有效属性，就回退到 ask，让用户批准执行这个 Skill。这个 allowlist 还有一个很好的性质：以后新增的字段如果没有经过审查，默认也会要求权限，而不是意外成为安全字段。

用户自己输入 `/skill-name` 是另一条路径。这本身已经是明确的主动调用，不需要再弹出“是否允许使用 Skill”的问题；项目 Skill 的能力边界还受到工作区信任和用户权限配置约束。官方文档也提醒，接受项目之前应该检查其中的 Skills，因为 [`allowed-tools`](https://code.claude.com/docs/zh-CN/skills#pre-approve-tools-for-a-skill) 和项目设置里的权限规则具有类似的效果。

所以更完整的说法是：

> Skill 可以临时增加权限规则，但不能跳过权限系统；被动调用一个带能力的 Skill，本身也可以成为需要授权的动作。

## context: fork 改变了什么

普通 Skill 的正文进入主对话，因此能看到当前对话的全部历史，也会持续影响后续工作。但有些 Skill 描述的不是一套指导原则，而是一项相对独立的任务，比如“研究这个模块并返回结果”。这时可以写：

```yaml
---
description: Research a topic thoroughly
context: fork
agent: Explore
---
```

这不是一句提醒模型“最好委派给 subagent”的提示词。`SkillTool.call` 里有一个硬编码分支：

```text
command.context === "fork"
    → executeForkedSkill
否则
    → processPromptSlashCommand
```

`prepareForkedCommandContext` 会先正常渲染 Skill——参数替换、动态命令和 allowed-tools 都照常处理——然后选择 `agent` 指定的 agent 类型；如果没有指定，就使用 `general-purpose`。接着它只用渲染后的 Skill 正文创建一条新的 user message，交给新的 agent 运行。

因此官方文档说 fork 后的 Skill [无法访问主对话历史](https://code.claude.com/docs/zh-CN/skills#run-skills-in-a-subagent)：它得到的任务就是 `SKILL.md` 正文，而不是“主对话历史 + Skill 正文”。完成后，Claude Code 从 subagent 最后一条 assistant message 中提取结果，再作为 SkillTool 的结果返回主对话。

```mermaid
flowchart LR
    A["主模型调用 Skill"] --> B{"context 是否为 fork"}
    B -->|"否"| C["正文进入主对话"]
    B -->|"是"| D["正文成为 subagent 的任务"]
    D --> E["subagent 独立运行 ReAct 循环"]
    E --> F["最终结果返回主对话"]
```

这也解释了为什么官方文档强调：`context: fork` 适合任务型 Skill，不适合只有“遵循这些 API 规范”之类背景知识的 Skill。一个隔离的 agent 如果只收到规范，没有收到要完成的任务，它当然不知道该做什么。

## SKILL.md 到底严格不严格

看到 `context: fork`、`allowed-tools` 这些字段以后，我原本觉得 Skill 是一种严格的配置文件。Memory 文件写错一点通常不会怎样，因为模型只是用 Read 和 Write 操作文本；Skill 的字段会真正改变运行时行为，看起来应该在进入列表前经过完整校验。

但源码采取的策略比这个猜测宽松。

frontmatter 的处理分三步：

1. 用正则截取文件开头两个 `---` 之间的区域。
2. 用 YAML 解析器把文本变成对象。
3. 从对象中挑出 Claude Code 认识的字段。

假设本来应该写：

```yaml
context: fork
```

却误写成：

```text
context是fork
```

这行无法产生一个名为 `context`、值为 `fork` 的 YAML 字段。YAML 解析失败时，`parseFrontmatter` 会尝试做一次兼容性修复；如果仍然失败，只记录调试警告，然后把 frontmatter 当成空对象，而不是让整个 Claude Code 报错退出。

即使 YAML 语法合法，字段值也要精确匹配。源码对 context 的处理就是：

```text
frontmatter.context === "fork" ? "fork" : undefined
```

所以 `context: frok` 不会报致命错误，也不会 fork，只会退回默认的 inline 行为。

更有意思的是，frontmatter 解析失败不一定会让整个 Skill 消失。只要目录和 `SKILL.md` 存在，loader 仍然可能用目录名作为命令名称、用正文第一段作为 description，继续构造 Skill。结果就是：它可能仍然出现在列表中，只是所有依赖 frontmatter 的能力都没有生效。

因此 Skill 不能简单归类成“严格格式”：

> 它的语法解析和能力触发条件是严格的，但失败策略是宽松的。

这种设计对安全字段尤其合理。拼错 `allowed-tools` 不应该意外获得更大权限，拼错 `context` 也不应该莫名启动另一种执行环境；无法识别时回到能力更少的默认值。不过代价也很明显：配置写错后可能静默降级，作者以为功能已经生效，实际却没有。

## 再看提示词逻辑和硬编码逻辑

现在可以回到最开始的问题。

Skill 中由提示词完成的逻辑主要有：

- 根据 description 判断当前任务是否匹配某个 Skill。
- 理解并执行 `SKILL.md` 正文中的步骤和约束。
- 判断什么时候需要读取 supporting files。
- 在正文加载后选择具体工具、参数和工作方法。

硬编码完成的逻辑主要有：

- 发现 Skill 目录，解析 frontmatter，处理优先级和重复项。
- 在上下文预算内生成名称与 description 清单。
- 提供 SkillTool，并把完整正文作为新消息插回 queryLoop。
- 替换参数、路径和会话变量。
- 在模型看到正文之前执行动态上下文命令。
- 把 `allowed-tools` 叠加进已有权限上下文。
- 根据 `context: fork` 选择 inline 或 subagent 执行。
- 在 compact 后保存已经调用的 Skill 内容。

从这个角度看，Skill 和 auto memory 确实属于同一种 harness 设计思路：都把大量语义判断留给模型，只硬编码很少的索引、生命周期和安全边界。

但两者仍然有本质区别。Memory 基本是一套模型与文件之间的约定：程序注入索引，模型通过普通文件工具自由读写。Skill 则有一个明确的运行时入口 SkillTool，还有一小块能改变上下文装配、权限和执行位置的 frontmatter。

所以我现在更愿意这样概括：

> `SKILL.md` 的正文是一份宽松的模型协议；frontmatter 是一层很薄的运行时协议。Claude Code 把两者组合起来，做成了一个可按需插入 ReAct 循环的上下文模块。

它还不是完整意义上的插件。插件可以一起打包 Skills、agents、hooks、MCP servers 等多种扩展；Skill 更像其中最小、最贴近模型的一块。但它也已经不只是“保存到文件里的提示词”了。
