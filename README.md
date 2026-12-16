# 智数 AI 律师（智能法诉系统）

对标「无忧吾律」（wulv.milvzn.com）的 PC Web 法律 AI 工作台：真实任务一站交付。
前后端分离式工程，**技术栈与吾律对齐**：Vue 3 + Vite + Pinia + vue-router + axios + markdown-it / highlight.js，后端为 Node.js（零第三方依赖，内置 `node:sqlite` 持久化与 SSE 流式）。

## 启动

```bash
# 1) 后端（默认 8787）
cd D:/桌面/智能法诉系统
node server/server.js            # 或 npm start

# 2) 前端（已构建到 public/，直接访问后端地址即可）
#    修改前端源码后重新构建：
cd web
npm install --registry=https://registry.npmmirror.com
npm run build                    # 产物输出到 ../public
```

> 若构建时报 `public/assets` 清理失败，先手动删除 `public/assets` 与 `public/index.html` 再执行 `npm run build`（`web/vite.config.js` 中 `emptyOutDir: false`）。

- 访问地址：http://localhost:8787 （自动跳转 `/chat`）
- 演示验证码：`123456`（任意 11 位手机号即可登录/注册，验证码自动回填）
- 端口可通过环境变量 `PORT` 修改
- 数据目录：`data/app.db`、`data/uploads/`（首次启动自动创建并写入套餐、律师、成长等级、兑换码种子数据）
- 开发模式：`cd web && npm run dev`（5173 端口，`/api`、`/s` 代理到 8787）

## 可选：接入大模型（配置后自动启用多 Agent 协作与深度思考）

不配置时，所有能力均由内置规则/模板引擎离线完成，可直接演示。
配置后，单条消息会真正跑「路由 → 规划 → 专家生成 → 辩论校验 → 修订定稿」多 Agent 协作（任一调用失败自动回退规则引擎）：

```bash
# Windows PowerShell（DeepSeek 官方，默认推荐）
$env:LLM_API_KEY="sk-xxxx"
$env:LLM_API_BASE="https://api.deepseek.com/v1"
$env:LLM_MODEL_SMALL="deepseek-v4-flash"       # 路由分类 / 信息收集 / 合规校验（最快档，非思考 JSON）
$env:LLM_MODEL_MAIN="deepseek-v4-pro"          # 专家 Agent 生成回答
$env:LLM_MODEL_REASONING="deepseek-v4-pro"     # 开启「深度思考」时使用
$env:LLM_THINKING_PARAM='{"thinking":{"type":"enabled"}}'   # 可选；通义千问改为 {"enable_thinking":true}
node server/server.js
```

> 旧模型名 `deepseek-chat` / `deepseek-reasoner` 已于 2026-07-24 弃用，请使用 `deepseek-v4-flash` / `deepseek-v4-pro`。
> 换智谱 BigModel：`LLM_API_BASE="https://open.bigmodel.cn/api/paas/v4"`，小模型 `glm-5.3-flashx`，主模型 `glm-5.4` 或法律垂类 `GLM-Legal`（模型编码以控制台为准），推理模型 `glm-5.4`。
> 换通义千问（阿里云百炼）：`LLM_API_BASE="https://dashscope.aliyuncs.com/compatible-mode/v1"`，小模型 `qwen-turbo`，主模型 `qwen3-max`，并设 `LLM_THINKING_PARAM={"enable_thinking":true}`。

### 每个 Agent 的模型推荐与依据

吾律未公开每个 Agent 的具体模型清单；公开信息为自研 PowerLawGLM（基于 ChatGLM-130B 增量训练）与“80% 来自 Agentic workflow、20% 来自模型”的路线。因此本平台按「规则/流程优先、只在关键节点调模型、小模型选最快档、主模型选法律能力强的档、深度思考按需开启」推荐：

