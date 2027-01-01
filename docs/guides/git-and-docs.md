# Git 与文档

[返回指南](README.md) · [安装与更新](installation.md)

## git-troubleshoot

**何时使用：**Git clone/fetch/push 出现远端、认证或网络错误时，先收集证据再提议最小修复；准备或合并 PR 时，按项目覆盖顺序选用默认集成偏好（PR 分支用 rebase 更新，合并用 squash）。[Skill source](../../skills/git-troubleshoot/SKILL.md)定义 SSH/HTTPS 分类、完整排查路径与偏好优先级。

**平台与前置条件：**Linux/macOS 已安装 Git，以及既有传输的 SSH 或 HTTPS 工具；文本 Skill 不需要 Bun/Python。需要托管平台 CLI/API 检查合并策略时，使用项目已配置的工具与授权。

**配置：**优先级为当前任务明确指令 > 项目策略（`AGENTS.md`、`CLAUDE.md`、`CONTRIBUTING.md`、ADR、PR 模板、branch protection、托管端允许的合并方式）> Skill 默认。默认要求 PR 分支 rebase 到已确认 base，发布后仅用 `--force-with-lease`；PR 合并用 squash，并保留项目要求的 trailer。诊断沿用仓库既有 remotes 与 operator 的 SSH/credential 配置，不新增工具私有变量。

**最小例子：**只读取本地事实与托管端策略：

```bash
git remote -v
git status -sb
gh repo view --json mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed
```

**输出：**目标/协议与工作区信息、错误分类及证据支持的修复建议；PR 场景输出实际使用的 base、分支新鲜度、squash/rebase/merge commit 选择及其覆盖来源。联网验证使用 canonical 中的只读 connectivity 命令，凭据挑战由主人完成。

**读写边界：**诊断不更改 remote URL/协议、push URL、upstream、代理或认证设置，不以另一 URL push 绕过错误。rebase、`--force-with-lease`、合并与分支删除都会改变本地或远端历史，需要对应授权；托管端设置与项目策略冲突时停止并报告，不按默认强行选择。read-only `ls-remote` 成功也不代表已 push；仓库级 Bun Skill-isolation smoke 不是 live authentication 验证。

## git-sync

**何时使用：**检查与已确认基线的 ahead/behind，或在明确授权下 fetch、fast-forward、rebase、对齐 detached HEAD。[Skill source](../../skills/git-sync/SKILL.md)定义 action 优先级与恢复约束；它没有 production CLI。

**平台与前置条件：**Linux/macOS、Git、已有 remote；不要求 Bun/Python。Bun 只用于维护者的隔离 Git contract tests。

**配置：**显式选择 `ACTION=check`、`BASE_REF=<confirmed-ref>`、`REMOTE=<configured-remote>`，这些是工作流输入，不是可执行程序或自动读取的 env 配置。不要省略 ACTION 让检查请求变成 canonical 默认 rebase 路径。

**最小例子：**离线对已固定的本地 commit/ref 比较：

```bash
git status --porcelain
git rev-parse --abbrev-ref HEAD
git rev-list --left-right --count 'HEAD...<confirmed-local-ref>'
```

**输出：**left 为 HEAD-only、right 为 base-only 的提交数及 branch/detached identity。若基线为 remote-tracking ref，canonical 要求先 fetch 再比较；fetch 更新 refs 且需要网络，旧本地 ref 只能表示缓存状态。

**读写边界：**check 不对齐源码；fetch 改 remote-tracking refs；rebase/ff/align 改本地 Git 状态，分别需要所选 action 的授权与前提。Rebase 保留可恢复 backup，detached alignment 必须已证明旧 HEAD 可恢复；保留用户未提交内容。此 Skill 不创建/合并 PR、不清理 worktree、不修改 remote/upstream，不隐式 push。

## docs-no-revision-markers

**何时使用：**创建或整理应长期维护的公共说明，避免文档级修订标记。[Skill source](../../skills/docs-no-revision-markers/SKILL.md)规定稳定路径、正文及允许的 subject-matter 例外。

**平台与前置条件：**任何文本编辑环境，不需要 runtime、外部账户或 native tools。

**配置：**无必需环境变量；确认目标文件、主题语义和项目文档约定。

**最小例子：**请求 agent：「按 docs-no-revision-markers 在 `docs/guides/setup.md` 编写安装说明，使用主题标题并自然换行。」这里的路径是使用者项目中的建议产物名，不是本仓库现有页面入口。

**输出：**语义路径与主题标题，正文不包含 Draft/WIP、文档编号式修订后缀、修订历史或更新时间元数据。实际 API/product 标识若属于主题内容仍可保留；历史由 Git 管理。

