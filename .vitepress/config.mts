import { withMermaid } from 'vitepress-plugin-mermaid'

const sandboxNote = '/notes/claude-code/Claude Code 的沙箱是如何构建的'
const skillNote = '/notes/claude-code/Claude Code 的 Skill 是怎么设计的'
const autoMemoryNote = '/notes/claude-code/Claude Code 的 auto memory 是怎么设计的（上）'
const autoMemoryPart2Note = '/notes/claude-code/Claude Code 的 auto memory 是怎么设计的（下）'

export default withMermaid({
  lang: 'zh-CN',
  title: 'Coding Agent Notes',
  description: 'Coding Agent 源码阅读与实验笔记',
  base: '/coding-agent-notes/',
  cleanUrls: true,
  themeConfig: {
    nav: [
      { text: '首页', link: '/' },
      { text: 'Claude Code', link: sandboxNote }
    ],
    sidebar: [
      {
        text: 'Claude Code',
        items: [
          { text: 'Claude Code 的沙箱是如何构建的', link: sandboxNote },
          { text: 'Claude Code 的 Skill 是怎么设计的', link: skillNote },
          { text: 'Claude Code 的 auto memory 是怎么设计的（上）', link: autoMemoryNote },
          { text: 'Claude Code 的 auto memory 是怎么设计的（下）【粗稿 v2】', link: autoMemoryPart2Note }
        ]
      }
    ]
  }
})