| Agent | 档位 | 推荐模型（官方在售） | 官方依据 / 理由 |
| --- | --- | --- | --- |
| `RouterAgent` 路由 | small | `deepseek-v4-flash`（备选 `glm-5.3-flashx` / `qwen-turbo`） | DeepSeek 官方默认非思考模型，低延迟低成本，只输出 JSON 意图 |
| `ReviewAgent` 合规校验 | small | `deepseek-v4-flash`（非思考，JSON） | 只做挑错与免责声明检查，`temperature=0`、`max_tokens=180`、超时 10s，不拖慢主流程 |
| `ConsultAgent` 法律咨询 | main / reasoning | `deepseek-v4-pro`；法律垂类优先智谱 `glm-5.4` / `GLM-Legal` | DeepSeek 官方旗舰；智谱 GLM-5.4 为旗舰、GLM-Legal 为 2026-10-12 发布的法律垂类模型 |
| `CollectionAgent` 催款 | main / reasoning | `deepseek-v4-pro` | 核算/状态机走规则不出模型，仅文案生成用主模型，数字不得改动 |
| `NegotiationInfoCollectAgent` 信息收集 | small | `deepseek-v4-flash` | 槽位抽取/追问，短 JSON、低延迟 |
| `NegotiationAgent` 谈判 | main / reasoning | `deepseek-v4-pro` | 谈判大纲需要推理，可开深度思考；事实/底线由规则校验 |
| `LawyerLetterAgent` 律师函 | main | `deepseek-v4-pro`（低温 0.2） | 文书起草，律所审核前仅作草稿 |
| `ContractReviewAgent` 合同审查 | main / reasoning | `deepseek-v4-pro` | 规则先审 10 类风险，模型补分析；复杂条款可深度思考 |
| `FilingAgent` 立案 | main | `deepseek-v4-pro` | 起诉状/证据目录文案，预审走规则 |
| `LaborAgent` 劳动用工 | main | `deepseek-v4-pro` | 补偿测算走规则，模型仅写说明与仲裁申请书 |

- **深度思考**：输入框「深度思考」开关（默认关闭）→ 请求 `options.deepThink=true` → 咨询/催款/合同/谈判切换 `LLM_MODEL_REASONING` 并附加 `LLM_THINKING_PARAM`（默认 `thinking:{type:"enabled"}`）→ 模型返回的 `reasoning_content` 写入 `meta.thinking`，SSE 新增 `thinking` 事件，界面显示可展开的「深度思考过程」面板。
- **响应速度**：参考吾律“规则承担大部分”，核算、状态机、文书模板、外呼模拟、证据链、风险规则全部确定性执行；模型只用于意图/槽位/质检（小模型，短超时）与面向用户的文案生成（主模型）；深度思考默认关闭，仅用户显式开启时启用推理模型；任何一步失败自动回退规则，不阻塞主流程。

## 多 Agent 协作（Supervisor 模式，对标吾律「层叠式混合专家智能体协作架构」）

吾律（幂律智能）备案/公开资料中的 Agent 架构为：**Supervisor 调度 + 专家子智能体 + 工具层（证据处理 / 文书起草 / 外联）+ 多轮任务自动规划分工 + 辩论—校验 + 人机分层兜底**。本平台按同一结构实现，Agent 注册表（`GET /api/v1/agents`，技能包页面同步展示）如下：