**读写边界：**只编辑授权文档，不自动重命名其它文件或修复全仓内容；若改路径，更新受影响链接。文本审阅不等于应用、CLI 或部署验证。

## markdown-doc-style

**何时使用：**创建、编辑或审阅 Markdown、README、Spec、指南、Skill 文件及同类文档源文本，要求正文自然段保持单一物理行。[Skill source](../../skills/markdown-doc-style/SKILL.md)定义语义单元、语法换行例外、正反例和审查清单。

**平台与前置条件：**任何文本编辑环境，不需要 runtime、外部账户或 native tools。

**配置：**无必需环境变量；先区分普通正文段落与标题、列表、表格、引用、代码块、frontmatter、定义和其它语法承载结构。

**最小例子：**请求 agent：「按 markdown-doc-style 整理 `docs/guides/setup.md` 的源文本；自然段保持单物理行，段落之间保留空行，不按固定列宽折行。」

**输出：**语义单元稳定、段落之间有空行、语法要求的换行保留的 Markdown 源文本；不会为了渲染宽度或 formatter 的 `lineWidth` 机械换行。

**读写边界：**只调整授权文档的源文本排版，不决定内容、项目写作政策、渲染布局、代码格式或 CI/release/architecture 规则；显式的本地格式契约优先，并应保留其必要例外。

## pre-code-gate

**何时使用：**新增模块或子系统、更换工具/技术栈、调整跨边界协议或数据库 schema/迁移，以及接入异构外部 payload 或日志之前先加载；单文件小修、文案/配置微调或 30 行以内局部改动跳过。[Skill source](../../skills/pre-code-gate/SKILL.md)定义三项强制证伪检查、简报格式与常见陷阱。

**平台与前置条件：**任何具备只读仓库与样本探测能力的环境，不要求编程 runtime、特定账户或凭据。

**配置：**无环境变量或私有配置文件；探针直接读取当前仓库配置、只读样本或脱敏生产形态数据。

**最小例子：**请求 agent：「按 pre-code-gate 对拟议的同步模块做三项证伪检查，先给出 40–60 行实现简报，暂不修改生产代码。」

**输出：**包含问题与非目标、零代码/既有工具证伪证据、10 分钟真实样本探针数据、选定不变量（附文件链接）与已减除层级的 40–60 行实现简报。

**读写边界：**检查阶段保持只读，不创建脚手架或修改生产代码；若确认无真实形态样本可读，显式记录缺口与开放风险，不以合成玩具样本替代。

## code-review

**何时使用：**评审分支、PR、提交范围或未提交变更时，先做确定性分诊，再按档位派发隔离式净室只读子代理并做实证处置。[Skill source](../../skills/code-review/SKILL.md)定义 Slot A/B 隔离、反幻觉规则、L1–L5 分层与三条处置公理；提示词模板与领域 overlay 合同见[参考文档](../../skills/code-review/references/layer-prompts.md)。

**平台与前置条件：**Linux/macOS 已安装 Git 与 Bun（无第三方包或网络依赖）。

**配置：**无环境变量或私有配置文件；从目标仓库 `<base>` 自动发现权威规范（`AGENTS.md`、`CLAUDE.md`、`CONTRIBUTING.md`、`CODING_STANDARDS.md` 及仓库自有规则/Skill 目录）。

**最小例子：**在 `code-review` Skill 目录对任意目标仓库执行只读分诊（未传范围时优先 `origin/main...HEAD`，缺省回退 `HEAD~1...HEAD`；传入 `--rounds` 可对比最近最多三轮相对同一 `<base>` 的行数演进）：

```bash
bun scripts/review_triage.ts --repo /path/to/repo origin/main...HEAD
bun scripts/review_triage.ts --repo /path/to/repo --rounds <prev_sha>,HEAD origin/main...HEAD
bun scripts/review_triage.ts --repo /path/to/repo --json origin/main...HEAD
```

**输出：**包含四类路由文件桶、四类代码行数影响统计（`production` / `test` / `docs` / `other`）、可选 `--rounds` 近三轮基线演进对比、排除项与纯 `R100` 重命名统计、重写震荡指标（`[PIVOT_ALERT]`）、三档路由（`gear_0_micro` / `gear_1_standard` / `gear_2_full`）与信号的分诊报告，以及主代理四列实证处置表（`Signal | Category | Repo / Empirical Sample Proof | Action`）、代码行数影响预估表与修复后近三轮演进表。

**读写边界：**分诊脚本与子代理评审均严格只读，不修改目标仓库、不发 PR 评论、不自动合并；按处置结果修改代码、提交或发布外部评审意见均需相应授权。
