# dsh-openevolve

[English](README.md) | **简体中文**

在 DeepSeek Harness（DSH）中运行 OpenEvolve 进化搜索。Agent 负责准备初始程序与评估器；
十二项预检通过且运行获批后，由本地 sidecar 启动。左侧 **进化** 页列出运行记录与最优
程序，右侧面板展示迭代进度、最优分数、岛屿分布与事件流。进化搜索很耗 token，开始
长跑前请先阅读下文“Token 消耗”。

包名：`@deepdarksorrow/dsh-openevolve`。

## 安装

通过 DSH 的插件管理器将其作为 DSH 插件 bundle 安装：可以指向本目录作为本地 bundle，
也可以指向已发布的 Git 仓库。包内声明了 `dsh.bundle.patch` 用于注册宿主插件，
`dsh.client` 负责加载侧边栏 UI。启用后，侧边栏会出现 **进化**（英文界面为
**Evolution**）页面。

本版本面向 DSH `0.4.0-rc.1` 及后续 0.4 版本（`engines.dsh: ^0.4.0-rc.1`）。
插件路由改用 DSH 的路由级 `auth: 'required'` 鉴权策略，不再调用已移除的
`connection.requestRejection` 钩子。

## 语言

插件跟随 DSH 的全局语言（**设置 → 通用 → 语言**），自身没有单独的语言设置。

- 运行时界面文案在 `lib/client.js` 中以 `openevolve` 命名空间注册：`ZH_DICTIONARY`
  保存静态标签，`ZH_TEMPLATE_DICTIONARY` 保存 `{0}` 形式的模板，`ZH_EXTRA` /
  `ZH_EXTRA_TEMPLATES` 保存较长的提示。英文词典由同一组 key 生成，因此英文源字符串
  本身就是 key。
- 插件卡片元数据位于 `locale/zh.json` 和 `locale/en.json`，DSH 会根据当前语言选择
  对应文件。
- 切换语言后，标签、状态、按钮和提示会重新渲染，无需刷新页面。Sidecar/Python 的
  输出和原始日志保持英文，便于排查问题。

新增文案时，调用 `t('English source')`（带插值的文案用 `tt` 标签模板），把中文值
加入对应词典，并保证两种语言的占位符一致。

## 工作流程

1. 你提出一个进化任务。Agent 会把 `initial_program.py`、`evaluator.py` 和
   `config.yaml` 写入工作区的 `evolution/runs/<runId>/`，并与你确认。
2. `validate` 执行十二项预检，分三档（ok / warn / fail；只有 fail 会阻断）——文件、
   语法、EVOLVE 标记（成对且非空）、解释器依赖、评估器契约（返回值必须包含
   `combined_score`）、依赖与环境（本地模块必须位于运行目录，第三方包必须能在进化
   解释器中导入）、配置、冒烟评估、坏输入鲁棒性、可重复性、分数合理性，以及 LLM
   鉴权（通过带鉴权的 `GET /models` 探测，因此密钥错误会在一秒左右失败，而不是等到
   每一轮都重试四次之后）。三项行为检查是为了在运行开始前拦住那些原本要浪费五轮
   才会暴露的问题：评估器在畸形候选上抛异常、分数在多次运行间抖动、种子分数不是
   有限数或已经达到目标。前两项各多花一次评估；如果种子本身评估较慢，则会跳过并
   给出说明。
3. 你在右侧边栏批准运行。没有批准就不会启动；批准会绑定到运行文件的哈希（包括
   `prepare` 复制进来的依赖模块）以及解释器。
4. Python sidecar 在进程内驱动 OpenEvolve，每秒写一次状态快照，并维护只追加的事件
   日志。右侧边栏显示实时迭代、分数、最优程序、岛屿和事件流；左侧 **进化** 页列出
   所有运行及其详情。

## Token 消耗

进化搜索是一项很耗 token 的工作。每一轮都会带着当前程序向模型发起请求，请模型提出
修改；几百轮下来至少是几百次大提示词请求，可能消耗数百万 token，并产生可观的 API
费用。具体消耗取决于模型、代码与提示词大小、迭代预算，以及 OpenEvolve 每轮实际
发起的请求数。

插件的预算按迭代轮数计算，而不是按 token 计算，也不设 token 或费用上限。建议首次
运行时把 `maxIterations` 设小一些（例如 5–20，有明确目标时同时设置
`targetScore`），确认单轮成本符合预期后再提高预算。API 用量由模型服务商计费，本
插件不负责计量或计费。