| Agent code（对齐吾律备案命名） | 中文 | 职责 | 模型档 |
| --- | --- | --- | --- |
| `RouterAgent` | 路由 Agent | 意图识别（规则 + 小模型 JSON 分类）、槽位抽取、动作分发、记录协作链路 | small |
| `ReviewAgent` | 合规校验 Agent | 辩论—校验中的校验环节：法条引用检查、免责声明补全；标的额 ≥ 50 万元触发人工复核标记 | small |
| `ConsultAgent` | 法律咨询 Agent | 7 大法律主题 + 知识库检索（BM25 式二元组打分），主模型生成结构化回答，失败回退规则引擎 | main |
| `CollectionAgent` | 催款 Agent | 事实抽取、逾期利息（LPR）+ 违约金（日万分之五）核算、阶梯式催款状态机、邮件 + AI 外呼双轨、录音入证据链 | main |
| `NegotiationInfoCollectAgent` | 谈判信息收集 Agent | 沟通前多轮信息收集：自动排除材料中已明确的字段，只追问缺失项（姓名/职务/电话/态度/诉求/底线） | small |
| `NegotiationAgent` | 谈判 Agent | 《谈判大纲》生成 → “内容 + 联系方式”双重校验 → 按结构化参数 AI 外呼 → 转写纪要 → 还款协议 | main |
| `LawyerLetterAgent` | 律师函 Agent | 律师函起草、合作律所电子签章（模拟，扣减套餐额度）、送达存证 | main |
| `ContractReviewAgent` | 合同审查 Agent | 10 类风险规则、立场/关注点、审查报告 + 修订版、圈选条款问答 | main |
| `FilingAgent` | 立案 Agent | 起诉状、证据目录（证明目的 / 关联性 / 页码）、预审校验、模拟在线提交与回执 | main |
| `LaborAgent` | 劳动用工 Agent | N / N+1 / 2N 补偿测算、劳动仲裁申请书 | main |

- **模型分档与调用矩阵**（对齐吾律「80% 来自 Agentic workflow，20% 来自模型」）：路由分类 / 信息收集 / 合规校验走 `LLM_MODEL_SMALL`（低温 JSON 输出）；法律咨询、专家文案生成、合同条款问答、谈判大纲润色走 `LLM_MODEL_MAIN`；深度思考走 `LLM_MODEL_REASONING`；催款核算、文书模板、状态机、外呼模拟、证据链全部为确定性 workflow，不依赖模型即可运行。吾律自研垂类模型为 PowerLawGLM（基于 ChatGLM-130B 增量训练），本平台通过 OpenAI 兼容网关可接 DeepSeek / 通义千问 / 智谱 GLM 等任一模型，未配置 `LLM_API_KEY` 时全部自动回退规则引擎。
- **协作引擎（接入模型后自动生效）**：`RouterAgent` 意图识别（规则优先，小模型可选纠偏）→ Supervisor 任务规划（`PLANS` 多专家分工链写入 trace）→ 专家 Agent 生成（规则结构化结果作为 ground truth，数字/日期/法条不得改动）→ `ReviewAgent` 复核（规则检查免责声明与核算金额 + 小模型 JSON 质检）→ 有问题则 trace「提出异议（辩论—校验）」→ 专家按复核意见修订（问题数减少才采纳，否则规则补全免责声明）→「复核通过」定稿；标的额 ≥ 50 万元追加「人工复核触发」。
- **协作链路（trace）**：每条助手消息在界面显示「协作链路：路由 Agent → 专家 Agent → 合规校验 Agent」，点「详情」可看每步动作、Agent code、模型档位（规则/主模型/推理模型（深度思考）/小模型质检）与耗时；trace 随 `meta.trace` 持久化，刷新仍可见，并写入 `agent_runs` 表；`llm_logs` 记录场景/档位/模型/耗时/是否回退（运营后台可见）。
- **SSE 事件**：`trace`（协作链路）→ `thinking`（深度思考过程，可选）→ `delta`（正文）→ `card`（卡片）→ `done`，可重放。
- **降级**：未配置模型或调用失败时全部回退规则/模板引擎，协作链路结构不变。

## 严格复刻：智能催款与电话谈判闭环

**阶梯式催款状态机**（`tasks.data.flow`，界面以步骤卡展示 done / active / pending）：

