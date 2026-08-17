# Coding Agent Notes

读 coding agent 源码留下的笔记，主要是 Claude Code。在线阅读：https://ethding.github.io/coding-agent-notes/

## 笔记

- [Claude Code 的沙箱是如何构建的](notes/claude-code/Claude%20Code%20的沙箱是如何构建的.md) — 从 Bubblewrap 生成的真实命令出发，拆解 SRT 在 Linux 上的网络隔离、代理链路和 seccomp
- [Claude Code 的 Skill 是怎么设计的](notes/claude-code/Claude%20Code%20的%20Skill%20是怎么设计的.md) — 从按需加载出发，拆解 Skill 的提示词逻辑、运行时协议、权限和 subagent 执行
- [Claude Code 的 auto memory 是怎么设计的（上）](notes/claude-code/Claude%20Code%20的%20auto%20memory%20是怎么设计的（上）.md) — 常规路径：MEMORY.md 索引、四种记忆类型，以及新旧两版提示词的对比。实验性路径留在下篇
- [Claude Code 的 auto memory 是怎么设计的（下）](notes/claude-code/Claude%20Code%20的%20auto%20memory%20是怎么设计的（下）.md) — 实验性路径：相关记忆预取、对话后提取和定期整理（粗稿 v2）

## 目录

- `notes/` 笔记正文
- `references/` 引用的原始材料，比如各版本的提示词原文（双语）
- `experiments/` 能跑的小实验
- `assets/` 图片

## 关于我

大二在读，2026 年 7 月开始学 coding agent，之前的技术栈和这个方向没什么交集。读源码是我目前找到的最快的学习方式，这个仓库就是过程中攒下的笔记。写错的地方提 Issue 告诉我。
