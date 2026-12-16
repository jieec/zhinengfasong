# 项目长期记忆 · 智数 AI 律师（智能法诉系统）

## 产品定位
- 高度复刻「无忧吾律」（wulv.milvzn.com/chat）的 PC Web 法律 AI 工作台，仅桌面端（不做移动端，body min-width 1200px）。
- 品牌名用「智数」（非吾律）；吉祥物为 AI 原创（web/public/brand/mascot.png，透明底）。
- 用户要求：前后端都要、技术栈尽量与吾律一致、界面与功能高度相似。

## 技术栈约定
- 前端 `web/`：Vue 3.5 + Vite 6 + Pinia + vue-router 4（history）+ axios（baseURL `/api/v1`）+ markdown-it + highlight.js；构建产物输出 `public/`。
- 后端 `server/`：Node.js ≥22.5 零依赖（原生 http + `node:sqlite` WAL + 文件存储）；`server/v1.js` 提供吾律式 `/api/v1/*`，`server/server.js` 保留旧 `/api/*` 并静态托管 `public/`（SPA fallback）。
- 接口信封 `{code,message,data}`：成功 `code:0`；未登录 `code:2002` + HTTP 401；参数错误 `code:400` + HTTP 400；未找到 `code:404` + HTTP 404。
- 鉴权：登录返回 token（Cookie `sessionID` + `Authorization: Bearer` 双支持）；演示验证码固定 `123456`。
- 对话流：`POST /api/v1/conversations/:id/messages` → `GET /api/v1/conversations/:cid/:mid/stream` SSE（`trace/thinking/delta/card/done`，服务端保存事件可重放）；动作 `POST /api/v1/actions/:kind`。
- 默认端口 8787；数据 `data/app.db` + `data/uploads/`；演示兑换码 ZHISHU-PRO-2026 / ZHISHU-TEAM-2026 / ZHISHU-BEANS-500（每账号限一次）。
- 多 Agent：`server/agents.js` 为 Supervisor 协作引擎（10 个 Agent，含 `code` 对齐吾律备案命名；`modelEnv/modelHint/system` 随 `/api/v1/agents` 返回）。接入 Key 后单条消息：RouterAgent 意图（规则优先，小模型可选）→ Supervisor 任务规划（`PLANS`）→ 专家生成（规则结果为 ground truth）→ ReviewAgent 规则+小模型质检 → 有异议退回专家修订（问题数减少才采纳，否则规则补免责声明）→ 复核通过；未配 Key 全回退规则。消息/动作均产出 `meta.trace` 经 SSE `trace` 下发；新表 `agent_runs`、`llm_logs`。
- 模型网关：`LLM = {base,key,model,smallModel,mainModel,reasoningModel,thinkingParam,enabled,completeFull,complete}`；环境变量 `LLM_API_KEY/LLM_API_BASE/LLM_MODEL_SMALL/LLM_MODEL_MAIN/LLM_MODEL_REASONING/LLM_THINKING_PARAM`；默认 `deepseek-v4-flash`（小）/`deepseek-v4-pro`（主/推理）；深度思考参数默认 `{thinking:{type:'enabled'}}`，通义用 `{"enable_thinking":true}`。前端 `chat.deepThink` 开关（Composer `.think-toggle`），消息 `meta.thinking` 由 MessageItem `.think-panel` 折叠展示；SkillView 展示每个 Agent 推荐模型与系统提示。
- 催款/谈判剧本在 `server/playbook.js`（利息+违约金明细、5% 减免提醒、AI 外呼模拟、谈判双重校验与大纲、还款协议），纯函数无 IO；催款状态机存 `tasks.data.flow`（`advanceFlow`/`collectionSteps`）。
- 套餐次数在 `server/quota.js`（表 `usage_quota`，免费按月 2/5/5/2，pro 按年 10/100/50/100 对齐吾律；`GET /api/v1/quota`）；动作 `doc_seal/contract_review/filing_create/collection_dispatch/collection_call/negotiation_call` 扣减额度，超额返回 400。
- 新增动作：`collection_remind/dispatch/call/escalate`、`negotiation_call/agreement`、`contract_qa`；`negotiation_from_task` 返回信息收集表单（不再直接出策略）。

## 开发注意
- 构建前端前先 `rm -rf public/assets public/index.html`（vite `emptyOutDir:false`，沙箱 safe-delete 会拦截自动清理）。
- 修改后端后需重启 `node server/server.js`；`server.js` 挂载 `v1.js` 时注入 db/legal/docgen/业务构建函数等依赖。
- Pinia store 内新 push 的对象要再用 `this.messages[len-1]` 取代理后再做流式变更，否则不触发响应式。
- 刷新页面需在 `main.js` 里 `user.boot()` 完成后再 `app.mount('#app')`，否则各视图 onMounted 会误判未登录。
- Playwright 验证环境：`/d/Python/python.exe`，`chromium.launch(channel='chrome', headless=True)`。
- 回归脚本：`.workbuddy-ai/test_strict.js`（87 项，接口）、`ui_strict.py`（24 项，UI）、`test_collab.js`（28 项，需 mock_llm.js + 8788 实例带 LLM env）、`ui_collab.py`（16 项，针对 8788）。
