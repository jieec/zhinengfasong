# AGENTS.md · 智数 AI 律师项目规矩

- 项目：智数 AI 律师，PC Web 法律 AI 工作台，严格对标无忧吾律（wulv.milvzn.com）的功能流程与布局形态；文案与素材用原创，不假冒吾律的 AI 责任险等合作背书。
- 当前阶段顺序：规则规范化 → 模型接入 → 多 Agent 协作与上下文隔离 → 工作流对标；加新功能、改前端延后。规则以 docs/rules.md 为准（R-001~R-021）。
- 架构：后端 server/ 为零第三方依赖 Node.js（>=22.5，node:sqlite，SSE），入口 node server/server.js，端口 8787；前端 web/ 为 Vue 3 + Vite，npm run build 输出到 ../public。
- 模型：走 server.js 的 LLM 网关环境变量（LLM_API_BASE/KEY/MODEL_SMALL/MAIN/REASONING/THINKING_PARAM）；默认档位 small=deepseek-flash（JSON 任务关思考），main=deepseek-flash（思考），reasoning=deepseek-v4-pro；真实 key 只从环境变量读，绝不写进代码或提交仓库。
- 硬规则：金额、日期、状态迁移由规则代码计算，模型只生成文案不得改动数字；输出必须带免责声明；标的额 >= 50 万标记人工复核；占位称呼与无效电话在谈判前拦截；高风险动作（发送/盖章/提交/支付）必须人工确认。
- 验证：改 server/ 后跑 node --check 逐个检查并启动后端冒烟（访问 /chat 正常后关停）；改 web/ 后跑 npm run build 并确认 public/index.html 更新。
- 协作：分支带个人前缀（jie/ 等），不直接改 main；一个分支只做一件事；合并由 GitHub 守门人执行。
