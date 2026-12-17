# Data Plan

## Context provenance
- `你可以在空间里按照它的包帮我创建一个带画布、导演台、节点连线的完整工作台`（用户原话；本空间按资源包的功能结构自研重建，不直接安装/运行包内未受信任代码）
- 资源包 `~/workspace/user/files/-.zip`（用户上传）：`unzip -l` 显示 55 个文件，含 client/src/App.tsx、client/src/director/（DeskApp/StageCanvas 等）、server/src/actions.ts、drizzle 0001–0014、PACKAGE-NOTES.md、安装说明.md、AGENTS.md。
- 包内 PACKAGE-NOTES.md（作者：造梦先生）定义的功能面：门户首页（Agent 对话区＋画布/技能库/数据/外部模型四入口）、无限画布五类节点（文本/图片/视频/音频/导演台）、节点连线引用与提示词 @ 引用、画布对话面板、技能库（启用开关、对话勾选/@ 生效、.md 上传回填）、数据统计、外部模型四条 OpenAI 兼容通道（对话/生图/生视频/配音，Key 只存服务端、页面只显示末 4 位、加载模型多选）、备份导出/导入（含媒体、重复导入不翻倍）、回收站软删恢复。
- 包内 AGENTS.md 定义的数据面：projects/nodes/edges/chat_messages/skills/api_settings/director scenes 表结构与动作清单，作为本空间自研实现的字段与动作参照（不复制其代码）。
- 父对话中助手已说明该包未通过执行风险检查、不能直接安装；用户随即改为要求按包创建一个完整工作台，因此本构建为功能等价的自研实现，并保留作者署名说明。

## Tested sources
### 用户上传资源包（功能规格来源）
**Used by**: 全部界面与动作设计
**Test command**: `unzip -l ~/workspace/user/files/-.zip` 与 `unzip -p ~/workspace/user/files/-.zip PACKAGE-NOTES.md` / `安装说明.md` / `AGENTS.md`
**Sample output**: 55 files；造梦画布五类节点、连线引用、3D 导演台（舞台/人物/道具/机位运镜/灯光环境/时间轴/分镜）、技能库、数据统计、外部模型四通道、备份与回收站；表 jj_projects/jj_nodes/jj_edges/jj_chat_messages/jj_skills/jj_api_settings/dd_scenes。
**Processing**: 只读取说明文档提取功能规格；不解压运行、不复制包内源码，全部功能以本空间自己的代码实现。

### Muse 平台内置通道（SDK 类型核查）
**Used by**: 文本生成与对话（ctx.inference.complete，支持图片附件做提示词反推）、图片生成（ctx.tool.generate_media，产物落 ctx.blobs）、视频生成（ctx.agent.spawnTask 后台任务＋completeVideoGeneration 回填动作）、媒体上传存储（ctx.blobs.put/getUrl）
**Test command**: 查阅脚手架 `node_modules/@hatch/space-sdk/dist/index.d.ts`、`verticals.d.ts`、`server-contract.d.ts` 中 InferenceClient / SpaceToolClient.generate_media / AgentClient.spawnTask / BlobClient 的签名
**Sample output**: `generate_media(prompt, {orientation}) -> {blobKey, url, contentType, bytes}`；`inference.complete(prompt, {schema, system, images})`；`spawnTask(message, {expectsAction})`；`blobs.put(key, data, {contentType})`。
**Processing**: 生成结果持久化 blob_key 到节点行，渲染用服务端返回的 own-origin URL；视频走后台任务异步回填，节点状态 pending/done/failed 如实呈现。

### 外部模型通道（用户自备）
**Used by**: 外部模型设置页与可选的对话/生图/生视频/配音生成
**Test command**: 无固定端点可测——接口地址与 Key 由用户在页面填写（与原包一致，部署后为空）
**Sample output**: 不适用
**Processing**: 服务端按 OpenAI 兼容协议请求用户填写的 base_url（GET /models 测试与拉模型列表、/chat/completions、/images/generations、/audio/speech 等）；Key 只存服务端表，读取动作只回是否已填与末 4 位。因主机由用户运行时填写，无法预先声明固定 host。

## Long-term data behavior
- **Refresh policy**: 无外部数据源、无定时刷新；所有数据为用户在空间内创建的项目/节点/连线/对话/技能/设置，动作写入后 invalidateQueries 即时刷新。
- **Growth**: 项目、节点、连线、对话、技能均由用户增删；删除项目为软删进回收站，彻底删除才清节点/连线/媒体。
- **Ordering**: 项目按最近打开排序；节点按 z 序与创建时间；对话按时间正序；统计页最近项目/节点按更新时间倒序。
- **Time semantics**: created_at/updated_at 为服务端写入时刻，界面按查看者本地时区渲染；生成耗时 gen_seconds 为实测秒数。

## Rejected approaches
- **Tried**: 直接安装资源包源码部署
  **Why rejected**: 父对话中已判定该包未通过执行风险检查；用户改要求按包创建工作台，故自研等价实现，不运行包内代码。
- **Tried**: 用 ctx.tool.generate_media 做视频生成
  **Why rejected**: 该通道只生成图片；视频按原包路径走后台 agent 任务生成后经回填动作落节点，外部视频通道作为可选替代。