## 编写初始程序与评估器

在动笔之前，skill 的第一条规则是先问而不是猜：改哪个文件、哪一段、什么算“更好”、
跑多少轮——通过 DSH 自带的 `ask_user_question` 提问，给出选项和推荐默认值，而不是
抛出一堆开放问题。被跳过的问题不会重复询问；默认值会作为假设写入 `plan.md`。

这两个文件的规则——`EVOLVE-BLOCK` 应包住哪些行、指标为什么必须命名为
`combined_score`、如何让分数有继续上升的空间、坏候选不能导致评估器崩溃——都随
`skill/SKILL.md` 以 skill 形式提供，并通过 `ctx.skills` 注册为 `dsh-openevolve`。
常驻上下文里只有一行目录条目；正文在模型调用 `skill({name:"dsh-openevolve"})` 时
加载，工具描述和 `prepare` 返回的 `next` 都指向它。这些内容不会在常开的系统提示词
中重复。

有一条规则值得在这里重复：OpenEvolve 评估的是每个候选的**临时副本**
（`openevolve/evaluator.py:286`），因此 `program_path.parent` 并不是运行目录。请通过
`Path(__file__).resolve().parent`（评估器自身所在目录）定位依赖和数据，并对不可用的
程序返回 `error` / `feasible: false`，而不是只返回一个最低分哨兵值——自检也以同样
方式运行候选，并把报告错误的种子视为不可用。

保存某次运行的参数或代码时，文件写入后立即返回；完整的自检随后在后台运行，侧边栏
会显示“重新自检中…”（英文界面为 “Re-running self-check...”）提示，而不是让保存
按钮一直等上几十秒——评估器较慢时可能需要这么久。

## 编写运行报告

运行结束后，`openevolve({action: "report"})`（只读）会返回撰写报告所需的全部材料，
并已做折叠，避免 200 轮生成 200 段文字：每轮一行的 `trace`、真正刷新过当前最优的
少量 `records`、`directions`（把 `changes` 文本相近的尝试合并为一条思路）、按失败
机制去重并附 `error` 文本的 `failures`，以及 `plateaus`（连续三轮及以上没有产生新
最优）。每条记录带有其父记录（`parentId`、`parentChanges`）、是否位于最终最优的
祖先链上（`onBestPath`）、有多少后代从它继续，另有从种子到最终最优的 `lineage`
数组——因此，某次分数提升即使最终没有进入最优代码，也可以被如实报告。报告还包含
最优程序相对种子的行级 diff、被跳过的轮次及原因、校验摘要、`plan.md`，以及最终的
`initialScore → bestScore` 和停止原因。不传 `runId` 时取最近一次运行。

写作规则位于第二个内置 skill `dsh-openevolve-report`：五个部分（问题背景、进化思路、
尝试过的思路、最优思路、最终效果），以及引用规则——数字来自 `report`，失败的尝试
也要写，评估失败的最优程序不算提升。

## 环境要求

- 用于进化的解释器必须能够导入 `openevolve`（以及 `openai`、`pyyaml`、`numpy`、
  `tqdm`、`dacite`）。插件不捆绑 OpenEvolve：它只调用公开入口（`load_config`、
  `OpenEvolve`）以及 OpenEvolve 已暴露的对象字段，所有这类接触都集中在
  `python/adapters.py`。请把插件指向安装了官方 OpenEvolve **0.4.x** 且未做修改的
  解释器（适配层也接受 0.3.x），例如名为 `llm` 的 conda 环境：先
  `pip install /path/to/cloned/openevolve`，再使用
  `/path/to/conda/envs/llm/bin/python`。
- 工作区 `.env` 中需要提供 `DEEPSEEK_API_KEY`。OpenEvolve 0.4.x 只从进程环境解析
  `${DEEPSEEK_API_KEY}`，因此插件会在启动 OpenEvolve 和自检之前自行加载该文件
  （`adapters.apply_dotenv`）——密钥不会写入 YAML 或日志。
- 插件不附带种子示例。`prepare` 接收初始程序与评估器的方式有两种：工作区文件路径
  （`initialPath` / `evaluatorPath`），或内联源码（`initialCode` / `evaluatorCode`），
  因此不会预先假定任务形态。

## 写入的文件

只写入 `<workspace>/evolution/runs/<runId>/`（该运行自己的目录），以及
`$DSH_PROFILE_DIR/openevolve/` 下的插件状态：

