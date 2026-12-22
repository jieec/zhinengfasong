'use strict';
const dialog = require('./dialog');
const rules = require('./rules');
/**
 * 多 Agent 协作运行时（Supervisor 模式，对齐吾律「层叠式混合专家智能体协作」）
 *
 * 单条消息的协作流程：
 *   RouterAgent 意图识别 → Supervisor 任务规划（多专家分工）→ 专家 Agent 执行（接入模型时由模型生成专业回复）
 *   → ReviewAgent 复核（规则检查 + 小模型质检，即“辩论—校验”）→ 有异议则退回专家修订 → 复核通过定稿
 * 未配置模型 Key 时：每个环节自动回退规则/模板引擎，协作链路（trace）结构不变。
 *
 * 模型分档：LLM_MODEL_SMALL（路由/信息收集/校验）、LLM_MODEL_MAIN（专家生成）、LLM_MODEL_REASONING（深度思考）
 */
module.exports = function createAgents(deps) {
  const {
    db, legal, now, uid, parseJson, LLM,
    buildCollectionResponse, buildContractResponse, buildLawyerLetterForm, buildFilingForm,
    buildNegotiationForm, buildLaborForm, buildConsultResponse, handleAction, actionContext, actionMessage,
  } = deps;

  db.exec(`
  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    conv_id TEXT,
    msg_id TEXT,
    intent TEXT,
    via TEXT,
    trace TEXT,
    created_at TEXT
  );
  CREATE TABLE IF NOT EXISTS review_drafts (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, conv_id TEXT NOT NULL,
    task_id TEXT, drafts TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS llm_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    scene TEXT,
    tier TEXT,
    model TEXT,
    latency_ms INTEGER,
    ok INTEGER,
    fallback INTEGER,
    created_at TEXT
  );
  `);

  const INTENTS = ['collection', 'contract', 'lawyer_letter', 'filing', 'negotiation', 'labor', 'consult', 'family'];
  const INTENT_LABEL = {
    collection: '智能催款', contract: '合同审查', lawyer_letter: '律师函', filing: 'AI 线上立案',
    negotiation: '电话谈判', labor: '劳动用工', consult: '法律咨询', family: '婚姻家事',
  };

  const AGENTS = [
    {
      id: 'router', code: 'RouterAgent', name: '路由 Agent', role: 'supervisor', modelTier: 'small',
      modelEnv: 'DOUBAO_MODEL_PRO', modelHint: 'doubao-seed-2-1-pro-260915（复杂意图；未配置豆包时回退 deepseek-flash）',
      desc: '识别用户意图与关键槽位，由 Supervisor 生成多专家任务计划并分发，记录整条协作链路。',
      tools: ['规则意图识别', '小模型意图分类（可选）', '任务规划（Supervisor）'],
      system: '你是法律任务路由器与调度 Supervisor，负责识别意图并把任务拆解给最合适的专家 Agent。',
    },
    {
      id: 'review', code: 'ReviewAgent', name: '合规校验 Agent', role: 'supervisor', modelTier: 'small',
      modelEnv: 'DOUBAO_MODEL_LITE', modelHint: 'doubao-seed-2-1-lite-260915（字段校验 JSON）',
      desc: '“辩论—校验”机制中的校验方：核对核算金额是否保留、法条引用与免责声明；发现问题向专家提出异议并要求修订；标的额 ≥ 50 万元触发人工复核标记。',
      tools: ['金额一致性检查', '法条引用检查', '免责声明补全', '小模型质检（可选）', '高风险人工复核触发'],
      system: '你是法律内容质检专家，只负责挑错：核对金额、日期、法条引用与免责声明，输出 JSON：{"pass":true/false,"issues":["..."]}，不要改写正文。',
    },
    {
      id: 'consult', code: 'ConsultAgent', name: '法律咨询 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL', modelHint: 'kimi-k3.1-pro（法律咨询与研究；公示 K2 系列已下线）',
      desc: '覆盖 7 大法律主题，检索知识库与内置法条要点，由主模型生成结构化回答（支持深度思考），失败回退规则引擎。',
      tools: ['知识库检索', 'llm.main', 'llm.reasoning（深度思考）', '规则兜底'],
      system: '按 **结论**、**依据**、**适用提示**、**下一步建议** 依次直答，不追问。不得编造类案、法条或数字。保留规则结果中的金额、日期原文和免责声明。',
    },
    {
      id: 'collection', code: 'CollectionAgent', name: '催款 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL', modelHint: 'kimi-k3.1-pro（催收对话与催款文案；金额仍由规则计算）',
      desc: '抽取合同/发票/转账记录关键事实，核算逾期利息与违约金，执行「提醒 → 催款函 → 律师函 → 立案」阶梯式催款，支持邮件 + AI 外呼双轨跟进与录音入证据链。',
      tools: ['金额/日期抽取', '逾期利息与违约金计算（规则）', '阶梯式催款状态机', '文书生成', '邮件送达（模拟）', 'AI 外呼（模拟）', '证据链'],
      system: '你是债权催收专家，擅长把核算结果转化为合规、可执行的催收方案（提醒—催款函—律师函—立案），措辞专业克制，不威胁、不骚扰。',
    },
    {
      id: 'negocollect', code: 'NegotiationInfoCollectAgent', name: '谈判信息收集 Agent', role: 'expert', modelTier: 'small',
      modelEnv: 'KIMI_MODEL', modelHint: 'kimi-k3.1-pro（谈判信息收集；缺项仍由规则追问）',
      desc: '沟通前多轮信息收集：自动排除材料中已明确的字段，仅追问缺失项（对方姓名、职务、电话、态度、诉求、底线），为谈判大纲准备结构化参数。',
      tools: ['已填字段识别', '缺失项追问', '结构化槽位抽取'],
      system: '你是电话谈判前的信息收集助手，只做槽位补全与追问，不生成谈判策略，不编造对方姓名或电话。',
    },
    {
      id: 'negotiation', code: 'NegotiationAgent', name: '谈判 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL', modelHint: 'kimi-k3.1-pro（谈判大纲与纪要；事实和底线走规则校验）',
      desc: '生成《谈判大纲》（身份信息/事实陈述/法律依据/沟通诉求/协商底线），“内容 + 联系方式”双重校验后按结构化参数发起 AI 外呼，分析录音转写生成纪要，并输出后续建议（律师函或书面协议）。',
      tools: ['大纲生成', '双重校验', 'AI 外呼（模拟）', '通话转写分析', '纪要入证据链', '还款协议生成'],
      system: '你是电话谈判专家，负责制定谈判目标、底线、让步阶梯与应对话术，所有金额与期限必须与案件事实一致。',
    },
    {
      id: 'letter', code: 'LawyerLetterAgent', name: '律师函 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL', modelHint: 'kimi-k3.1-pro（律师函草稿；盖章前须律师审核）',
      desc: '起草律师函，模拟合作律所电子签章（扣减套餐盖章额度）、发送记录与哈希存证。',
      tools: ['律师函起草', '电子签章（模拟）', '送达存证'],
      system: '你是律师函起草专家，行文须符合中国律师函惯例：事实清楚、法条准确、诉求明确、期限确定，不得夸大或虚构。',
    },
    {
      id: 'contract', code: 'ContractReviewAgent', name: '合同审查 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'DOUBAO_MODEL_PRO', modelHint: 'doubao-seed-2-1-pro-260915（合同审查与条款问答；图片先走 qwen3.5-ocr）',
      desc: '按甲方/乙方立场识别 10 类风险条款，输出风险评分、审查报告与修订版合同，并支持圈选条款问答。',
      tools: ['条款切分', '风险规则库（规则）', '修订版生成', '条款问答（主模型）'],
      system: '你是合同审查专家，站在指定立场识别风险条款，给出可落地的修改建议与法律依据。',
    },
    {
      id: 'filing', code: 'FilingAgent', name: '立案 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL / QWEN_MODEL_PLUS', modelHint: '起诉状 kimi-k3.1-pro；立案信息收集 qwen3.7-plus；预审走规则',
      desc: '生成民事起诉状、证据目录（含证明目的与关联性），完成立案材料预审校验并模拟在线提交、返回回执。',
      tools: ['起诉状生成', '证据目录', '立案预审（规则）', '模拟提交'],
      system: '你是诉讼立案专家，熟悉民事起诉状格式与管辖规则，输出须符合法院立案材料要求。',
    },
    {
      id: 'labor', code: 'LaborAgent', name: '劳动用工 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'QWEN_MODEL_PLUS', modelHint: 'qwen3.7-plus（劳动说明；补偿金额走规则）',
      desc: '按 N / N+1 / 2N 规则测算经济补偿，并可生成劳动仲裁申请书。',
      tools: ['补偿金测算（规则）', '仲裁申请书'],
      system: '你是劳动用工专家，熟悉劳动合同法与经济补偿计算规则，测算结果必须与规则引擎一致。',
    },
    {
      id: 'document', code: 'LegalDocumentAgent', name: '法律文书 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL', modelHint: '文书模板由规则生成；模型只可改写说明，不得改动已确认事实',
      desc: '生成起诉状、证据目录、保全/执行申请、授权委托、送达地址确认书、协议等文书草稿。',
      tools: ['文书模板', '事实回填', 'Word 导出'],
      system: '你是法律文书起草助手，只能使用已确认事实，不得编造案号、金额或主体。',
    },
    {
      id: 'evidence', code: 'EvidenceAgent', name: '证据链 Agent', role: 'expert', modelTier: 'small',
      modelEnv: 'QWEN_MODEL_PLUS', modelHint: '分类、目录、缺失提示走规则；图片识别走已接通 OCR',
      desc: '对已上传材料分类编号、生成证据目录、提示缺失证据并导出证据包。',
      tools: ['证据分类', '证据目录', '缺失提示', '哈希存证'],
      system: '你是证据整理助手，只根据已提交材料分类和列目录，不评价未提供的证据。',
    },
    {
      id: 'research', code: 'ResearchAgent', name: '检索研究 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'KIMI_MODEL', modelHint: '先检索内置法规要点与用户知识库，再组织回答',
      desc: '检索内置法规要点和用户知识库，标注来源；授权案例库未接入时明确提示无法核验。',
      tools: ['内置法规要点', '知识库检索', '引用标注'],
      system: '你是法律检索助手，只能引用已检索到的条文或文件，无法核验时必须明确说明。',
    },
    {
      id: 'compliance', code: 'ComplianceAgent', name: '内容合规 Agent', role: 'supervisor', modelTier: 'small',
      modelEnv: 'DOUBAO_MODEL_LITE', modelHint: '本地敏感词拦截 + ReviewAgent 复核',
      desc: '对输入输出做本地合规检查，拦截违法违规请求，并保证 AI 标识与免责声明。',
      tools: ['敏感词拦截', 'AI 标识', '免责声明'],
      system: '你是内容合规检查助手，只判断是否需要拦截或补全标识。',
    },
    {
      id: 'handoff', code: 'HumanHandoffAgent', name: '人工协同 Agent', role: 'supervisor', modelTier: 'small',
      modelEnv: 'DOUBAO_MODEL_LITE', modelHint: '专家审核、律师预约、人工接管走本地工单',
      desc: '创建专家审核工单、引导律师预约，并在高风险或低置信时转人工。',
      tools: ['专家审核工单', '律师预约引导', '人工接管提示'],
      system: '你是人工协同助手，负责把需要人工处理的事项转成工单或预约，不代替律师执业。',
    },
  ];
  const AGENT_MAP = {};
  AGENTS.forEach((a) => {
    if (a.role === 'expert') a.system += '\n' + rules.promptFor(a.id);
    AGENT_MAP[a.id] = a;
  });

  const INTENT_AGENT = {
    consult: 'consult', family: 'consult', collection: 'collection', contract: 'contract',
    document: 'document', evidence: 'evidence', research: 'research',
    lawyer_letter: 'letter', filing: 'filing', negotiation: 'negocollect', labor: 'labor',
  };
  const ACTION_AGENT = {
    collection_document_confirm: 'letter', collection_letter: 'collection', workflow_review: 'review', negotiation_terms: 'negotiation',
    collection_confirm: 'collection', collection_remind: 'collection', collection_dispatch: 'collection',
    collection_send: 'collection', collection_call: 'collection', collection_escalate: 'collection',
    lawyer_letter: 'letter', lawyer_letter_create: 'letter', doc_seal: 'letter',
    filing_create: 'filing', filing_submit: 'filing', filing_from_task: 'filing',
    negotiation_from_task: 'negocollect',
    negotiation_strategy: 'negotiation', negotiation_call: 'negotiation', negotiation_analyze: 'negotiation',
    negotiation_agreement: 'negotiation',
    labor_calc: 'labor', labor_create: 'labor',
    contract_review: 'contract', contract_qa: 'contract',
    expert_review: 'handoff',
    collection_plan: 'collection', risk_assess: 'collection', preservation_docs: 'document',
    filing_checklist: 'filing', court_fee: 'filing', evidence_catalog: 'evidence',
    contract_extract: 'contract', contract_draft: 'contract', contract_diff: 'contract',
    labor_tools: 'labor', family_docs: 'document', research_query: 'research',
    legal_calc: 'consult', extra_doc: 'document',
  };

  /* Supervisor 任务规划：每种意图对应一条多专家分工链（按“专家 → 校验 → 定稿”组织） */
  const PLANS = {
    collection: [
      { agent: 'collection', action: '事实抽取与核算' },
      { agent: 'review', action: '金额与风险复核' },
    ],
    contract: [
      { agent: 'contract', action: '条款审查与修订' },
      { agent: 'review', action: '复核风险与免责' },
    ],
    negotiation: [
      { agent: 'negocollect', action: '信息收集与槽位识别' },
      { agent: 'review', action: '合规校验' },
    ],
    consult: [
      { agent: 'consult', action: '检索与法律分析' },
      { agent: 'review', action: '合规校验（辩论—校验）' },
    ],
    family: [
      { agent: 'consult', action: '检索与法律分析' },
      { agent: 'review', action: '合规校验（辩论—校验）' },
    ],
    lawyer_letter: [
      { agent: 'letter', action: '律师函要素起草' },
      { agent: 'review', action: '事实与法条复核' },
    ],
    filing: [
      { agent: 'filing', action: '起诉材料预审' },
      { agent: 'review', action: '材料完整性复核' },
    ],
    labor: [
      { agent: 'labor', action: '补偿测算' },
      { agent: 'review', action: '计算口径复核' },
    ],
  };

  for (const [intent, steps] of Object.entries(PLANS)) {
    steps.push({ agent: INTENT_AGENT[intent], action: '定稿' });
  }

  function logLlm(userId, scene, tier, latencyMs, ok, fallback) {
    try {
      const role = scene === 'route' ? 'intent' : scene === 'review' ? 'review' : scene;
      const model = LLM.modelFor ? LLM.modelFor({ tier, role }) : (tier === 'small' ? LLM.smallModel : tier === 'reasoning' ? LLM.reasoningModel : LLM.mainModel);
      db.prepare('INSERT INTO llm_logs (id, user_id, scene, tier, model, latency_ms, ok, fallback, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(uid('llm_'), userId || '', scene, tier || 'main', model || '', latencyMs || 0, ok ? 1 : 0, fallback ? 1 : 0, now());
    } catch (_) { /* 日志失败不影响主流程 */ }
  }

  /* ---------- 工具：知识库关键词检索（BM25 式二元组打分；接入 embedding 后可替换实现） ---------- */
  function kbSearch(userId, query, limit = 3, kbIds = []) {
    const ids = [...new Set(kbIds.filter(id => typeof id === 'string'))].slice(0, 20);
    const q = rules.mask(query).replace(/\s+/g, '').slice(0, 160);
    if (!ids.length && q.length < 2) return [];
    const filter = ids.length ? ' AND k.id IN (' + ids.map(() => '?').join(',') + ')' : '';
    const rows = db.prepare(
      "SELECT k.name, f.text FROM kb_items k JOIN files f ON f.id=k.file_id AND f.user_id=k.user_id WHERE k.user_id=? AND f.text != ''" +
      filter + ' ORDER BY k.created_at DESC LIMIT 80'
    ).all(userId, ...ids);
    const grams = new Set();
    for (let i = 0; i < q.length - 1; i++) grams.add(q.slice(i, i + 2));
    const scored = [];
    for (const r of rows) {
      const text = r.text || '';
      let score = 0, first = -1;
      for (const g of grams) {
        const idx = text.indexOf(g);
        if (idx >= 0) { score++; if (first < 0 || idx < first) first = idx; }
      }
      if (score > 0 || (ids.length && !q)) {
        const start = Math.max(0, first - 80);
        const snippet = rules.mask(text.slice(Math.max(0, start - 32), start + 292)).slice(0, 260).replace(/\s+/g, ' ').trim();
        const norm = score / Math.sqrt(Math.max(1, grams.size)) + (String(r.name || '').includes(q.slice(0, 2)) ? 0.5 : 0);
        scored.push({ name: rules.mask(r.name).slice(0, 64), score: norm, snippet });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  /* ---------- 路由 Agent ---------- */
  async function classifyWithLlm(user, input) {
    if (!LLM || !LLM.enabled()) return null;
    const t0 = Date.now();
    const sys = '你是法律任务路由器。把用户消息分类到以下意图之一：collection(催款/欠款追讨)、contract(合同审查/起草)、lawyer_letter(律师函)、filing(起诉/立案/财产保全)、negotiation(谈判策略/通话分析)、labor(劳动用工/裁员补偿/仲裁)、family(婚姻家事/离婚/抚养/继承)、consult(一般法律咨询)。只输出 JSON：{"intent":"...","confidence":0~1}，不要解释。';
    let out = null;
    try {
      const raw = await LLM.complete(
        [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(input) }],
        { tier: 'small', role: 'intent', maxTokens: 60, timeout: 5000 }
      );
      if (raw) {
        const m = raw.match(/\{[\s\S]*\}/);
        const j = m ? JSON.parse(m[0]) : null;
        if (j && INTENTS.includes(j.intent) && Number.isFinite(j.confidence) && j.confidence >= 0 && j.confidence <= 1) out = j;
      }
    } catch (_) { out = null; }
    logLlm(user && user.id, 'route', 'small', Date.now() - t0, !!out, !rules.acceptsRoute(out?.confidence));
    return out;
  }

  // 动态上下文按 UTF-8 两字节约一 token 估算，不含固定 system。字段来自实参，不记录值。
  function describe(input) {
    return { fields: Object.keys(input), estimatedTokens: Math.ceil(Buffer.byteLength(JSON.stringify(input)) / 2) };
  }

  async function route(user, content, files = []) {
    const input = { message: rules.mask(content).slice(0, 800) };
    if (files.length) input.fileNames = files.slice(0, 5).map(f => rules.mask(f.name).slice(0, 64));
    const detected = legal.detectIntent(input.message, (input.fileNames || []).map(name => ({ name })));
    const ruleIntent = Object.hasOwn(PLANS, detected) ? detected : 'consult';
    const start = Date.now();
    const query = dialog.consultation(content);
    if (query.human || query.direct || query.concrete) {
      return { intent: 'consult', ruleIntent, step: { agent: 'router', code: 'RouterAgent', name: '路由 Agent',
        action: '意图识别', detail: query.human ? '人工请求' : '查询与案情分流', ms: Date.now() - start,
        via: 'rule', context: describe(input) } };
    }
    const prediction = await classifyWithLlm(user, input);
    const accepted = rules.acceptsRoute(prediction?.confidence);
    const intent = accepted ? prediction.intent : ruleIntent;
    const reason = accepted ? '小模型' : prediction ? '低置信，回退规则' :
      LLM?.enabled() ? '模型不可用或意图未知，回退规则' : '规则';
    const step = {
      agent: 'router', code: AGENT_MAP.router.code, name: AGENT_MAP.router.name, action: '意图识别',
      detail: INTENT_LABEL[intent] + ' · ' + reason, ms: Date.now() - start, via: accepted ? 'llm' : 'rule',
      tier: LLM?.enabled() ? 'small' : 'rule', confidence: prediction?.confidence ?? null, context: describe(input),
    };
    return { intent, step, ruleIntent };
  }

  /* ---------- 复核工具（辩论—校验） ---------- */
  function reviewStep(trace, action, detail, via = 'rule', ms = 0) {
    const { id, code, name } = AGENT_MAP.review;
    trace.push({ agent: id, code, name, action, detail: rules.mask(detail), ms, via });
  }

  // 先检查原稿，再对可修复项做确定性处理。事实冲突的文案绝不进入质检模型或最终输出。
  function checkDraft(trace, draft, base, source) {
    const issues = rules.reviewText(draft, base, source);
    if (issues.length) {
      reviewStep(trace, '规则拦截', issues.join('；'));
      trace.at(-1).context = describe({ draft, facts: base });
    }
    if (issues.some(issue => issue.startsWith('R-005'))) return null;
    const clean = rules.safeText(draft);
    return rules.reviewText(clean, base, source).length ? null : clean;
  }

  async function llmReview(user, input, timeout) {
    if (!LLM || !LLM.enabled()) return null;
    const t0 = Date.now();
    const sys = '你是法律内容质检专家。检查草稿是否存在：金额/日期与核算不一致、编造法条或案例、缺少风险提示、缺少免责声明、承诺无法兑现的结果。只输出 JSON：{"pass":true或false,"issues":["问题1"]}，issues 最多 3 条，没有问题输出空数组。';
    let out = null;
    try {
      const raw = await LLM.complete(
        [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(input) }],
        { tier: 'small', role: 'review', maxTokens: 180, timeout }
      );
      if (raw) {
        const m = raw.match(/\{[\s\S]*\}/);
        const j = m ? JSON.parse(m[0]) : null;
        if (typeof j?.pass === 'boolean') out = { pass: j.pass === true, issues: Array.isArray(j.issues) ? j.issues.filter((x) => typeof x === 'string').slice(0, 3) : [] };
      }
    } catch (_) { out = null; }
    logLlm(user && user.id, 'review', 'small', Date.now() - t0, !!out, !out);
    return out;
  }

  /* ---------- 专家模型调用（生成 / 修订） ---------- */
  async function expertGenerate(user, agent, input, deepThink) {
    if (!LLM || !LLM.enabled()) return null;
    const t0 = Date.now();
    const useReason = deepThink === true;
    const tier = useReason ? 'reasoning' : 'main';
    const sys = agent.system + '\n输出中文 Markdown，保留规则结果和操作步骤。有复核意见时逐条修正后返回完整回复。';
    const grounding = agent.id === 'collection' ? [
      'metrics 是唯一允许的金额和日期清单。开头逐行照抄每个字段名和值，格式为“字段名：值”，逐字保留数字、单位和小数位。',
      ...(input.reportOnly ? ['仅输出纯文本核算摘要，勿使用 Markdown，勿重复办理步骤、按钮、追问或文档正文。'] : []),
      '禁止新增金额、日期或自行推算费用。付款日期为待确认时只能写“约定付款日期：待确认”，可另起一行以“建议”开头给一句不含数字的凭证核对提示。不得推断日期或输出利息、违约金、减免金额，连零元也不要写。',
      '规则、阈值和修订意见仅供内部检查，不得复述规则编号、阈值或错误值。不要编造元数据。只输出面向用户的简短方案、待确认项及完整免责声明，限 500 字。',
    ].join('\n') : '';
    const prompt = JSON.stringify(input);
    let out;
    try {
      out = await LLM.completeFull(
        [{ role: 'system', content: sys + '\n' + grounding }, { role: 'user', content: prompt }],
        { tier, role: agent.id, agentId: agent.id, deepThink, timeout: useReason ? 120000 : 45000, maxTokens: useReason ? 6144 : 4096 }
      );
    } catch { out = null; }
    const ok = !!(out && out.content);
    logLlm(user.id, agent.id, tier, Date.now() - t0, ok, !ok);
    if (!ok) return null;
    return { text: out.content, reasoning: out.reasoning || '', model: out.model, deep: useReason };
  }

  /* ---------- 单条消息：路由 → 规划 → 专家执行 → 复核 → 修订/定稿 ---------- */
  async function runMessage({ user, conv, content, files = [], options = {}, kbIds = [] }) {
    const trace = [];
    const safety = require('./toolkit').contentSafety(content);
    if (!safety.pass) {
      return { intent: 'consult', text: rules.safeText(safety.reason), cards: [], trace: [{ agent: 'compliance', code: 'ComplianceAgent', name: '内容合规 Agent', action: '输入拦截', detail: safety.reason, ms: 0, via: 'rule' }] };
    }
    // 先发起路由网络请求，等待期间执行本地 SQLite 检索。
    const routing = route(user, content, files);
    let kbHits = [];
    try { kbHits = kbSearch(user.id, content, 3, kbIds); } catch { /* 检索不可用时继续 */ }
    const routed = await routing;
    const intent = routed.intent;
    trace.push(routed.step);
    const agentId = INTENT_AGENT[intent] || 'consult';
    const tAgent = Date.now();

    // Supervisor 任务规划：多专家分工链
    const plan = PLANS[intent] || PLANS.consult;
    trace.push({
      agent: 'router', code: AGENT_MAP.router.code, name: AGENT_MAP.router.name, action: '任务规划（Supervisor）', context: describe({ intent }),
      detail: plan.map((p) => `${AGENT_MAP[p.agent].name}·${p.action}`).join(' → '), ms: 0, via: 'rule',
    });

    // 本地规则工具需要完整的本次材料，合同正文、账号和对话对象不进入生成提示词。
    const attachments = files.map(({ id, name, text }) => ({ id, name, text }));
    const stance = String(options.stance || '甲方').slice(0, 20);
    const focus = (Array.isArray(options.focus) ? options.focus : ['付款风险', '违约责任', '争议解决'])
      .filter(x => typeof x === 'string').slice(0, 8).map(x => x.slice(0, 32));
    const slots = agentId === 'contract' ? { stance, focus } : {};
    if (agentId === 'consult') {
      slots.question = rules.mask(content).slice(0, 1200);
      if (attachments.length) slots.excerpts = attachments.slice(0, 3).map(f => rules.mask(f.text).slice(0, 600));
    }
    const contextFiles = attachments.slice(0, 3).map(f => ({ name: rules.mask(f.name).slice(0, 64) }));
    if (agentId === 'consult') {
      for (const h of kbHits) contextFiles.push({ name: '知识库 · ' + h.name });
    }
    const identity = { id: user.id };
    if (intent === 'contract') identity.plan_code = user.plan_code;
    const local = intent === 'contract' ? { attachments, ...slots }
      : ['collection', 'negotiation'].includes(intent) ? { message: content, attachments }
      : agentId === 'consult' ? { question: slots.question, fileNames: contextFiles }
      : { message: content };
    const task = { id: conv.id };
    let resp;
    try {
      if (intent === 'collection') {
        resp = buildCollectionResponse(identity, task, local.message, local.attachments, options);
      } else if (intent === 'contract') {
        resp = buildContractResponse(identity, task, '', local.attachments, { stance: local.stance, focus: local.focus });
      } else if (intent === 'lawyer_letter') {
        resp = buildLawyerLetterForm(identity, task, local.message);
      } else if (intent === 'filing') {
        resp = buildFilingForm(identity, task, local.message);
      } else if (intent === 'negotiation') {
        resp = buildNegotiationForm(identity, task, local.message, {}, local.attachments);
      } else if (intent === 'labor') {
        resp = buildLaborForm(identity, task, local.message);
      } else {
        resp = await buildConsultResponse(identity, task, local.question, local.fileNames, {}, intent);
      }
    } catch (err) {
      resp = {
        intent, text: '抱歉，处理过程中出现异常：' + (err && err.message ? err.message : '未知错误') + '。请稍后重试。', cards: [],
      };
    }
    resp.intent = resp.intent || intent;
    if (kbHits.length) {
      resp.text = (resp.text || '') + '\n\n### 知识库引用\n' + kbHits.map((h, i) => `${i + 1}. 《${h.name}》：${h.snippet || '已引用该文件'}`).join('\n');
    }

    return finishResponse({ user, conv, intent, agentId, local, trace, resp, tAgent, slots, content, options, kbHits });
  }

  // 事实确认后的催款报告沿用同一套生成、复核、修订与降级逻辑。
  async function finishResponse({ user, conv, intent, agentId, local, trace, resp, tAgent,
    slots = {}, content = '', options = {}, kbHits = [] }) {
    const agent = AGENT_MAP[agentId];
    const ruleText = rules.mask(resp.baseText ?? resp.text);
    delete resp.baseText;
    let usedLlm = !!resp.usedLlm;
    delete resp.thinking;
    let deepUsed = !!resp.deepUsed;

    const isConsult = agentId === 'consult';
    const deepThink = resp.manualReview ? true : options.deepThink;
    const substantive = (isConsult && !resp.intakeOnly) || (intent === 'collection' && !resp.intakeOnly) || (intent === 'contract' && resp.taskId);
    delete resp.intakeOnly;
    const input = { ...rules.maskPayload(slots), ruleResult: ruleText.slice(0, 4000) };
    if (resp.metrics) input.metrics = resp.metrics;
    if (resp.reportOnly) input.reportOnly = true;
    delete resp.metrics;
    if (substantive && kbHits.length) input.knowledge = kbHits.map(h => h.snippet);
    const expert = { agent: agentId, code: agent.code, name: agent.name };
    const generate = substantive && !usedLlm && LLM?.enabled();
    const modelStart = Date.now();
    if (generate) {
      const g = await expertGenerate(user, agent, input, deepThink);
      if (g && g.text) {
        resp.text = g.text;
        usedLlm = true;
        deepUsed = !!g.deep;
      }
    }

    trace.push({
      ...expert, tier: generate ? (deepThink ? 'reasoning' : 'main') : 'rule', context: describe(local), ...(generate ? { modelContext: describe(input) } : {}), action: usedLlm ? '生成回复' : '生成回复（规则/模板）',
      detail: `${INTENT_LABEL[resp.intent] || resp.intent} · ${usedLlm ? (deepUsed ? '推理模型（深度思考）' : '主模型') : (kbHits.length && isConsult ? '规则兜底（含知识库参考）' : '规则/模板')}`,
      ms: Date.now() - (generate ? modelStart : tAgent), via: usedLlm ? 'llm' : 'rule',
    });

    if (generate && !usedLlm) reviewStep(trace, 'R-018 降级', '专家调用失败，使用规则模板');
    const facts = rules.reviewFacts(ruleText, isConsult || intent === 'contract' ? rules.mask(content) : '');
    let approved = null;
    let bestIssues = Infinity;
    let feedback = [];
    // 最多三次生成，各档独立超时。未通过的草稿仅留在本地，不回传到消息或共享 trace。
    const drafts = [];
    let previousFields = new Set();
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = Date.now();
      if (usedLlm) drafts.push(rules.mask(resp.text));
      const clean = checkDraft(trace, resp.text, facts);
      const context = describe({ draft: clean ?? resp.text, facts });
      let issues = clean ? [] : rules.reviewText(resp.text, facts);
      let via = 'rule';
      let modelContext;
      let unavailable = false;
      if (clean && usedLlm) {
        const reviewInput = { draft: clean.slice(0, 3500), facts: JSON.stringify(facts).slice(0, 1600) };
        modelContext = describe(reviewInput);
        const extra = await llmReview(user, reviewInput, 7000);
        unavailable = !extra;
        if (extra) {
          via = 'llm';
          issues = [...new Set(extra.issues)];
          if (!extra.pass && !issues.length) issues.push('模型质检未通过');
        }
      }
      const diffs = clean ? [] : rules.factDiff(resp.text, facts);
      if (!clean) reviewStep(trace, '确定性拦截，跳过模型质检', issues.join('；'));
      else if (usedLlm) reviewStep(trace, '确定性检查通过', '已执行模型补充质检');
      const improved = issues.length < bestIssues;
      // 已有异议后，质检超时不得算作问题清零。
      const accept = clean && improved && !issues.length && !(attempt && unavailable);
      const detail = unavailable ? '补充质检不可用，回退规则' : issues.length ? issues.join('；') : '确定性检查通过';
      reviewStep(trace, accept ? '复核通过' : improved ? '复核异议' : '问题未减少，拒绝修订', detail, via, Date.now() - start);
      const step = trace.at(-1);
      step.context = context;
      if (modelContext) { step.modelContext = modelContext; step.tier = 'small'; }
      if (accept) { approved = clean; break; }
      if (improved && issues.length) {
        bestIssues = issues.length;
        feedback = issues.map(x => rules.mask(x).slice(0, 160)).slice(0, 3);
      }
      if (!usedLlm || !LLM?.enabled() || attempt === 2 || unavailable) break;
      const repeated = diffs.find(d => previousFields.has(d.rule + ':' + d.field));
      if (repeated) {
        reviewStep(trace, '停止升级', repeated.rule + ' 同一字段连续失败：' + repeated.field + '，改用规则模板');
        break;
      }
      previousFields = new Set(diffs.map(d => d.rule + ':' + d.field));
      const revisionInput = { ...input, issues: feedback };
      if (diffs.length) revisionInput.corrections = diffs.slice(0, 8).map(d => ({
        ...d, expected: d.expected.slice(0, 120), actual: rules.mask(d.actual).slice(0, 120),
      }));
      const t = Date.now();
      const revision = await expertGenerate(user, agent, revisionInput, attempt === 1 ? true : deepThink);
      trace.push({ ...expert, action: attempt ? '推理档重试' : '专家修订', detail: revision ? '待重新复核' : '调用失败',
        tier: attempt || deepThink ? 'reasoning' : 'main', context: describe(revisionInput), ms: Date.now() - t, via: revision ? 'llm' : 'rule' });
      if (!revision) {
        reviewStep(trace, 'R-018 降级', '模型超时或调用失败，回退规则模板');
        break;
      }
      resp.text = revision.text;
    }
    if (!approved) {
      approved = rules.safeText(ruleText);
      if (drafts.length) {
        try {
          db.prepare('INSERT INTO review_drafts (id,user_id,conv_id,task_id,drafts,created_at) VALUES (?,?,?,?,?,?)')
            .run(uid('draft_'), user.id, conv.id, resp.taskId || null, JSON.stringify(drafts), now());
          reviewStep(trace, '保留草稿', '本地保存 ' + drafts.length + ' 份脱敏草稿');
        } catch { reviewStep(trace, '草稿保存失败', '继续返回规则模板'); }
      }
      reviewStep(trace, '退回规则模板', '生成稿未通过复核，已使用规则模板');
      trace.at(-1).context = describe({ ruleResult: ruleText });
    }
    if (resp.directAnswer && !/^\*\*结论[\s\S]*依据[\s\S]*适用提示[\s\S]*下一步/.test(approved)) {
      approved = rules.safeText(ruleText);
      reviewStep(trace, '退回规则模板', '直答结构不完整');
    }
    resp.text = approved;
    const blockedTwice = trace.filter(t => t.action === '规则拦截').length >= 2;
    if ((resp.manualReview || blockedTwice || resp.requestHuman) && Array.isArray(resp.cards)) {
      dialog.handoff(resp.cards, resp.manualReview ? 'R-008 大额复核' : blockedTwice ? '连续两次校验未通过' : '您已提出人工请求', resp.taskId);
    }
    if (resp.manualReview) {
      resp.text = rules.MANUAL_DRAFT + '\n\n' + resp.text;
      reviewStep(trace, '人工复核触发', 'R-008 标的额 ≥ 50 万元，未复核前只出草稿');
      trace.at(-1).context = describe({ manualReview: true });
    }
    trace.push({ ...expert, action: '定稿', detail: resp.manualReview ? '仅草稿，待人工复核' : '输出复核结果',
      context: describe({ text: resp.text, manualReview: !!resp.manualReview }), ms: 0, via: 'rule' });

    return { ...resp, trace: dialog.summarize(trace), thinking: '', agent: agentId, agentCode: agent.code, kbHits: kbHits.map((h) => rules.mask(h.name)) };
  }

  /* ---------- 动作：路由 Agent 分发 → 对应专家 Agent 执行 ---------- */
  const activeReports = new Map();
  async function runAction(kind, user, body) {
    const t0 = Date.now();
    const agentId = ACTION_AGENT[kind] || 'consult';
    const agent = AGENT_MAP[agentId];
    const trace = [
      { agent: 'router', code: AGENT_MAP.router.code, name: AGENT_MAP.router.name, action: '动作分发', detail: kind, ms: 0, via: 'rule' },
    ];
    let context = actionContext(kind, user, body);
    if (context.error) return { error: context.error, trace };
    const { manualReview, notice, stops } = rules.checkAction(kind, body.confirmed, context);
    if (notice && !stops.length) reviewStep(trace, '人工复核触发', notice);
    let out;
    if (stops.length) {
      reviewStep(trace, '规则拦截', stops.join('；'));
      const cards = context.retryCard ? [context.retryCard] : [];
      out = actionMessage(user, body, stops.join('；'), cards, { manualReview, draft: true });
    } else {
      const review = (draft, base, source) => checkDraft(trace, draft, rules.reviewFacts(rules.mask(base), rules.mask(source))) || rules.safeText(base);
      if (kind === 'collection_remind' && context.report && LLM?.enabled()) {
        const { task, data, report } = context;
        if (!activeReports.has(task.id)) {
          const job = finishResponse({ user, conv: { id: task.conv_id }, intent: 'collection', agentId,
            local: { metrics: report.metrics }, trace: [], resp: report, tAgent: Date.now(),
            options: { deepThink: data.deepThink } });
          activeReports.set(task.id, job.finally(() => activeReports.delete(task.id)));
        }
        const response = await activeReports.get(task.id);
        trace.push(...response.trace);
        // 等待过程中可能已有相同请求完成。重新读取当前阶段，事务内按任务复用首次结果。
        context = actionContext(kind, user, body);
        if (context.error) return { error: context.error, trace };
        context.reportText = response.text;
      }
      out = await handleAction(kind, user, body, { review, manualReview, context });
      const actionRole = {
        collection_letter: 'collection', collection_confirm: 'collection',
        lawyer_letter_create: 'letter', lawyer_letter: 'letter', collection_escalate: 'letter',
        negotiation_strategy: 'negotiation', negotiation_analyze: 'negotiation', negotiation_agreement: 'negotiation',
        filing_create: 'filing', labor_calc: 'labor',
      }[kind];
      if (actionRole && out?.message?.content && LLM?.completeFull && LLM.multi?.()) {
        const draft = out.message.content;
        const tModel = Date.now();
        let polished = null;
        try {
          polished = await LLM.completeFull([
            { role: 'system', content: agent.system + '\n只改写说明文字。金额、日期、主体、案号必须与原文逐字一致。保留免责声明。不要改动文书卡片里的规则结果。' },
            { role: 'user', content: draft },
          ], { tier: 'main', role: actionRole, agentId, maxTokens: 2048, timeout: 45000 });
        } catch { polished = null; }
        const clean = polished?.content ? review(polished.content, draft, draft) : null;
        logLlm(user.id, actionRole, 'main', Date.now() - tModel, !!clean, !clean);
        if (clean) {
          const safe = rules.safeText(clean);
          out.message.content = safe;
          try { db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(safe, out.message.id); } catch (_) {}
        }
      }
      trace.push({
        agent: agentId, code: agent.code, name: agent.name, action: '执行动作',
        detail: kind, ms: Date.now() - t0, via: 'rule', ...context.modelCall,
      });
    }
    if (out && out.message) {
      const m = out.message;
      const ids = [...new Set((m.content || '').match(/R-\d{3}/g) || [])];
      const blocked = !!m.meta?.draft && ids.length > 0;
      const previous = blocked && body.convId && db.prepare("SELECT meta FROM messages WHERE conv_id=? AND role='assistant' AND id<>? ORDER BY rowid DESC LIMIT 1").get(body.convId,m.id);
      const repeated = previous && JSON.parse(previous.meta).blocked;
      const checks = ['R-012 标识和免责声明', 'R-013 脱敏'];
      if (['collection_confirm','negotiation_strategy','lawyer_letter_create'].includes(kind)) checks.push('R-005 金额与日期');
      if (['negotiation_strategy','negotiation_call','collection_confirm'].includes(kind)) checks.push('R-010 称呼与电话');
      if (rules.confirmationIssue(kind, false)) checks.push('R-002 人工确认', 'R-008 大额复核');
      if (kind === 'doc_seal') checks.push('R-011 律师审核');
      if (kind === 'collection_document_confirm') checks.push('清单版本与确认轮次');
      const step = trace.at(-1);
      step.checks = checks;
      step.ruleIds = ids;
      step.context ||= describe(Object.fromEntries(Object.keys(body).filter(k => /^[a-zA-Z]{1,32}$/.test(k)).map(k => [k, null])));
      const meta = Object.assign({}, m.meta || {}, { trace: dialog.summarize(trace), blocked });
      const escalate = (kind === 'collection_remind' && ['B','C'].includes(body.plan) || kind === 'collection_escalate') &&
        (context.data?.collectionHistory === '催过对方拒绝或不回应' || context.data?.channels?.phone?.result?.includes('拒绝'));
      if (meta.manualReview || repeated || escalate) {
        dialog.handoff(meta.cards ||= [], meta.manualReview ? 'R-008 大额复核' : repeated ? '连续两次规则拦截' : '拒绝沟通后升级', meta.taskId || body.taskId);
      }
      try { db.prepare('UPDATE messages SET meta = ? WHERE id = ?').run(JSON.stringify(meta), m.id); } catch (_) {}
      out.message.meta = meta;
    }
    return Object.assign({}, out, { trace });
  }

  function saveRun({ userId, convId, msgId, intent, via, trace }) {
    try {
      db.prepare('INSERT INTO agent_runs (id, user_id, conv_id, msg_id, intent, via, trace, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(uid('run_'), userId || '', convId || '', msgId || '', intent || '', via || 'rule', JSON.stringify(trace || []), now());
    } catch (_) {}
  }

  function list() {
    return AGENTS.map((a) => Object.assign({}, a));
  }

  return { route, list, get: (id) => AGENT_MAP[id] || null, runMessage, runAction, saveRun, kbSearch, AGENTS, PLANS };
};
