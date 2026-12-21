# 休止符

[English](README.md)

在对话末尾保存私人结语，记录工作进度或思考笔记而不继续触发新一轮对话。

- 回合结束后在输入框输入草稿，按住 `Mod`（macOS 为 `⌘`，
  Windows / Linux 为 `Ctrl`）点击 `𝄽` 或按 `Mod+Enter` 保存首条结语。
- 已有结语后，`𝄽` 会留在发送位，点击或按 `Enter` 即可追加段落（结语及 `@` 引用、引文和附件均保存在当前浏览器）。
- 也可以在输入末尾输入 `/closing-note` 保存或追加结语笔记：直接接在文字后按 `Enter`，
  或用空格、标点分隔后在斜杠菜单中选中，不会发送给模型。
- 结语下方显示最近保存时间以及 **复制**、**回退**（将全文移回空输入框继续编辑）和 **发送**（作为普通消息发出，
  支持以 `/` 开头的文本）。

需要 DeepSeek Harness `0.2.2-rc.5`。
可在 **会话模块化改良计划** 中直接开启 **休止符**，或在源码目录运行 `pnpm install` 后从 **插件 → 添加插件** 选择本目录。

## 实拍截图

回合末尾已保存的两段私人结语卡片（带时间戳与 **复制**、**回退**、**发送** 操作）以及输入框右下角常驻的 `𝄽` 休止符按钮。

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/main-dark.png"> <img
width="630" alt="对话末尾已保存的结语笔记卡片与输入框常驻休止符按钮" src="docs/assets/screenshots/main-light.png"> </picture>

[项目文档](docs/README.md)