- `index.json` —— 运行索引。`DSH_PROFILE_DIR` 未设置时回退到
  `$HOME/.dsh/openevolve`。
- `settings.json` —— 插件配置。API key 以 `0600` 权限保存，且永远不会回传给客户端
  （只返回掩码提示）。
- `environment.json` —— 最近一次探测到的解释器。

不会写入会话事件：运行目录是唯一事实来源，因此历史记录在重启后仍然存在。

## 单次运行的预算、检查点间隔与目标分数

迭代预算、检查点间隔和目标分数不是插件配置：它们随任务变化（一个谜题可能 5 轮，
一个困难指标可能要几百轮）。它们属于运行本身：右侧“当前进化”面板通过
`POST /evolve/runs/:id/action` 传入
`{action: "configure", maxIterations, checkpointInterval, targetScore}` 来修改。宿主
会重写 `config.yaml`（预算 / 间隔）和 `run.json`（以及 `goal.targetScore`；
OpenEvolve 没有目标分数的配置键——sidecar 把它传给
`controller.run(target_score=...)`），并在 `initial_program.py` 和 `evaluator.py`
与用户批准时逐字节一致的前提下，把现有批准重新绑定到新的配置哈希；否则批准会被
撤销，需要重新执行自检和批准。空的 `targetScore` 会清除目标（跑满预算）；因达到
目标而提前停止的运行仍然可以恢复，而恢复时如果最优分数已经超过目标，则该次尝试
忽略目标。

## 检查点与恢复

OpenEvolve 每隔 `checkpoint_interval` 轮写一次全库检查点（默认：预算的一半），位于
`<run>/openevolve_output/checkpoints/checkpoint_<n>/`。状态为 `failed` 或 `stopped`
的运行可以从最新的检查点恢复：sidecar 以
`evo_sidecar.py <run_dir> --resume <checkpoint_dir>` 启动，只消耗剩余预算（预算 5、
检查点在 4 -> 再跑一轮），并从 `programs.jsonl` 初始化 `seen`，避免已经记录的程序
被重复写入。恢复会保留该次尝试的事件/程序，并发出 `run_resumed`；重新开始则会把
它们归档到 `.dsh/attempts/` 下。

进度从检查点保存的程序读取（`iteration_found`），而不是根据目录名判断：最后一个
检查点按预算命名（只跑了六轮时也叫 `checkpoint_10`），并且在并行进化下第 5 轮可能
早于第 4 轮完成，导致 `metadata.json` 的 `last_iteration` 落后于数据库。恢复前，
sidecar 会把 `last_iteration` 重写为检查点中最高的 `iteration_found`（保留
`metadata.json.resume-backup`），以免已经完成的轮次被再次生成。

检查点无法覆盖它写入**之后**才完成的轮次：停止一个五轮运行、而最新检查点在第四轮
时，第五轮只存在于 `programs.jsonl` 中。恢复会重新生成这一轮，因此 sidecar 先把
这些记录移到 `.dsh/attempts/<stamp>-orphaned-rounds/` 并发出 `resume_pruned`——恢复
的那一轮生成后，每个迭代在树中恰好出现一次。

## 修改任务代码

`initial_program.py` 和 `evaluator.py` 属于任务，而不是正在进行的某次运行，因此它们
位于任务页（在左侧列表点击某次运行后出现的详情面板），而不是右侧监控面板。

- 首次启动前，两个文件都会展开且可编辑；保存时调用
  `POST /evolve/runs/<id>/file`，传入 `{name, text}`。
- 只有 `initial_program.py` 和 `evaluator.py` 可写，且初始程序必须保留
  `EVOLVE-BLOCK-START` / `EVOLVE-BLOCK-END` 标记。
- 保存会重写文件、撤销批准和自检报告、把运行退回 `draft`，并重新执行自检。如果
  运行已经启动过，上一次尝试（事件、程序、检查点、日志）会先归档到
  `.dsh/attempts/<stamp>/`——旧检查点无法再恢复，因为评估器已经改变。
- 运行存活期间，面板为只读。

## 许可证

MIT。见 [LICENSE](LICENSE)。

## 第三方软件

本插件依赖 [OpenEvolve](https://github.com/codelion/openevolve)，其许可证为
Apache-2.0。OpenEvolve **不会**被打包进本插件，也不会被本插件修改；必须在进化
解释器中单独安装。见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