1. **事实抽取与核算**：上传/粘贴合同、发票、转账记录、聊天记录 → 抽取债权人、债务人、总额、已付、约定付款日 → 核算逾期天数、LPR 逾期利息、违约金（日万分之五示例，合同约定优先）与合计应付款项；
2. **首轮友好提醒**（`collection_remind`）：生成邮件正文 + 电话话术，**本周内一次性结清可减免违约金 5%**（给出减免额与实际应付额），并附 D+3 / D+7 跟进节奏表；
3. **邮件 + AI 外呼双轨**（`collection_dispatch` / `collection_call`）：模拟发送提醒邮件（入证据链）+ AI 外呼模拟法务语气致电经办人（生成录音编号、录音文件、时长、通话转写、结果标签），录音与转写自动归档证据链（SHA-256），并写入 D+7 下次跟进日期；
4. **正式催款函**（`collection_confirm` → `collection_send`）：确认信息后生成催款函，支持邮件发送与送达存证；
5. **升级盖章版律师函**（`collection_escalate` → `doc_seal`）：7 天无回应/明确拒绝时一键升级，合作律所审核后模拟电子签章（扣减套餐盖章额度），可邮件 / 外呼告知送达；
6. **AI 线上立案**（`filing_from_task` → `filing_create` → `filing_submit`）：生成起诉状 + 证据目录（含通话录音证据、证明目的、关联性、页码），预审校验并模拟提交返回回执。

**电话谈判闭环**（`NegotiationInfoCollectAgent` + `NegotiationAgent`）：

1. **沟通前信息收集**（`negotiation_from_task`）：自动带出材料中已识别的债务人、欠款金额、付款日，仅需补充对方联系人姓名、职务、电话、态度、诉求、底线、让步空间；
2. **双重校验 + 谈判大纲**（`negotiation_strategy`）：校验联系人真实姓名（禁止占位称呼）与有效电话（手机号/带区号座机），通过后生成《谈判大纲》——身份信息 / 事实陈述 / 法律依据 / 沟通诉求 / 协商底线 + 话术与异议应对 + 结构化外呼参数 JSON；
3. **AI 外呼**（`negotiation_call`）：读取大纲参数拨打（支持 1~3 次重复拨打策略），全程录音、生成转写，通话结果按对方态度分为愿意协商 / 推诿拖延 / 明确拒绝；
4. **沟通纪要**（`negotiation_analyze`）：复用外呼转写（或用户粘贴转写）生成纪要，输出后续行动建议——拒绝沟通 → 律师函；达成共识 → 书面协议；并归档证据链；
5. **书面还款协议**（`negotiation_agreement`）：生成含欠款确认、首期/余款安排、减免条件、加速到期违约条款的《还款协议》，可发送对方确认或转立案。

**套餐权益次数**（`usage_quota` 表，`GET /api/v1/quota`，会员页展示使用进度）：免费版按月限额（盖章律师函 2 / 合同审查 5 / 电话谈判 5 / 起诉状 2）；个人专业版按年对齐吾律 VIP 套餐（**盖章律师函 10 份/年、合同审查 100 次/年、电话谈判 50 通/年、起诉状 100 份/年**）；企业版更高。次数用尽时动作返回 400 并提示升级套餐；同一文书重复盖章不重复扣减。

## 技术栈对照（对齐吾律）

| 层 | 吾律线上 | 本平台 |
| --- | --- | --- |
| 前端框架 | Vue 3.5 + Vite | Vue 3.5 + Vite 6 |
| 状态管理 | Pinia | Pinia（`user` / `chat` / `ui` 三个 store） |
| 路由 | vue-router history 模式 | vue-router 4 `createWebHistory` |
| UI | Ant Design Vue 风格 | 自绘同风格组件（青绿 `#00d6cb` 主色，桌面 1200px 起） |
| 请求 | axios `baseURL:'/api/v1'` | axios `baseURL:'/api/v1'`，统一解包 `{code,message,data}` |
| 渲染 | markdown-it + highlight.js + katex + mermaid | markdown-it + highlight.js |
| 对话流 | `POST .../messages` → `GET .../:mid/stream`（SSE，可重放） | 同左，事件 `trace / thinking / delta / card / done` |
| 鉴权 | Cookie `sessionID` | Cookie `sessionID` + `Authorization: Bearer` 双支持 |
| 错误码 | `2002 未登陆用户无权限进行此操作`、`400 参数不合法`、`404 资源未找到` | 同左（HTTP 状态 401/400/404） |
| 后端 | 未公开 | Node.js 原生 http + `node:sqlite`（WAL）+ 文件存储 |

