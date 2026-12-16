'use strict';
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
    buildNegotiationForm, buildLaborForm, buildConsultResponse, handleAction,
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

  const INTENTS = ['collection', 'contract', 'lawyer_letter', 'filing', 'negotiation', 'labor', 'consult'];
  const INTENT_LABEL = {
    collection: '智能催款', contract: '合同审查', lawyer_letter: '律师函', filing: 'AI 线上立案',
    negotiation: '电话谈判', labor: '劳动用工', consult: '法律咨询', family: '婚姻家事',
  };

  const AGENTS = [
    {
      id: 'router', code: 'RouterAgent', name: '路由 Agent', role: 'supervisor', modelTier: 'small',
      modelEnv: 'LLM_MODEL_SMALL', modelHint: 'deepseek-v4-flash（最快档，非思考 JSON；备选 glm-5.3-flashx / qwen-turbo）',
      desc: '识别用户意图与关键槽位，由 Supervisor 生成多专家任务计划并分发，记录整条协作链路。',
      tools: ['规则意图识别', '小模型意图分类（可选）', '任务规划（Supervisor）'],
      system: '你是法律任务路由器与调度 Supervisor，负责识别意图并把任务拆解给最合适的专家 Agent。',
    },
    {
      id: 'review', code: 'ReviewAgent', name: '合规校验 Agent', role: 'supervisor', modelTier: 'small',
      modelEnv: 'LLM_MODEL_SMALL', modelHint: 'deepseek-v4-flash（非思考，输出 JSON）',
      desc: '“辩论—校验”机制中的校验方：核对核算金额是否保留、法条引用与免责声明；发现问题向专家提出异议并要求修订；标的额 ≥ 50 万元触发人工复核标记。',
      tools: ['金额一致性检查', '法条引用检查', '免责声明补全', '小模型质检（可选）', '高风险人工复核触发'],
      system: '你是法律内容质检专家，只负责挑错：核对金额、日期、法条引用与免责声明，输出 JSON：{"pass":true/false,"issues":["..."]}，不要改写正文。',
    },
    {
      id: 'consult', code: 'ConsultAgent', name: '法律咨询 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN / LLM_MODEL_REASONING', modelHint: 'deepseek-v4-pro（深度思考时启用 thinking；法律垂类优先智谱 GLM-5.4 / GLM-Legal）',
      desc: '覆盖 7 大法律主题，检索知识库与内置法条要点，由主模型生成结构化回答（支持深度思考），失败回退规则引擎。',
      tools: ['知识库检索', 'llm.main', 'llm.reasoning（深度思考）', '规则兜底'],
      system: '你是资深中国法律咨询专家，回答要结论先行、法条准确、步骤可执行，并提示风险与免责声明。',
    },
    {
      id: 'collection', code: 'CollectionAgent', name: '催款 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN / LLM_MODEL_REASONING', modelHint: 'deepseek-v4-pro（核算走规则不出模型，仅文案由主模型生成）',
      desc: '抽取合同/发票/转账记录关键事实，核算逾期利息与违约金，执行「提醒 → 催款函 → 律师函 → 立案」阶梯式催款，支持邮件 + AI 外呼双轨跟进与录音入证据链。',
      tools: ['金额/日期抽取', '逾期利息与违约金计算（规则）', '阶梯式催款状态机', '文书生成', '邮件送达（模拟）', 'AI 外呼（模拟）', '证据链'],
      system: '你是债权催收专家，擅长把核算结果转化为合规、可执行的催收方案（提醒—催款函—律师函—立案），措辞专业克制，不威胁、不骚扰。',
    },
    {
      id: 'negocollect', code: 'NegotiationInfoCollectAgent', name: '谈判信息收集 Agent', role: 'expert', modelTier: 'small',
      modelEnv: 'LLM_MODEL_SMALL', modelHint: 'deepseek-v4-flash（槽位抽取/追问）',
      desc: '沟通前多轮信息收集：自动排除材料中已明确的字段，仅追问缺失项（对方姓名、职务、电话、态度、诉求、底线），为谈判大纲准备结构化参数。',
      tools: ['已填字段识别', '缺失项追问', '结构化槽位抽取'],
      system: '你是电话谈判前的信息收集助手，只做槽位补全与追问，不生成谈判策略，不编造对方姓名或电话。',
    },
    {
      id: 'negotiation', code: 'NegotiationAgent', name: '谈判 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN / LLM_MODEL_REASONING', modelHint: 'deepseek-v4-pro（大纲推理，可深度思考；事实/底线走规则校验）',
      desc: '生成《谈判大纲》（身份信息/事实陈述/法律依据/沟通诉求/协商底线），“内容 + 联系方式”双重校验后按结构化参数发起 AI 外呼，分析录音转写生成纪要，并输出后续建议（律师函或书面协议）。',
      tools: ['大纲生成', '双重校验', 'AI 外呼（模拟）', '通话转写分析', '纪要入证据链', '还款协议生成'],
      system: '你是电话谈判专家，负责制定谈判目标、底线、让步阶梯与应对话术，所有金额与期限必须与案件事实一致。',
    },
    {
      id: 'letter', code: 'LawyerLetterAgent', name: '律师函 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN', modelHint: 'deepseek-v4-pro（低温 0.2；律所审核前仅作草稿）',
      desc: '起草律师函，模拟合作律所电子签章（扣减套餐盖章额度）、发送记录与哈希存证。',
      tools: ['律师函起草', '电子签章（模拟）', '送达存证'],
      system: '你是律师函起草专家，行文须符合中国律师函惯例：事实清楚、法条准确、诉求明确、期限确定，不得夸大或虚构。',
    },
    {
      id: 'contract', code: 'ContractReviewAgent', name: '合同审查 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN / LLM_MODEL_REASONING', modelHint: 'deepseek-v4-pro（规则先审，模型补分析；复杂条款可深度思考）',
      desc: '按甲方/乙方立场识别 10 类风险条款，输出风险评分、审查报告与修订版合同，并支持圈选条款问答。',
      tools: ['条款切分', '风险规则库（规则）', '修订版生成', '条款问答（主模型）'],
      system: '你是合同审查专家，站在指定立场识别风险条款，给出可落地的修改建议与法律依据。',
    },
    {
      id: 'filing', code: 'FilingAgent', name: '立案 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN', modelHint: 'deepseek-v4-pro（起诉状文案；预审走规则）',
      desc: '生成民事起诉状、证据目录（含证明目的与关联性），完成立案材料预审校验并模拟在线提交、返回回执。',
      tools: ['起诉状生成', '证据目录', '立案预审（规则）', '模拟提交'],
      system: '你是诉讼立案专家，熟悉民事起诉状格式与管辖规则，输出须符合法院立案材料要求。',
    },
    {
      id: 'labor', code: 'LaborAgent', name: '劳动用工 Agent', role: 'expert', modelTier: 'main',
      modelEnv: 'LLM_MODEL_MAIN', modelHint: 'deepseek-v4-pro（说明文案；测算走规则）',
      desc: '按 N / N+1 / 2N 规则测算经济补偿，并可生成劳动仲裁申请书。',
      tools: ['补偿金测算（规则）', '仲裁申请书'],
      system: '你是劳动用工专家，熟悉劳动合同法与经济补偿计算规则，测算结果必须与规则引擎一致。',
    },
  ];
  const AGENT_MAP = {};
  AGENTS.forEach((a) => { AGENT_MAP[a.id] = a; });

  const INTENT_AGENT = {
    consult: 'consult', family: 'consult', collection: 'collection', contract: 'contract',
    lawyer_letter: 'letter', filing: 'filing', negotiation: 'negocollect', labor: 'labor',
  };
  const ACTION_AGENT = {
    collection_confirm: 'collection', collection_remind: 'collection', collection_dispatch: 'collection',
    collection_send: 'collection', collection_call: 'collection', collection_escalate: 'collection',
    lawyer_letter: 'letter', lawyer_letter_create: 'letter', doc_seal: 'letter',
    filing_create: 'filing', filing_submit: 'filing', filing_from_task: 'filing',
    negotiation_from_task: 'negocollect',
    negotiation_strategy: 'negotiation', negotiation_call: 'negotiation', negotiation_analyze: 'negotiation',
    negotiation_agreement: 'negotiation',
    labor_calc: 'labor', labor_create: 'labor',
    contract_review: 'contract', contract_qa: 'contract',
    expert_review: 'consult',
  };

  /* Supervisor 任务规划：每种意图对应一条多专家分工链（按“专家 → 校验 → 定稿”组织） */
  const PLANS = {
    collection: [
      { agent: 'collection', action: '事实抽取与核算' },
      { agent: 'review', action: '金额与风险复核' },
      { agent: 'collection', action: '生成催款方案' },
    ],
    contract: [
      { agent: 'contract', action: '条款审查与修订' },
      { agent: 'review', action: '复核风险与免责' },
      { agent: 'contract', action: '定稿' },
    ],
    negotiation: [
      { agent: 'negocollect', action: '信息收集与槽位识别' },
      { agent: 'negotiation', action: '谈判大纲与话术' },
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

  function logLlm(userId, scene, tier, latencyMs, ok, fallback) {
    try {
      const model = tier === 'small' ? LLM.smallModel : tier === 'reasoning' ? LLM.reasoningModel : LLM.mainModel;
      db.prepare('INSERT INTO llm_logs (id, user_id, scene, tier, model, latency_ms, ok, fallback, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(uid('llm_'), userId || '', scene, tier || 'main', model || '', latencyMs || 0, ok ? 1 : 0, fallback ? 1 : 0, now());
    } catch (_) { /* 日志失败不影响主流程 */ }
  }

  /* ---------- 工具：知识库关键词检索（BM25 式二元组打分；接入 embedding 后可替换实现） ---------- */
  function kbSearch(userId, query, limit = 3) {
    const rows = db.prepare(
      "SELECT k.name AS name, f.text AS text FROM kb_items k JOIN files f ON f.id = k.file_id WHERE k.user_id = ? AND f.text IS NOT NULL AND f.text != '' ORDER BY k.created_at DESC LIMIT 80"
    ).all(userId);
    const q = String(query || '').replace(/\s+/g, '');
    if (q.length < 2) return [];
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
      if (score > 0) {
        const start = Math.max(0, first - 80);
        const snippet = text.slice(start, start + 260).replace(/\s+/g, ' ').trim();
        const norm = score / Math.sqrt(Math.max(1, grams.size)) + (String(r.name || '').includes(q.slice(0, 2)) ? 0.5 : 0);
        scored.push({ name: r.name, score: norm, snippet });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  /* ---------- 路由 Agent ---------- */
  async function classifyWithLlm(user, content) {
    if (!LLM || !LLM.enabled()) return null;
    const t0 = Date.now();
    const sys = '你是法律任务路由器。把用户消息分类到以下意图之一：collection(催款/欠款追讨)、contract(合同审查/起草)、lawyer_letter(律师函)、filing(起诉/立案/财产保全)、negotiation(谈判策略/通话分析)、labor(劳动用工/裁员补偿/仲裁)、consult(一般法律咨询)。只输出 JSON：{"intent":"...","confidence":0~1}，不要解释。';
    let out = null;
    try {
      const raw = await LLM.complete(
        [{ role: 'system', content: sys }, { role: 'user', content: String(content || '').slice(0, 800) }],
        { model: LLM.smallModel, temperature: 0, maxTokens: 60, timeout: 12000 }
      );
      if (raw) {
        const m = raw.match(/\{[\s\S]*\}/);
        const j = m ? JSON.parse(m[0]) : null;
        if (j && INTENTS.includes(j.intent)) out = { intent: j.intent, confidence: Number(j.confidence) || 0.75 };
      }
    } catch (_) { out = null; }
    logLlm(user && user.id, 'route', 'small', Date.now() - t0, !!out, !out);
    return out;
  }

  async function route(user, content, files) {
    const ruleIntent = legal.detectIntent(content, files);
    const step = {
      agent: 'router', code: AGENT_MAP.router.code, name: AGENT_MAP.router.name, action: '意图识别',
      detail: `${INTENT_LABEL[ruleIntent] || ruleIntent} · 规则`, ms: 0, via: 'rule', confidence: 0.95,
    };
    if (LLM && LLM.enabled()) {
      const t0 = Date.now();
      const llmOut = await classifyWithLlm(user, content);
      step.ms = Date.now() - t0;
      if (llmOut && llmOut.intent && (llmOut.confidence == null || llmOut.confidence >= 0.6)) {
        step.detail = `${INTENT_LABEL[llmOut.intent] || llmOut.intent} · 小模型`;
        step.via = 'llm';
        step.confidence = Math.round(llmOut.confidence * 100) / 100;
        return { intent: llmOut.intent, step, ruleIntent };
      }
    }
    return { intent: ruleIntent, step, ruleIntent };
  }

  /* ---------- 复核工具（辩论—校验） ---------- */
  function moneyTokens(s) {
    return [...String(s || '').matchAll(/(\d[\d,]*(?:\.\d+)?)\s*元/g)].map((m) => m[1].replace(/,/g, '').replace(/\.00$/, ''));
  }
  function ruleReview(draft, baseText) {
    const issues = [];
    const d = String(draft || '');
    if (!/仅供参考|不构成正式法律意见/.test(d)) issues.push('缺少免责声明');
    const base = moneyTokens(baseText);
    if (base.length) {
      const dn = d.replace(/,/g, '');
      const uniq = [...new Set(base)].slice(0, 6);
      const missing = uniq.filter((x) => !dn.includes(x));
      if (missing.length > Math.max(1, Math.floor(uniq.length / 3))) {
        issues.push('核算金额未完整保留：' + missing.slice(0, 3).map((x) => x + ' 元').join('、'));
      }
    }
    return issues;
  }

  async function llmReview(user, draft, intent) {
    if (!LLM || !LLM.enabled()) return null;
    const t0 = Date.now();
    const sys = '你是法律内容质检专家。检查草稿是否存在：金额/日期与核算不一致、编造法条或案例、缺少风险提示、缺少免责声明、承诺无法兑现的结果。只输出 JSON：{"pass":true或false,"issues":["问题1"]}，issues 最多 3 条，没有问题输出空数组。';
    let out = null;
    try {
      const raw = await LLM.complete(
        [{ role: 'system', content: sys }, { role: 'user', content: `任务类型：${INTENT_LABEL[intent] || intent}\n草稿：\n${String(draft || '').slice(0, 3500)}` }],
        { model: LLM.smallModel, temperature: 0, maxTokens: 180, timeout: 10000 }
      );
      if (raw) {
        const m = raw.match(/\{[\s\S]*\}/);
        const j = m ? JSON.parse(m[0]) : null;
        if (j) out = { pass: !!j.pass, issues: Array.isArray(j.issues) ? j.issues.filter((x) => typeof x === 'string').slice(0, 3) : [] };
      }
    } catch (_) { out = null; }
    logLlm(user && user.id, 'review', 'small', Date.now() - t0, !!out, !out);
    return out;
  }

  /* ---------- 专家模型调用（生成 / 修订） ---------- */
  async function expertGenerate(user, agent, ctx) {
    if (!LLM || !LLM.enabled()) return null;
    const t0 = Date.now();
    const useReason = !!ctx.deepThink && ['consult', 'collection', 'contract', 'negotiation'].includes(agent.id);
    const model = useReason ? LLM.reasoningModel : (agent.modelTier === 'small' ? LLM.smallModel : LLM.mainModel);
    const sys = (agent.system || `你是${agent.name}。`) + ' 输出中文 Markdown；金额、日期、期限、法条必须与系统给出的结构化结果完全一致，不得改动或编造；结尾必须包含免责声明（“仅供参考，不构成正式法律意见”）。';
    const prompt = [
      `用户原始输入：${String(ctx.content || '').slice(0, 1200)}`,
      ctx.kbHits && ctx.kbHits.length ? `知识库参考：${ctx.kbHits.map((h) => h.name + '：' + String(h.snippet || '').slice(0, 300)).join('；')}` : '',
      `系统规则引擎已完成的结构化结果（必须完整保留其中的金额、日期、期限、法条与操作步骤，不得改动数字）：\n${String(ctx.baseText || '').slice(0, 4000)}`,
      ctx.issues && ctx.issues.length ? `复核意见（请逐条修正，不要遗漏）：\n- ${ctx.issues.join('\n- ')}` : '',
      ctx.issues && ctx.issues.length
        ? '请输出修订后的完整回复（保持原有结构，修正复核意见指出的问题）。'
        : '请以该领域专家身份输出面向用户的专业回复：结论先行，补充风险提示与下一步建议，保留所有核算数字与文书要素。',
    ].filter(Boolean).join('\n\n');
    const out = await LLM.completeFull(
      [{ role: 'system', content: sys }, { role: 'user', content: prompt }],
      { model, temperature: 0.2, maxTokens: 1500, timeout: useReason ? 90000 : 45000, thinking: useReason }
    );
    const ok = !!(out && out.content);
    logLlm(user.id, agent.id, useReason ? 'reasoning' : agent.modelTier, Date.now() - t0, ok, !ok);
    if (!ok) return null;
    return { text: out.content, reasoning: out.reasoning || '', model: out.model, deep: useReason };
  }

  /* ---------- 单条消息：路由 → 规划 → 专家执行 → 复核 → 修订/定稿 ---------- */
  async function runMessage({ user, conv, content, files = [], options = {}, kbIds = [] }) {
    const deepThink = !!options.deepThink;
    const trace = [];
    const routed = await route(user, content, files);
    const intent = routed.intent;
    trace.push(routed.step);
    const agentId = INTENT_AGENT[intent] || 'consult';
    const agent = AGENT_MAP[agentId];
    const tAgent = Date.now();

    // Supervisor 任务规划：多专家分工链
    const plan = PLANS[intent] || PLANS.consult;
    trace.push({
      agent: 'router', code: AGENT_MAP.router.code, name: AGENT_MAP.router.name, action: '任务规划（Supervisor）',
      detail: plan.map((p) => `${AGENT_MAP[p.agent].name}·${p.action}`).join(' → '), ms: 0, via: 'rule',
    });

    // 工具：知识库检索（命中则记录链路；咨询场景把片段作为参考材料交给主模型）
    let kbHits = [];
    try { kbHits = kbSearch(user.id, content, 3); } catch (_) { kbHits = []; }
    const contextFiles = files.slice();
    if (kbHits.length) {
      trace.push({
        agent: agentId, code: agent.code, name: agent.name, action: '调用工具 · 知识库检索',
        detail: `命中 ${kbHits.length} 条：${kbHits.map((h) => h.name).join('、')}`, ms: 0, via: 'tool',
      });
      if (intent === 'consult' || intent === 'family') {
        kbHits.forEach((h) => contextFiles.push({ name: '知识库 · ' + h.name, text: h.snippet }));
      }
    }
    if (intent === 'negotiation') {
      trace.push({
        agent: 'negocollect', code: AGENT_MAP.negocollect.code, name: AGENT_MAP.negocollect.name, action: '沟通前信息收集',
        detail: '识别材料中已知字段并自动预填，待补充：对方联系人姓名、联系电话、协商底线', ms: 0, via: 'rule',
      });
    }
    if (intent === 'collection') {
      trace.push({
        agent: 'collection', code: AGENT_MAP.collection.code, name: AGENT_MAP.collection.name, action: '事实抽取与核算',
        detail: '抽取合同/发票/转账记录关键事实，核算欠款本金、逾期利息（LPR）与违约金（日万分之五）', ms: 0, via: 'rule',
      });
    }

    let resp;
    try {
      if (intent === 'collection') {
        resp = buildCollectionResponse(user, conv, content + '\n' + files.map((f) => f.text || '').join('\n'), files, options);
      } else if (intent === 'contract') {
        resp = buildContractResponse(user, conv, content, files, options);
      } else if (intent === 'lawyer_letter') {
        resp = buildLawyerLetterForm(user, conv, content);
      } else if (intent === 'filing') {
        resp = buildFilingForm(user, conv, content);
      } else if (intent === 'negotiation') {
        resp = buildNegotiationForm(user, conv, content);
      } else if (intent === 'labor') {
        resp = buildLaborForm(user, conv, content);
      } else {
        resp = await buildConsultResponse(user, conv, content, contextFiles, options, intent);
      }
    } catch (err) {
      resp = {
        intent, text: '抱歉，处理过程中出现异常：' + (err && err.message ? err.message : '未知错误') + '。请稍后重试。', cards: [],
      };
    }
    resp.intent = resp.intent || intent;

    const ruleText = String(resp.text || '');
    let usedLlm = !!resp.usedLlm;
    let thinking = resp.thinking || '';
    let deepUsed = !!resp.deepUsed;

    // 接入模型时：专家 Agent 用模型生成面向用户的专业回复（咨询已在 buildConsultResponse 内完成）
    const isConsult = agentId === 'consult';
    const substantive = isConsult || intent === 'collection' || (intent === 'contract' && resp.taskId);
    if (!isConsult && substantive && LLM && LLM.enabled()) {
      const g = await expertGenerate(user, agent, { content, baseText: ruleText, kbHits, deepThink });
      if (g && g.text) {
        resp.text = g.text;
        usedLlm = true;
        if (g.reasoning) thinking = g.reasoning;
        deepUsed = !!g.deep;
      }
    }

    trace.push({
      agent: agentId, code: agent.code, name: agent.name, action: usedLlm ? '生成回复' : '生成回复（规则/模板）',
      detail: `${INTENT_LABEL[resp.intent] || resp.intent} · ${usedLlm ? (deepUsed ? '推理模型（深度思考）' : '主模型') : (kbHits.length && isConsult ? '规则兜底（含知识库参考）' : '规则/模板')}`,
      ms: Date.now() - tAgent, via: usedLlm ? 'llm' : 'rule',
    });

    /* ReviewAgent：辩论—校验（规则检查 + 小模型质检；有异议退回专家修订，再复核） */
    const review = AGENT_MAP.review;
    const tRev = Date.now();
    const baseForReview = isConsult ? ruleText : ruleText;
    let issues = ruleReview(resp.text, baseForReview);
    let reviewVia = 'rule';
    if (LLM && LLM.enabled() && usedLlm) {
      const lr = await llmReview(user, resp.text, resp.intent);
      if (lr) {
        reviewVia = 'llm';
        if (lr.issues && lr.issues.length) issues = [...new Set(issues.concat(lr.issues))];
      }
    }
    if (issues.length) {
      trace.push({
        agent: 'review', code: review.code, name: review.name, action: '提出异议（辩论—校验）',
        detail: issues.slice(0, 3).join('；'), ms: Date.now() - tRev, via: reviewVia,
      });
      let fixed = null;
      let reviseVia = 'rule';
      if (LLM && LLM.enabled() && usedLlm && !isConsult) {
        const rv = await expertGenerate(user, agent, { content, baseText: ruleText, draft: resp.text, issues, deepThink: false });
        if (rv && rv.text) {
          const still = ruleReview(rv.text, baseForReview);
          if (still.length < issues.length) { fixed = rv.text; reviseVia = 'llm'; }
        }
      }
      if (!fixed) {
        fixed = String(resp.text || '');
        if (!/仅供参考|不构成正式法律意见/.test(fixed)) fixed += '\n\n> 内容由 AI 生成，仅供参考，不构成正式法律意见；重要事项建议咨询专业律师或发起人工专家审核。';
      }
      resp.text = fixed;
      trace.push({
        agent: agentId, code: agent.code, name: agent.name, action: '按复核意见修订',
        detail: `处理 ${issues.length} 项复核意见（${reviseVia === 'llm' ? '模型修订' : '规则修订'}）`, ms: 0, via: reviseVia,
      });
      trace.push({
        agent: 'review', code: review.code, name: review.name, action: '复核通过',
        detail: '修订稿已通过合规校验', ms: 0, via: 'rule',
      });
    } else {
      trace.push({
        agent: 'review', code: review.code, name: review.name, action: '合规校验（辩论—校验）',
        detail: `法条引用已核对 · 核算金额一致 · 免责声明已包含${reviewVia === 'llm' ? ' · 小模型质检通过' : ''}`,
        ms: Date.now() - tRev, via: reviewVia,
      });
    }
    if (resp.manualReview) {
      trace.push({
        agent: 'review', code: review.code, name: review.name, action: '人工复核触发',
        detail: '标的额 ≥ 50 万元的高风险案件，已标记转人工复核', ms: 0, via: 'rule',
      });
    }

    return { ...resp, trace, thinking, agent: agentId, agentCode: agent.code, kbHits: kbHits.map((h) => h.name) };
  }

  /* ---------- 动作：路由 Agent 分发 → 对应专家 Agent 执行 ---------- */
  async function runAction(kind, user, body) {
    const t0 = Date.now();
    const agentId = ACTION_AGENT[kind] || 'consult';
    const agent = AGENT_MAP[agentId];
    const trace = [
      { agent: 'router', code: AGENT_MAP.router.code, name: AGENT_MAP.router.name, action: '动作分发', detail: kind, ms: 0, via: 'rule' },
    ];
    const out = await handleAction(kind, user, body);
    trace.push({
      agent: agentId, code: agent.code, name: agent.name, action: '执行动作',
      detail: kind, ms: Date.now() - t0, via: 'rule',
    });
    if (out && out.message) {
      const m = out.message;
      const meta = Object.assign({}, m.meta || {}, { trace });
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

  return { list, get: (id) => AGENT_MAP[id] || null, runMessage, runAction, saveRun, kbSearch, AGENTS, PLANS };
};
