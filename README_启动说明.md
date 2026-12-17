# 影像创作工作台 · 源码启动说明

## 快速启动（Muse 空间内）
1. 安装 Bun 1.3+，然后 bun install
2. bun run build（先服务端 server/dist/actions.js，再前端 client/dist/）
3. 入口：client/dist/index.html；数据库迁移在 drizzle/，随部署自动建表。

## 重要说明：平台依赖
- package.json 里 @hatch/space-sdk 与 three 等个别依赖用 file: 指向 Muse 平台内的本地路径，只在 Muse 环境里存在。在自己电脑上跑，需要先把这些 file: 依赖换成 npm 上对应的公开包，并把 @hatch/space-sdk 的调用改为你自己的后端实现或去掉。
- 文本/图片/视频生成默认走 Muse 平台内置通道；外部模型（对话/生图/生视频/配音）需在空间内「外部模型」里填自己的 OpenAI 兼容接口地址、API Key、模型名。
- 本包不含任何 API Key 与用户数据：数据库（app.db）、node_modules、构建产物均已排除。