## 功能清单

| 模块 | 说明 |
| --- | --- |
| 多 Agent 协作 | 10 个 Agent（Router / Review / Consult / Collection / NegotiationInfoCollect / Negotiation / LawyerLetter / ContractReview / Filing / Labor），Supervisor 任务规划 + 专家生成 + ReviewAgent 辩论校验 + 按意见修订定稿 + 高风险人工复核；消息带协作链路 trace，可展开查看每一步与 Agent code；技能包页展示每个 Agent 的推荐模型与系统提示 |
| 深度思考 | 输入框「深度思考」开关（默认关闭）；开启后咨询/催款/合同/谈判切换 `LLM_MODEL_REASONING` 并附加 `thinking` 参数；返回的思考过程以折叠面板「深度思考过程」展示，SSE 新增 `thinking` 事件并支持重放 |
| 首页 `/chat` | 吾律同款：胶囊双切换（智数AI律师 / 咨询真人律师）、Hero、Banner 轮播、2×2 能力卡片（推荐/欠款追缴/劳动用工/合同文书/法律咨询/婚姻家事切换）、3D 吉祥物、大圆角输入框 |
| AI 对话 `/chat/:id?` | 左侧历史会话（搜索/新建/重命名/删除），SSE 流式输出，表单卡片、交付物卡片（预览/下载 Word）、动作卡片、步骤卡片（done/active/pending）、上传附件与知识库引用 |
| 智能催款 | 提取债权/债务人/金额/到期日，核算逾期天数、LPR 利息、违约金与合计；阶梯式催款状态机：首轮提醒（5% 滞纳金减免，邮件+AI 外呼双轨）→ 催款函 → 盖章律师函 → 线上立案；外呼录音/转写/送达记录全部入证据链 |
| 律师函 | 合作律所署名、电子签章（模拟，扣减套餐额度）、发送记录与哈希存证、外呼告知送达 |
| 合同审查 | 10 类风险规则 + 立场/关注点，输出审查报告与修订版合同；支持圈选条款问答（条款解读 / 风险识别 / 针对提问的回答） |
| AI 线上立案 | 生成起诉状、证据目录（证明目的 / 关联性 / 页码，含通话录音证据）、预审校验、模拟提交并返回立案回执 |
| 电话谈判 | 沟通前信息收集（已识别字段自动预填）→ “内容 + 联系方式”双重校验 → 《谈判大纲》（身份信息/事实陈述/法律依据/沟通诉求/协商底线 + 结构化外呼参数）→ AI 外呼（支持重复拨打策略）→ 沟通纪要 → 书面还款协议 |
| 劳动用工 | N / N+1 / 2N 补偿测算与劳动仲裁申请书 |
| 法律咨询 | 内置 7 大法律主题知识库兜底；可接 LLM；合规校验 Agent 自动补全免责声明；人工专家审核（模拟） |
| 咨询真人律师 `/consult-lawyer` | 同款布局：eyebrow、大标题、步骤条、右侧表单卡（地区/文本域/领域标签/立即预约）、信任条、精选律师（地区/特长/年限筛选）、预约弹窗、收银台、我的咨询 `/consult-lawyer/history` |
| 知识库 `/knowledge` | 目录树、新建文件夹、上传 `.docx/.txt/.md`、文本预览抽屉、重命名、删除、拖拽归类 |
| 案件与文书 `/cases` | 任务 / 文书 / 立案 / 证据链（SHA-256）统一管理 |
| 成长中心 `/growth` | 律豆、等级与进度、每日签到、成长任务、邀请码、等级权益 |
| 会员与套餐 `/member` | 个人（免费/专业）/ 企业（基础/专业/旗舰）套餐，模拟收银台，订单与权益生效；展示套餐权益额度使用进度（盖章律师函/合同审查/电话谈判/起诉状） |
| 设置 `/settings` | 回复偏好 5 项（风格/详细度/法条/案例/先追问）、兑换码、账号卡与快捷入口 |
| 个人中心 `/profile`、兑换码 `/redeem`、技能包 `/skill` | 资料维护、兑换码兑换、开放能力与 API Key |
| 律师端 `/lawyer` | 线索中心（统计 + 线索表）、我的资料（执业信息维护） |
| 运营后台 `/admin` | 用户/会话/文书/立案/订单核心指标 |
| 分享页 `/share/:id` | 对话只读快照 |

演示兑换码（每个账号限用一次）：`ZHISHU-PRO-2026`（个人专业版）、`ZHISHU-TEAM-2026`（企业基础版）、`ZHISHU-BEANS-500`（500 律豆）。

## 目录结构

```
server/
  server.js    HTTP 服务、旧版 /api/*、静态托管与 SPA 回退、意图编排、LLM 网关
  v1.js        吾律式 /api/v1/* 接口层（信封、鉴权、SSE 流、成长/兑换/知识库/订单/咨询等）
  agents.js    多 Agent 协作运行时（10 个 Agent 注册表、trace、知识库工具、模型调用日志、动作分发）
  playbook.js  催款/谈判业务剧本（利息与违约金明细、5% 减免提醒方案、AI 外呼模拟、谈判校验与大纲、还款协议）
  quota.js     套餐权益次数（usage_quota，免费按月 / 付费按年，盖章律师函/合同审查/电话谈判/起诉状）
  legal.js     意图识别、法律文书生成、合同审查与条款问答、谈判分析、劳动测算
  docgen.js    最小 DOCX 生成器与 DOCX 文本提取
  db.js        SQLite 表结构、种子数据
web/           前端工程（Vue 3 + Vite）
  src/
    api/http.js        axios 实例与统一信封拦截
    stores/            user / chat / ui（Pinia）
    router/index.js    与吾律对齐的路由表（history 模式）
    components/        TopNav / SideBar / Composer / MessageItem / DocDrawer / PayModal / LoginModal / Icon / PageLayout
    views/             ChatView / ConsultView / ConsultHistory / KnowledgeView / CasesView / GrowthView /
                       SettingsView / ProfileView / MemberView / RedeemView / SkillView / LawyerLayout / AdminView / ShareView
    styles/main.css    设计系统（仅桌面布局，body 最小宽度 1200px）
  public/brand/         favicon.svg、mascot.png（原创 3D 吉祥物）、qr.svg（模拟支付码）
  design/               吉祥物原图备份
public/        前端构建产物（index.html + assets/ + brand/），由 `npm run build` 生成
data/          SQLite 数据库与上传文件（运行时生成）
```

## 说明

- 发送催款函、电子签章、AI 外呼（含录音/转写）、线上立案、支付均为**演示环境模拟**，不产生真实扣款、真实外呼或法院提交。
- 生产环境接入外呼/ASR 时，可将 `playbook.simulateCall` 替换为真实外呼接口（入参即大纲中的结构化 JSON），录音文件地址回写 `evidence` 即可。
- 线上立案真实对接需由用户本人完成法院账号实名授权；生产部署请接入邮件/短信/支付/OCR 等外部服务。
- 吉祥物为 AI 原创生成（非吾律素材），仅用于演示。
- 文书内容由 AI/模板生成，仅供参考，不构成正式法律意见。
