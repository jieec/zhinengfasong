'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, UPLOAD_DIR, now, uid } = require('./db');
const { buildDocx, extractDocxText } = require('./docgen');
const legal = require('./legal');
const rules = require('./rules');
const playbook = require('./playbook');
const quota = require('./quota')({ db, now, uid });
function logLlmCall(userId, scene, tier, ms, ok, fallback) {
  try {
    const model = tier === 'small' ? LLM.smallModel : tier === 'reasoning' ? LLM.reasoningModel : LLM.mainModel;
    db.prepare('INSERT INTO llm_logs (id, user_id, scene, tier, model, latency_ms, ok, fallback, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(uid('llm_'), userId || '', scene, tier || 'main', model || '', ms || 0, ok ? 1 : 0, fallback ? 1 : 0, now());
  } catch (_) { /* 日志失败不影响主流程 */ }
}

const PORT = Number(process.env.PORT || 8787);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

/* ---------------- helpers ---------------- */
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const parseJson = (s, d = {}) => { try { return JSON.parse(s || ''); } catch (_) { return d; } };
function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch (_) { return {}; }
}
function getUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  return db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id) || null;
}
function publicUser(u) {
  if (!u) return null;
  return { id: u.id, phone: u.phone, name: u.name, profession: u.profession, city: u.city, ageRange: u.age_range, needs: u.needs, planCode: u.plan_code, planExpire: u.plan_expire, createdAt: u.created_at };
}

/* ---------------- optional LLM gateway（OpenAI 兼容，支持小/主/推理三档与深度思考参数） ---------------- */
function parseThinkingParam() {
  const raw = process.env.LLM_THINKING_PARAM;
  if (raw) { try { return JSON.parse(raw); } catch (_) { /* 回退默认 */ } }
  // 默认按 DeepSeek / 智谱 通用写法：thinking: {type:"enabled"}；通义可设 LLM_THINKING_PARAM={"enable_thinking":true}
  return { thinking: { type: 'enabled' } };
}
const LLM = {
  base: (process.env.LLM_API_BASE || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, ''),
  key: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY || '',
  model: process.env.LLM_MODEL || 'deepseek-v4-flash',
  smallModel: process.env.LLM_MODEL_SMALL || process.env.LLM_MODEL || 'deepseek-v4-flash',
  mainModel: process.env.LLM_MODEL_MAIN || process.env.LLM_MODEL || 'deepseek-v4-pro',
  reasoningModel: process.env.LLM_MODEL_REASONING || process.env.LLM_MODEL_MAIN || process.env.LLM_MODEL || 'deepseek-v4-pro',
  thinkingParam: parseThinkingParam(),
  enabled() { return !!this.key; },
  async completeFull(messages, opts = {}) {
    if (!this.key) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeout || 45000);
    try {
      const body = {
        model: opts.model || this.model,
        messages: rules.maskPayload(messages),
        temperature: opts.temperature == null ? 0.3 : opts.temperature,
        max_tokens: opts.maxTokens || 1800,
        stream: false,
      };
      if (opts.thinking) Object.assign(body, this.thinkingParam, opts.thinkingParam || {});
      const r = await fetch(this.base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!r.ok) return null;
      const data = await r.json();
      const msg = data && data.choices && data.choices[0] && data.choices[0].message;
      if (!msg) return null;
      return {
        content: msg.content || '',
        reasoning: msg.reasoning_content || msg.reasoning || '',
        model: body.model,
        usage: data.usage || null,
      };
    } catch (_) { return null; } finally { clearTimeout(timer); }
  },
  async complete(messages, opts = {}) {
    const r = await this.completeFull(messages, opts);
    return r ? r.content : null;
  },
};

const SYSTEM_PROMPT = '你是“智数 AI 律师”，一名严谨、务实的中国法律 AI 助手。请用中文回答，结构清晰、可执行，引用中国现行法律法规时确保准确；无法确定的内容要明确提示不确定性，不得编造法条或案例；涉及重大权益时提示咨询执业律师。回答使用 Markdown。';

async function llmConsult(question, contextText, opts = {}) {
  if (!LLM.enabled()) return null;
  const fallback = legal.consultAnswer(question);
  const deep = !!opts.deepThink;
  const out = await LLM.completeFull([
    { role: 'system', content: SYSTEM_PROMPT + '\n' + rules.promptFor('consult') },
    { role: 'user', content: `用户问题：${question}\n${contextText ? '参考材料：' + rules.mask(contextText).slice(0, 6000) : ''}\n\n以下是系统检索到的法律要点，请在此基础上生成更完整、准确的回答（保留结论、法律依据、操作步骤、风险提示结构，并给出免责声明）：\n${fallback}` },
  ], deep
    ? { model: LLM.reasoningModel, temperature: 0.2, maxTokens: 2400, timeout: 90000, thinking: true }
    : { model: LLM.mainModel, temperature: 0.3, maxTokens: 1800 });
  if (!out) return null;
  return { text: out.content, reasoning: out.reasoning || '', model: out.model, deep };
}

/* ---------------- conversation helpers ---------------- */
function addMessage(convId, role, content, meta = {}) {
  if (role === 'assistant') {
    meta.aiGenerated = true;
    content = rules.safeText(content);
  }
  const id = uid('msg_');
  db.prepare('INSERT INTO messages (id, conv_id, role, content, meta, created_at) VALUES (?,?,?,?,?,?)').run(id, convId, role, content, JSON.stringify(meta), now());
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now(), convId);
  return { id, convId, role, content, meta, createdAt: now() };
}
function ensureConversation(userId, convId, titleSeed) {
  if (convId) {
    const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convId, userId);
    if (c) return c;
  }
  const id = uid('conv_');
  const title = (titleSeed || '新对话').replace(/\s+/g, ' ').trim().slice(0, 24) || '新对话';
  db.prepare('INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?,?,?,?,?)').run(id, userId, title, now(), now());
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}
function convMessages(convId) {
  return db.prepare('SELECT * FROM messages WHERE conv_id = ? ORDER BY created_at ASC, rowid ASC').all(convId).map((m) => ({
    id: m.id, role: m.role, content: m.content, meta: parseJson(m.meta, {}), createdAt: m.created_at,
  }));
}
function createTask(userId, convId, type, title, data = {}) {
  const id = uid('task_');
  db.prepare('INSERT INTO tasks (id, user_id, conv_id, type, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, userId, convId || null, type, title, 'open', JSON.stringify(data), now(), now());
  return id;
}
function updateTask(taskId, data, status) {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!t) return;
  const merged = Object.assign(parseJson(t.data, {}), data || {});
  db.prepare('UPDATE tasks SET data = ?, status = COALESCE(?, status), updated_at = ? WHERE id = ?').run(JSON.stringify(merged), status || null, now(), taskId);
}
function createDoc(userId, { taskId, convId, docType, title, content, sealed = 0 }) {
  title = rules.mask(title);
  content = rules.safeText(content);
  const id = uid('doc_');
  db.prepare('INSERT INTO documents (id, user_id, task_id, conv_id, doc_type, title, content, sealed, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, userId, taskId || null, convId || null, docType, title, content, sealed ? 1 : 0, now());
  return db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
}
function addEvidence(userId, { taskId, name, kind, source, content }) {
  const id = uid('ev_');
  const h = sha256((content || '') + '|' + Date.now());
  db.prepare('INSERT INTO evidence (id, user_id, task_id, name, kind, source, hash, content, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, userId, taskId || null, name, kind || '文书', source || '', h, content || '', now());
  return { id, hash: h };
}
function docCard(doc, extra = {}) {
  return {
    type: 'deliverable', id: uid('card_'), docId: doc.id, title: doc.title, docType: doc.doc_type,
    sealed: !!doc.sealed, sentTo: doc.sent_to || '', sentAt: doc.sent_at || '', summary: extra.summary || '', actions: extra.actions || [],
  };
}
function formCard(id, title, description, fields, submitLabel, action, extra = {}) {
  return Object.assign({ type: 'form', id: uid('form_'), title, description, fields, submitLabel, action }, extra);
}
function actionsCard(title, buttons) {
  return { type: 'actions', id: uid('act_'), title, buttons };
}
function noteCard(text) { return { type: 'note', id: uid('note_'), text }; }
function stepsCard(title, steps) { return { type: 'steps', id: uid('steps_'), title, steps }; }

/* ---------------- 催款流程状态机辅助 ---------------- */
const FLOW_DONE = {
  facts_ready: 1, reminder_ready: 1, reminder_sent: 2, letter_ready: 2, letter_sent: 3,
  lawyer_letter_ready: 3, lawyer_letter_sent: 4, filed: 5,
  negotiation_ready: 1, negotiation_called: 1, negotiation_done: 1, agreement: 1,
};
function collectionSteps(stage) {
  const done = FLOW_DONE[stage] != null ? FLOW_DONE[stage] : 1;
  const items = [
    '事实抽取与金额核算（本金 / 逾期利息 / 违约金）',
    '首轮友好提醒（邮件 + AI 外呼双轨 · 5% 滞纳金减免）',
    '正式催款函（D+3 未回复）',
    '盖章版律师函（D+7 未回复 / 明确拒绝）',
    'AI 线上立案（起诉状 + 证据目录 + 预审提交）',
  ];
  return items.map((label, i) => ({ label, status: i < done ? 'done' : i === done ? 'active' : 'pending' }));
}
function advanceFlow(taskId, stage, extra = {}, status) {
  if (!taskId) return null;
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!t) return null;
  const data = parseJson(t.data, {});
  const flow = Object.assign({ stage: '', history: [] }, data.flow || {});
  flow.stage = stage; flow.stageAt = now();
  flow.history = (flow.history || []).concat([{ stage, at: now() }]);
  const merged = Object.assign({}, data, extra, { flow });
  db.prepare('UPDATE tasks SET data = ?, status = COALESCE(?, status), updated_at = ? WHERE id = ?').run(JSON.stringify(merged), status || null, now(), taskId);
  return merged;
}
function getTaskData(userId, taskId) {
  if (!taskId) return null;
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(taskId, userId);
  return t ? { task: t, data: parseJson(t.data, {}) } : null;
}
function taskFacts(userId, taskId) {
  const t = getTaskData(userId, taskId);
  if (!t) return null;
  const d = t.data;
  const bd = playbook.interestBreakdown(d);
  return Object.assign({
    creditor: '智数科技有限公司',
    debtor: d.debtor || d.counterpartyName || '欠款方（待确认）',
    total: d.total || d.unpaid || d.amount || 0,
    paid: d.paid || 0,
    unpaid: d.unpaid || d.amount || 0,
    account: '中国工商银行北京中关村支行 0200 0012 0920 0000 888',
    email: d.email || 'legal@debtor-demo.com',
    contractNo: d.contractNo || `HT-${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}01`,
  }, d, { interest: bd.interest, penalty: bd.penalty, totalDue: bd.totalDue, interestDetail: bd });
}
function callTranscriptDoc(call, facts = {}) {
  return [
    `## AI 外呼记录`, ``,
    `- 外呼编号：${call.callId}`, `- 被叫：${call.contact}（${call.to}）`, `- 债务人：${call.debtor || facts.debtor || '—'}`,
    `- 外呼时间：${new Date(call.startedAt).toLocaleString('zh-CN')}`, `- 通话时长：${call.durationSec} 秒`,
    `- 接通状态：已接通`, `- 录音编号：${call.recordingNo}`,
    `- 录音文件：${call.recordingFile}（演示环境；生产环境对接外呼/ASR 后可直接播放与下载）`,
    `- 拨打轮次：第 ${call.retry} 次`, `- 通话结果：${call.resultLabel}`, ``,
    `### 通话转写`, ``, call.transcript, ``,
    `（通话录音及转写文本已自动归档至证据链，含哈希存证。）`,
  ].join('\n');
}

/* ---------------- intent responders ---------------- */
function buildCollectionResponse(user, conv, content, files, options) {
  const fileText = files.map((f) => f.text || '').join('\n');
  const facts = legal.collectionFacts(content + '\n' + fileText, files);
  const bd = playbook.interestBreakdown(facts);
  Object.assign(facts, { interest: bd.interest, penalty: bd.penalty, totalDue: bd.totalDue, interestDetail: bd });
  const taskId = createTask(user.id, conv.id, 'collection', `智能催款 · ${facts.debtor}`, Object.assign({}, facts, {
    flow: { stage: 'facts_ready', stageAt: now(), history: [{ stage: 'facts_ready', at: now() }] },
  }));
  const fields = [
    { name: 'creditor', label: '债权人（我方）', type: 'text', value: facts.creditor, required: true },
    { name: 'debtor', label: '债务人全称', type: 'text', value: facts.debtor, required: true },
    { name: 'total', label: '合同/发票总额（元）', type: 'number', value: facts.total, required: true },
    { name: 'paid', label: '已付金额（元）', type: 'number', value: facts.paid, required: true },
    { name: 'dueDate', label: '约定付款日期', type: 'date', value: facts.dueDate, required: false },
    { name: 'account', label: '收款账户', type: 'text', value: facts.account, required: true },
    { name: 'email', label: '对方接收邮箱', type: 'text', value: facts.email, required: false },
  ];
  const text = [
    legal.collectionSummary(facts),
    '',
    '### 逾期利息 / 违约金计算明细',
    ...(bd.days ? playbook.breakdownLines(bd) : ['- 尚未逾期或未填写约定付款日期，暂未计算利息与违约金（填写日期后自动核算）。']),
    '',
    `建议采用阶梯式催款：先以「首轮友好提醒（邮件 + AI 外呼双轨）」沟通，本周内结清可享违约金 5% 减免（约 ${legal.fmtMoney(bd.waiver)} 元）；7 天无回应或明确拒绝的，升级盖章版律师函；仍无果则转 AI 线上立案。`,
  ].join('\n');
  const cards = [
    formCard('form_collection', '确认欠款信息', '请逐项核对欠款方全称、金额、约定付款日期与收款账户，确认后系统将核算利息/违约金并生成催款函与阶梯式催款路径。', fields, '确认信息并生成催款函', 'collection_confirm', { taskId, convId: conv.id }),
    stepsCard('阶梯式催款路径', collectionSteps('facts_ready')),
  ];
  const manualReview = rules.needsReview(facts.unpaid);
  if (manualReview) cards.push(noteCard('高金额复核提示：标的额 ≥ 50 万元，已触发人工复核规则，建议由法务负责人或合作律师复核事实与金额后再发送函件。'));
  return { intent: 'collection', text, cards, taskId, manualReview };
}

function buildContractResponse(user, conv, content, files, options) {
  const text = files.map((f) => f.text || '').join('\n').trim();
  if (!text || text.length < 30) {
    const cards = [
      formCard('form_contract', '粘贴合同文本开始审查', '您也可以直接在下方粘贴合同正文（或先上传 .docx / .txt 合同文件），并选择审查立场与重点。',
        [
          { name: 'contractText', label: '合同正文', type: 'textarea', value: '', placeholder: '请粘贴合同正文内容……', required: true },
          { name: 'stance', label: '审查立场', type: 'select', value: '甲方', options: ['甲方', '乙方', '中立'], required: true },
          { name: 'focus', label: '审查重点', type: 'multiselect', value: ['付款风险', '违约责任', '争议解决'], options: ['付款风险', '违约责任', '知识产权', '保密', '争议解决', '解除与终止'], required: false },
        ], '开始智能审查', 'contract_review', { convId: conv.id }),
    ];
    return { intent: 'contract', text: '请上传合同文件（支持 .docx / .txt / .md），或直接粘贴合同正文。我将站在您选择的立场，识别风险条款、给出修改建议，并生成审查报告与修订版 Word。', cards };
  }
  const stance = options.stance || '甲方';
  const focus = options.focus || ['付款风险', '违约责任', '争议解决'];
  const q = quota.consume(user, 'contract');
  if (!q.ok) {
    return { intent: 'contract', text: `合同审查未能执行：${q.error}`, cards: [actionsCard('权益已用完', [{ label: '查看会员套餐', action: 'goto_member' }])] };
  }
  const res = legal.contractReview(text, stance, focus);
  const taskId = createTask(user.id, conv.id, 'contract', `合同审查 · ${files[0] ? files[0].name : '粘贴文本'}`, { stance, focus, score: res.score, risks: res.risks });
  const report = createDoc(user.id, { taskId, convId: conv.id, docType: '合同审查报告', title: '合同审查报告', content: res.report });
  const revised = createDoc(user.id, { taskId, convId: conv.id, docType: '修订版合同', title: '修订版合同（含修订说明）', content: res.revised });
  const high = res.risks.filter((r) => r.level === '高' || r.level === '中');
  const summary = [
    `已完成合同审查（立场：${stance}），风险评分 **${res.score}/100**，共识别 ${res.risks.length} 项风险/提示。`,
    '',
    ...high.slice(0, 5).map((r, i) => `${i + 1}. 【${r.level}风险】${r.issue} —— ${r.suggest}`),
    '',
    '已生成《合同审查报告》和《修订版合同》，可点击下方卡片预览或下载 Word。',
    '',
    `> 套餐额度：${quota.quotaNote(q)}。如需针对某一条款进一步提问，可在下方「条款问答」中圈选条款提问。`,
  ].join('\n');
  const cards = [
    docCard(report, { summary: '含风险清单、修改建议与法律依据', actions: [{ label: '预览', action: 'preview_doc', docId: report.id }, { label: '下载 Word', action: 'download_doc', docId: report.id }] }),
    docCard(revised, { summary: '原文 + AI 修订建议条款', actions: [{ label: '预览', action: 'preview_doc', docId: revised.id }, { label: '下载 Word', action: 'download_doc', docId: revised.id }] }),
    formCard('form_contract_qa', '合同条款问答（圈选条款提问）', '把想追问的合同条款粘贴到下方（相当于在修订版中圈选条款），输入问题，AI 将结合审查立场给出解读与修改建议。',
      [
        { name: 'clause', label: '选中条款原文', type: 'textarea', value: '', placeholder: '粘贴合同中的具体条款，如：甲方有权随时单方解除本合同……', required: true },
        { name: 'question', label: '您的问题', type: 'text', value: '', placeholder: '如：这一条对我方有什么风险？应该怎么改？', required: true },
        { name: 'stance', label: '审查立场', type: 'select', value: stance, options: ['甲方', '乙方', '中立'], required: true },
      ], '提问', 'contract_qa', { convId: conv.id, taskId }),
  ];
  return { intent: 'contract', text: summary, cards, taskId };
}

function buildLawyerLetterForm(user, conv, content) {
  const a = legal.parseAmounts(content);
  const debtor = legal.extractDebtor(content);
  const cards = [
    formCard('form_lawyer_letter', '起草律师函', '请填写委托方、收函方与诉求，生成后需由合作律所律师审核并盖章。',
      [
        { name: 'creditor', label: '委托方（我方）', type: 'text', value: '智数科技有限公司', required: true },
        { name: 'debtor', label: '收函方（对方全称）', type: 'text', value: debtor || '', placeholder: '如：北京某某商贸有限公司', required: true },
        { name: 'amount', label: '涉及金额（元）', type: 'number', value: a.unpaid || a.total || 0, required: true },
        { name: 'dueDate', label: '付款/履行期限', type: 'date', value: '', required: false },
        { name: 'firm', label: '合作律所', type: 'text', value: '北京京诚律师事务所', required: true },
        { name: 'lawyer', label: '经办律师', type: 'text', value: '周明远 律师', required: true },
      ], '生成律师函', 'lawyer_letter_create', { convId: conv.id }),
  ];
  return { intent: 'lawyer_letter', text: '我可以为您起草律师函。请确认下方信息，生成后支持在线预览、Word 下载，并可在合作律所审核后模拟电子签章与送达。', cards };
}

function buildFilingForm(user, conv, content, preset = {}) {
  const a = legal.parseAmounts(content);
  const debtor = legal.extractDebtor(content) || preset.defendant || '';
  const cards = [
    formCard('form_filing', 'AI 线上立案 · 填写案件信息', '描述纠纷或核对以下信息，AI 将生成起诉状、证据目录并完成材料预审。',
      [
        { name: 'plaintiff', label: '原告（名称/姓名）', type: 'text', value: preset.plaintiff || '智数科技有限公司', required: true },
        { name: 'defendant', label: '被告（名称/姓名）', type: 'text', value: debtor, placeholder: '如：北京某某商贸有限公司', required: true },
        { name: 'cause', label: '案由', type: 'select', value: preset.cause || '买卖合同纠纷', options: ['买卖合同纠纷', '民间借贷纠纷', '服务合同纠纷', '劳动争议', '房屋租赁合同纠纷', '其他'], required: true },
        { name: 'amount', label: '诉讼标的额（元）', type: 'number', value: preset.amount || a.unpaid || a.total || 0, required: true },
        { name: 'court', label: '管辖法院', type: 'text', value: preset.court || '北京市朝阳区人民法院', required: true },
        { name: 'dueDate', label: '应付款日期', type: 'date', value: preset.dueDate || '', required: false },
        { name: 'facts', label: '事实与理由', type: 'textarea', value: preset.facts || '', placeholder: '简要描述纠纷经过、欠款金额、催告情况等；留空将由 AI 根据金额与案由生成。', required: false },
      ], '生成起诉材料并预审', 'filing_create', { convId: conv.id, taskId: preset.taskId || '' }),
  ];
  return { intent: 'filing', manualReview: rules.needsReview(preset.amount || a.unpaid || a.total), text: '已进入 AI 全流程线上立案。请核对案件信息，我将生成民事起诉状、证据目录，完成材料预审校验，并模拟人民法院在线服务提交过程。', cards };
}

function buildNegotiationForm(user, conv, content, preset = {}) {
  const a = legal.parseAmounts(content);
  const amount = preset.amount != null ? Number(preset.amount) : (a.unpaid || a.total || 0);
  const known = [];
  if (preset.debtor) known.push(`债务人：${preset.debtor}`);
  if (amount) known.push(`尚欠金额：${legal.fmtMoney(amount)} 元`);
  if (preset.dueDate) known.push(`约定付款日：${preset.dueDate}`);
  if (preset.email) known.push(`对方邮箱：${preset.email}`);
  const desc = (known.length ? `已从材料中自动识别以下信息，无需重复填写：${known.join('；')}。` : '')
    + '沟通前请补充对方联系人姓名、联系电话与协商底线（系统将做“内容 + 联系方式”双重校验）；提交后 NegotiationAgent 将生成《谈判大纲》，确认后即可发起 AI 外呼（全程录音存档）。';
  const cards = [
    formCard('form_negotiation', '电话谈判 · 沟通前信息收集', desc,
      [
        { name: 'counterpartyName', label: '对方联系人姓名', type: 'text', value: preset.counterpartyName || '', placeholder: '如：李强（不能填写“对方负责人”）', required: true },
        { name: 'counterpartyTitle', label: '对方职务', type: 'text', value: preset.counterpartyTitle || '财务负责人', required: false },
        { name: 'phone', label: '对方联系电话', type: 'text', value: preset.phone || '', placeholder: '11 位手机号或带区号座机', required: true },
        { name: 'scenario', label: '谈判场景', type: 'select', value: preset.scenario || '货款催收', options: ['货款催收', '劳动争议/裁员补偿', '合同纠纷', '消费维权', '租赁纠纷'], required: true },
        { name: 'amount', label: '涉及金额（元）', type: 'number', value: amount, required: false },
        { name: 'attitude', label: '对方当前态度', type: 'select', value: preset.attitude || '尚未沟通', options: ['尚未沟通', '愿意协商', '推诿拖延', '明确拒绝'], required: true },
        { name: 'goal', label: '谈判目标（沟通诉求）', type: 'text', value: preset.goal || '7 日内取得明确还款承诺并书面确认', required: true },
        { name: 'bottomLine', label: '协商底线', type: 'text', value: preset.bottomLine || '不得口头无限期拖延；至少先付 30% 并书面确认余款期限，否则转律师函/诉讼', required: true },
        { name: 'concession', label: '可让步空间', type: 'text', value: preset.concession || '可减免 5% 违约金；可接受分 3 期，但须签署书面还款协议', required: true },
      ], '生成《谈判大纲》', 'negotiation_strategy', { convId: conv.id, taskId: preset.taskId || '' }),
  ];
  return {
    intent: 'negotiation', manualReview: rules.needsReview(amount),
    text: '已进入电话谈判流程（NegotiationInfoCollectAgent）。请核对并补充下方信息，提交后我将生成包含「身份信息 / 事实陈述 / 法律依据 / 沟通诉求 / 协商底线」的《谈判大纲》；确认大纲并完成“内容 + 联系方式”双重校验后，可发起 AI 外呼并全程录音存档。',
    cards,
  };
}

function buildLaborForm(user, conv, content) {
  const cards = [
    formCard('form_labor', '劳动用工 · 补偿金计算与文书', '填写工资与工作年限，计算经济补偿 N / N+1 / 违法解除 2N，并可生成劳动仲裁申请书。',
      [
        { name: 'name', label: '申请人姓名', type: 'text', value: '', placeholder: '如：张三', required: true },
        { name: 'company', label: '公司名称', type: 'text', value: '', placeholder: '如：北京某某科技有限公司', required: true },
        { name: 'salary', label: '月平均工资（元）', type: 'number', value: 10000, required: true },
        { name: 'years', label: '工作年限（年）', type: 'number', value: 3, required: true },
        { name: 'mode', label: '计算类型', type: 'select', value: 'N', options: ['N（经济补偿）', 'N+1（协商解除/代通知金）', '2N（违法解除赔偿金）'], required: true },
        { name: 'reason', label: '解除/争议原因', type: 'textarea', value: '公司以组织架构调整为由单方解除劳动合同，未提前三十日通知，也未支付经济补偿。', required: false },
      ], '计算补偿并生成仲裁申请书', 'labor_calc', { convId: conv.id }),
  ];
  return { intent: 'labor', text: '我可以帮您核算经济补偿金，并生成劳动仲裁申请书。请填写以下信息（计算规则：每满一年支付一个月工资；六个月以上不满一年按一年计；不满六个月支付半个月工资；高收入者按当地社平工资三倍封顶）。', cards };
}

async function buildConsultResponse(user, conv, content, files, options, intentLabel = 'consult') {
  const fileText = files.map((f) => (f.text || '').slice(0, 5000)).join('\n');
  let text = null;
  let usedLlm = false;
  let thinking = '';
  let deepUsed = false;
  if (LLM.enabled()) {
    const out = await llmConsult(content, fileText, { deepThink: !!(options && options.deepThink) });
    if (out && out.text) { text = out.text; usedLlm = true; thinking = out.reasoning || ''; deepUsed = !!out.deep; }
  }
  const baseText = legal.consultAnswer(content, files);
  if (!text) text = baseText;
  const cards = [
    actionsCard('需要更稳妥的结论？', [
      { label: '发起人工专家审核', action: 'expert_review', question: content.slice(0, 300) },
      { label: '预约律师电话咨询', action: 'goto_consult' },
    ]),
  ];
  return { intent: intentLabel, text, baseText, cards, usedLlm, thinking, deepUsed };
}

/* ---------------- action handlers ---------------- */
// 对外动作只信任服务端保存的标的额和外呼联系人，不能用请求中的低金额覆盖。
function actionContext(kind, user, body) {
  if (kind === 'filing_submit') {
    return db.prepare('SELECT amount FROM filings WHERE id = ? AND user_id = ?').get(body.filingId || '', user.id) || {};
  }
  if (kind === 'collection_confirm') {
    const facts = legal.collectionFacts('', [], {
      creditor: body.creditor, debtor: body.debtor, total: Number(body.total), paid: Number(body.paid),
      dueDate: body.dueDate, account: body.account, email: body.email,
    });
    if (body.unpaid != null && body.unpaid !== '') facts.unpaid = Number(body.unpaid);
    return { facts, amount: facts.unpaid };
  }
  if (kind === 'filing_create' || kind === 'lawyer_letter_create') return { amount: body.amount };
  const task = getTaskData(user.id, body.taskId)?.data || {};
  if (kind === 'negotiation_strategy') {
    return {
      counterpartyName: body.counterpartyName || task.counterpartyName,
      phone: body.phone || task.phone,
      amount: body.amount != null && body.amount !== '' ? body.amount : task.unpaid || task.amount,
    };
  }
  const amount = task.unpaid ?? task.amount;
  if (body.docId && ['collection_send', 'collection_dispatch', 'doc_seal'].includes(kind)) {
    const doc = db.prepare('SELECT task_id, content FROM documents WHERE id = ? AND user_id = ?').get(body.docId, user.id);
    const linked = getTaskData(user.id, doc?.task_id)?.data;
    return {
      amount,
      manualReview: rules.needsReview(linked?.unpaid ?? linked?.amount) || !!doc?.content?.startsWith(rules.MANUAL_DRAFT),
      unmaskedDocument: kind !== 'doc_seal' && !!doc?.content && rules.mask(doc.content) !== doc.content,
    };
  }
  return { ...task, amount };
}

function actionMessage(user, body, text, cards, extra = {}) {
  const conv = body.convId && db.prepare('SELECT id FROM conversations WHERE id = ? AND user_id = ?').get(body.convId, user.id);
  const meta = { cards, aiGenerated: true, ...extra };
  const content = rules.safeText(text);
  const message = conv ? addMessage(conv.id, 'assistant', content, meta)
    : { id: uid('msg_'), role: 'assistant', content, meta, createdAt: now() };
  return { message };
}

async function handleAction(kind, user, body, { review, manualReview, context }) {
  const convId = body.convId || '';
  const conv = convId ? db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convId, user.id) : null;
  const prefix = manualReview ? rules.MANUAL_DRAFT + '\n\n' : '';
  const push = (text, cards, extra) => actionMessage(user, body, prefix + text, cards, { ...extra, manualReview });
  const draftDoc = doc => createDoc(user.id, { ...doc, content: prefix + doc.content });

  if (kind === 'collection_confirm') {
    const taskId = body.taskId;
    const facts = context.facts;
    const bd = playbook.interestBreakdown(facts);
    Object.assign(facts, { interest: bd.interest, penalty: bd.penalty, totalDue: bd.totalDue, interestDetail: bd });
    const text = legal.genCollectionLetter(facts);
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '催款函', title: `催款函 · ${facts.debtor}`, content: text });
    if (taskId) advanceFlow(taskId, 'letter_ready', facts, 'letter_ready');
    const summary = `已根据确认信息核算欠款并生成《催款函》：欠款本金 **${legal.fmtMoney(facts.unpaid)} 元**${bd.days ? `，逾期 ${bd.days} 天，逾期利息 ${legal.fmtMoney(bd.interest)} 元、违约金 ${legal.fmtMoney(bd.penalty)} 元，合计应付款项 **${legal.fmtMoney(bd.totalDue)} 元**` : ''}。\n\n建议先执行「首轮友好提醒（邮件 + AI 外呼双轨，本周内结清可享违约金 5% 减免，约 ${legal.fmtMoney(bd.waiver)} 元）」；7 天无回应或明确拒绝的，再升级盖章版律师函。发送前请核对主体、金额与收款账户。`;
    const cards = [
      docCard(doc, { summary: '已生成催款函，可预览并下载 Word 文件', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      stepsCard('阶梯式催款进度', collectionSteps('letter_ready')),
      actionsCard('下一步动作', [
        { label: '生成首轮友好提醒（含 5% 减免话术）', action: 'collection_remind', taskId },
        { label: `发送催款函到 ${facts.email || '对方邮箱'}`, action: 'collection_send', docId: doc.id, to: facts.email, taskId },
        { label: 'AI 外呼提醒（模拟）', action: 'collection_call', taskId, callKind: 'reminder' },
        { label: '生成盖章版律师函', action: 'lawyer_letter', taskId },
        { label: '定制电话谈判大纲', action: 'negotiation_from_task', taskId },
        { label: '转 AI 线上立案', action: 'filing_from_task', taskId },
      ]),
    ];
    if (manualReview) cards.push(noteCard('高金额复核提示：标的额 ≥ 50 万元，已触发人工复核规则，建议由法务负责人或合作律师复核事实与金额后再发送函件。'));
    return push(summary, cards, { taskId });
  }

  if (kind === 'collection_remind') {
    const taskId = body.taskId || '';
    const facts = taskFacts(user.id, taskId);
    if (!facts) return { error: '催款任务不存在，请先完成欠款信息确认' };
    const bd = facts.interestDetail;
    const content = playbook.reminderScript(facts, bd);
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '首轮催款提醒', title: `首轮友好提醒（邮件+电话话术） · ${facts.debtor}`, content });
    advanceFlow(taskId, 'reminder_ready', { reminderDocId: doc.id }, 'reminder_ready');
    const summary = `已生成《首轮友好提醒方案》：包含邮件正文、电话话术、5% 滞纳金减免规则与 D+3 / D+7 跟进节奏。\n\n- 限时减免：本周内一次性结清，可减免违约金 5%（约 ${legal.fmtMoney(bd.waiver)} 元），实际应付 **${legal.fmtMoney(bd.waiverTotal)} 元**；\n- 双轨触达：邮件发送至 ${facts.email || '对方邮箱'}，同时由 AI 外呼模拟法务语气致电经办人，全程录音存档；\n- 通话录音与沟通记录将自动纳入证据链。`;
    const cards = [
      docCard(doc, { summary: '含邮件正文、电话话术、减免规则与阶梯跟进节奏', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      stepsCard('阶梯式催款进度', collectionSteps('reminder_ready')),
      actionsCard('下一步动作', [
        { label: '邮件 + AI 外呼双轨发送（模拟）', action: 'collection_dispatch', taskId, docId: doc.id, to: facts.email || '', attitude: '愿意协商' },
        { label: '7 天无回应 · 升级律师函', action: 'collection_escalate', taskId },
        { label: '定制电话谈判大纲', action: 'negotiation_from_task', taskId },
      ]),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'collection_dispatch') {
    const taskId = body.taskId || '';
    const facts = taskFacts(user.id, taskId);
    if (!facts) return { error: '催款任务不存在' };
    const q = quota.consume(user, 'call');
    if (!q.ok) return { error: q.error };
    const bd = facts.interestDetail;
    const to = body.to || facts.email || 'legal@debtor-demo.com';
    const doc = body.docId ? db.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').get(body.docId, user.id) : null;
    if (doc) db.prepare('UPDATE documents SET sent_to = ?, sent_at = ? WHERE id = ?').run(to, now(), doc.id);
    const emailBody = [
      `主题：关于${facts.contractNo ? `《购销合同》（${facts.contractNo}）` : '双方合作'}项下款项的付款提醒（本周内结清可享 5% 滞纳金减免）`,
      `收件人：${to}`, `发送时间：${now()}`,
      `正文要点：尚欠本金 ${legal.fmtMoney(bd.principal)} 元，逾期 ${bd.days} 天，逾期利息 ${legal.fmtMoney(bd.interest)} 元、违约金 ${legal.fmtMoney(bd.penalty)} 元；本周内一次性结清可减免违约金 5%（约 ${legal.fmtMoney(bd.waiver)} 元），实际应付 ${legal.fmtMoney(bd.waiverTotal)} 元。`,
    ].join('\n');
    addEvidence(user.id, { taskId, name: '首轮提醒邮件发送记录', kind: '送达记录', source: '邮件（演示环境）', content: emailBody });
    const call = playbook.simulateCall({ kind: 'reminder', facts, attitude: body.attitude || '愿意协商' });
    const callDoc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '外呼录音转写', title: `AI 外呼记录 · ${call.callId}`, content: callTranscriptDoc(call, facts) });
    addEvidence(user.id, { taskId, name: `通话录音 ${call.recordingNo}（${call.recordingFile}）`, kind: '通话录音', source: 'AI 外呼系统（演示）', content: call.transcript });
    const nextAt = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    advanceFlow(taskId, 'reminder_sent', {
      reminderSentAt: now(), reminderTo: to, reminderDocId: body.docId || facts.reminderDocId || '',
      lastCall: { callId: call.callId, recordingNo: call.recordingNo, recordingFile: call.recordingFile, durationSec: call.durationSec, attitude: call.attitude, result: call.resultLabel },
      nextFollowUpAt: nextAt,
    }, 'reminder_sent');
    const steps = [
      { label: `发送提醒邮件至 ${to}（邮件正文与送达记录入证据链）`, status: 'done' },
      { label: `AI 外呼 ${call.to}（${call.contact}），通话 ${call.durationSec} 秒`, status: 'done' },
      { label: `录音 ${call.recordingFile} 自动存档并纳入证据链`, status: 'done' },
      { label: `D+7（${nextAt}）未回复则提示升级盖章版律师函`, status: 'active' },
    ];
    const summary = `已完成「邮件 + AI 外呼」双轨跟进（演示环境为模拟发送与外呼）：\n\n- 提醒邮件已发送至 **${to}**，正文与发送记录已入证据链；\n- AI 外呼已接通 **${call.contact}**（${call.to}），通话 ${call.durationSec} 秒，录音编号 ${call.recordingNo}（${call.recordingFile}）；\n- 通话结果：${call.resultLabel}；\n- 下次跟进日期：**${nextAt}**，届时仍未回复将提示升级盖章版律师函。\n\n本次外呼已扣减额度：${quota.quotaNote(q)}。`;
    const cards = [
      stepsCard('双轨跟进执行过程', steps),
      docCard(callDoc, { summary: 'AI 外呼录音转写文本（含通话时长、录音编号、通话结果）', actions: [{ label: '预览', action: 'preview_doc', docId: callDoc.id }, { label: '下载 Word', action: 'download_doc', docId: callDoc.id }] }),
      actionsCard('后续动作', [
        { label: '7 天无回应 · 升级律师函', action: 'collection_escalate', taskId },
        { label: '定制电话谈判大纲', action: 'negotiation_from_task', taskId },
        { label: 'AI 线上立案', action: 'filing_from_task', taskId },
      ]),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'collection_call') {
    const taskId = body.taskId || '';
    const facts = taskFacts(user.id, taskId);
    if (!facts) return { error: '催款任务不存在' };
    const callKind = body.callKind === 'letter' ? 'letter' : 'reminder';
    const q = quota.consume(user, 'call');
    if (!q.ok) return { error: q.error };
    const call = playbook.simulateCall({ kind: callKind, facts, attitude: body.attitude || '愿意协商' });
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '外呼录音转写', title: `AI 外呼记录 · ${call.callId}`, content: callTranscriptDoc(call, facts) });
    addEvidence(user.id, { taskId, name: `通话录音 ${call.recordingNo}（${call.recordingFile}）`, kind: '通话录音', source: 'AI 外呼系统（演示）', content: call.transcript });
    const stage = callKind === 'letter' ? 'lawyer_letter_sent' : 'reminder_sent';
    advanceFlow(taskId, stage, { lastCall: { callId: call.callId, recordingNo: call.recordingNo, recordingFile: call.recordingFile, durationSec: call.durationSec, attitude: call.attitude, result: call.resultLabel } }, stage);
    const steps = [
      { label: `外呼 ${call.to}（${call.contact}）`, status: 'done' },
      { label: `AI 按${callKind === 'letter' ? '律师函送达' : '首轮提醒'}话术沟通，通话 ${call.durationSec} 秒`, status: 'done' },
      { label: `录音 ${call.recordingFile} 自动存档`, status: 'done' },
      { label: '转写文本与通话记录写入证据链', status: 'done' },
    ];
    const summary = `AI 外呼已完成：已接通 **${call.contact}**（${call.to}），通话 ${call.durationSec} 秒，录音编号 ${call.recordingNo}。\n\n通话结果：${call.resultLabel}。录音与转写文本已写入证据链（含哈希存证）。`;
    const cards = [
      stepsCard('AI 外呼执行过程', steps),
      docCard(doc, { summary: '外呼录音转写文本', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      actionsCard('后续动作', [
        { label: '7 天无回应 · 升级律师函', action: 'collection_escalate', taskId },
        { label: '定制电话谈判大纲', action: 'negotiation_from_task', taskId },
        { label: 'AI 线上立案', action: 'filing_from_task', taskId },
      ]),
    ];
    return push(summary + `\n\n本次外呼已扣减额度：${quota.quotaNote(q)}。`, cards, { taskId });
  }

  if (kind === 'collection_escalate') {
    const taskId = body.taskId || '';
    const facts = taskFacts(user.id, taskId);
    if (!facts) return { error: '催款任务不存在，请先完成欠款信息确认' };
    const text = legal.genLawyerLetter(facts, { firm: body.firm || '北京京诚律师事务所', lawyer: body.lawyer || '周明远 律师' });
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '律师函', title: `律师函 · ${facts.debtor}`, content: text });
    advanceFlow(taskId, 'lawyer_letter_ready', { lawyerDocId: doc.id }, 'lawyer_letter_ready');
    const summary = `已按阶梯式催款流程升级至**律师函阶段**：根据此前确认的欠款事实（本金 ${legal.fmtMoney(facts.unpaid)} 元${facts.overdueDays ? `，逾期 ${facts.overdueDays} 天` : ''}）生成《律师函》草稿。\n\n下一步请执行电子签章（消耗 1 次盖章律师函额度），再通过邮件 / EMS 送达并留存送达凭证；仍无果的转 AI 线上立案。`;
    const cards = [
      docCard(doc, { summary: '律师函草稿（待合作律所审核并电子签章）', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      stepsCard('阶梯式催款进度', collectionSteps('lawyer_letter_ready')),
      actionsCard('下一步', [
        { label: '模拟律所电子签章', action: 'doc_seal', docId: doc.id, taskId },
        { label: '发送律师函', action: 'collection_send', docId: doc.id, to: facts.email || 'legal@debtor-demo.com', taskId },
        { label: 'AI 外呼告知律师函已送达', action: 'collection_call', taskId, callKind: 'letter' },
        { label: '转 AI 线上立案', action: 'filing_from_task', taskId },
      ]),
      noteCard('合规提示：律师函须由合作律师事务所及执业律师审核署名并加盖律所印章；AI 生成内容仅供参考，不构成正式法律意见。'),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'collection_send') {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').get(body.docId, user.id);
    if (!doc) return { error: '文书不存在' };
    const to = body.to || 'legal@debtor-demo.com';
    db.prepare('UPDATE documents SET sent_to = ?, sent_at = ? WHERE id = ?').run(to, now(), doc.id);
    addEvidence(user.id, { taskId: body.taskId || doc.task_id, name: `${doc.title} 发送记录`, kind: '送达记录', source: '邮件（演示环境）', content: `${doc.title}\n收件人：${to}\n发送时间：${now()}\n正文哈希：${sha256(doc.content)}` });
    if (body.taskId) {
      const stage = doc.doc_type === '律师函' ? 'lawyer_letter_sent' : 'letter_sent';
      advanceFlow(body.taskId, stage, { sentTo: to, sentAt: now(), sentDocId: doc.id }, stage);
    }
    const fresh = db.prepare('SELECT * FROM documents WHERE id = ?').get(doc.id);
    const text = `《${doc.title}》已发送至 **${to}**（演示环境为模拟发送，生产环境接入企业邮箱/邮件推送服务）。发送记录与文书哈希已写入证据链。\n\n建议 3 个工作日后跟进；如对方仍未付款，可升级为盖章版律师函或发起线上立案。`;
    const cards = [
      docCard(fresh, { summary: `已发送至 ${to}`, actions: [{ label: '预览', action: 'preview_doc', docId: fresh.id }, { label: '下载 Word', action: 'download_doc', docId: fresh.id }] }),
      actionsCard('后续跟进', [
        { label: 'AI 外呼提醒（模拟）', action: 'collection_call', taskId: body.taskId || '', callKind: doc.doc_type === '律师函' ? 'letter' : 'reminder' },
        { label: '7 天无回应 · 升级律师函', action: 'collection_escalate', taskId: body.taskId || '' },
        { label: '电话谈判', action: 'negotiation_from_task', taskId: body.taskId || '' },
        { label: 'AI 线上立案', action: 'filing_from_task', taskId: body.taskId || '' },
      ]),
    ];
    return push(text, cards, { taskId: body.taskId || '' });
  }

  if (kind === 'lawyer_letter' || kind === 'lawyer_letter_create') {
    let facts;
    let taskId = body.taskId || '';
    if (kind === 'lawyer_letter_create') {
      facts = legal.collectionFacts('', [], {
        creditor: body.creditor, debtor: body.debtor, total: Number(body.amount), paid: 0, dueDate: body.dueDate, account: '中国工商银行北京中关村支行 0200 0012 0920 0000 888',
      });
      if (!taskId) taskId = createTask(user.id, conv ? conv.id : null, 'lawyer_letter', `律师函 · ${facts.debtor}`, facts);
      updateTask(taskId, facts, 'lawyer_letter_ready');
    } else {
      const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(taskId, user.id);
      if (!t) return { error: '任务不存在' };
      facts = parseJson(t.data, {});
      if (!facts.unpaid && facts.total) facts.unpaid = Math.max(0, facts.total - (facts.paid || 0));
      facts.interest = facts.interest || 0;
    }
    const text = legal.genLawyerLetter(facts, { firm: body.firm || '北京京诚律师事务所', lawyer: body.lawyer || '周明远 律师' });
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '律师函', title: `律师函 · ${facts.debtor}`, content: text });
    const summary = `已生成《律师函》（合作律所：${body.firm || '北京京诚律师事务所'}，经办律师：${body.lawyer || '周明远 律师'}）。\n\n请先由律师审核事实与诉求，再执行电子签章。系统仅为辅助起草工具，律师函须由合作律所审核署名并盖章后发出。`;
    const cards = [
      docCard(doc, { summary: '律师函草稿（待律所审核盖章）', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      actionsCard('下一步', [
        { label: '模拟律所电子签章', action: 'doc_seal', docId: doc.id, taskId },
        { label: '发送律师函', action: 'collection_send', docId: doc.id, to: (facts.email || 'legal@debtor-demo.com'), taskId },
      ]),
      noteCard('合规提示：律师函应由合作律师事务所及执业律师审核署名并加盖律所印章；AI 生成内容仅供参考，不构成正式法律意见。'),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'doc_seal') {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').get(body.docId, user.id);
    if (!doc) return { error: '文书不存在' };
    if (!doc.sealed) {
      const q = quota.consume(user, 'seal');
      if (!q.ok) return { error: q.error };
    }
    db.prepare('UPDATE documents SET sealed = 1 WHERE id = ?').run(doc.id);
    addEvidence(user.id, { taskId: body.taskId || doc.task_id, name: `${doc.title}（盖章版）`, kind: '盖章文书', source: '合作律所电子签章（演示）', content: doc.content });
    const fresh = db.prepare('SELECT * FROM documents WHERE id = ?').get(doc.id);
    if (body.taskId) {
      const stage = fresh.doc_type === '律师函' ? 'lawyer_letter_sent' : 'letter_sent';
      advanceFlow(body.taskId, stage, { sealedAt: now(), sealedDocId: fresh.id }, stage);
    }
    const sealQuota = quota.peek(user, 'seal');
    const cards = [
      docCard(fresh, { summary: `已加盖合作律所电子印章（演示） · 盖章律师函额度：${sealQuota.used}/${sealQuota.limit}`, actions: [{ label: '预览', action: 'preview_doc', docId: fresh.id }, { label: '下载盖章版 Word', action: 'download_doc', docId: fresh.id }] }),
      actionsCard('下一步', [
        { label: '发送律师函', action: 'collection_send', docId: fresh.id, to: 'legal@debtor-demo.com', taskId: body.taskId || '' },
        { label: 'AI 外呼告知律师函已送达', action: 'collection_call', taskId: body.taskId || '', callKind: 'letter' },
        { label: '电话谈判', action: 'negotiation_from_task', taskId: body.taskId || '' },
        { label: 'AI 线上立案', action: 'filing_from_task', taskId: body.taskId || '' },
      ]),
    ];
    return push(`已完成电子签章（演示环境模拟合作律所签章），盖章版文件已生成并写入证据链。\n\n套餐额度：${quota.quotaNote(sealQuota)}。`, cards, { taskId: body.taskId || '' });
  }

  if (kind === 'negotiation_from_task') {
    const taskId = body.taskId || '';
    const t = getTaskData(user.id, taskId);
    const d = t ? t.data : {};
    const resp = buildNegotiationForm(user, conv || { id: '' }, '', {
      debtor: d.debtor || '', amount: d.unpaid || d.total || 0, dueDate: d.dueDate || '', email: d.email || '',
      counterpartyName: d.counterpartyName || '', phone: d.phone || '', taskId,
      attitude: d.attitude || '尚未沟通', goal: d.goal || '', bottomLine: d.bottomLine || '', concession: d.concession || '',
    });
    return push(resp.text, resp.cards, { taskId });
  }

  if (kind === 'negotiation_strategy') {
    const taskId = body.taskId || '';
    const prev = getTaskData(user.id, taskId);
    const base = prev ? prev.data : {};
    const amountVal = Number(context.amount || 0);
    const data = {
      scenario: body.scenario || base.scenario || '货款催收',
      counterpartyName: String(context.counterpartyName || '').trim(),
      counterpartyTitle: body.counterpartyTitle || base.counterpartyTitle || '负责人',
      phone: String(context.phone || '').trim(),
      amount: amountVal, unpaid: amountVal,
      total: base.total || amountVal, paid: base.paid || 0,
      debtor: base.debtor || body.counterpartyName || '',
      contractNo: base.contractNo || '', dueDate: base.dueDate || '', overdueDays: base.overdueDays || 0,
      attitude: body.attitude || base.attitude || '尚未沟通',
      goal: body.goal || base.goal || '7 日内取得明确还款承诺并书面确认',
      bottomLine: body.bottomLine || base.bottomLine || '不得口头无限期拖延；至少先付 30% 并书面确认余款期限，否则转律师函/诉讼',
      concession: body.concession || base.concession || '可减免 5% 违约金；可接受分 3 期，但须签署书面还款协议',
    };
    const err = playbook.negotiationValidate(data);
    if (err) return { error: err };
    const outline = playbook.negotiationOutline(data);
    let tid = taskId;
    if (!tid) tid = createTask(user.id, conv ? conv.id : null, 'negotiation', `电话谈判 · ${data.counterpartyName}`, data);
    const doc = draftDoc({ taskId: tid, convId: conv ? conv.id : null, docType: '谈判大纲', title: `电话谈判大纲 · ${data.counterpartyName}`, content: outline });
    advanceFlow(tid, 'negotiation_ready', Object.assign({}, data, { outlineDocId: doc.id }), 'negotiation_ready');
    const summary = `已通过“内容 + 联系方式”双重校验（联系人：**${data.counterpartyName}**，电话：**${data.phone}**），并生成《电话谈判大纲》：\n\n- 身份信息：我方 vs ${data.counterpartyName}（${data.counterpartyTitle}）\n- 事实陈述：尚欠本金 ${legal.fmtMoney(data.unpaid)} 元${data.overdueDays ? `，逾期 ${data.overdueDays} 天` : ''}\n- 法律依据：《民法典》第 509 / 577 / 579 / 626 / 585 条等\n- 沟通诉求：${data.goal}\n- 协商底线：${data.bottomLine}\n\n请确认大纲内容，确认后即可发起 AI 外呼（按大纲结构化参数拨打、全程录音、支持重复拨打策略）。`;
    const cards = [
      docCard(doc, { summary: '含身份信息、事实陈述、法律依据、沟通诉求、协商底线与外呼参数', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      actionsCard('确认大纲并外呼', [
        { label: '确认大纲 · 发起 AI 外呼（1 次）', action: 'negotiation_call', taskId: tid, retry: 1 },
        { label: '重复拨打策略 · 最多 3 次', action: 'negotiation_call', taskId: tid, retry: 3 },
        { label: '修改信息重新生成大纲', action: 'negotiation_from_task', taskId: tid },
        { label: '转 AI 线上立案', action: 'filing_from_task', taskId: tid },
      ]),
      noteCard('合规提示：外呼前请确认对方联系方式来源合法；通话开始时由 AI 告知全程录音；禁止在非合理时段高频拨打或向无关第三人透露债务信息。'),
    ];
    return push(summary, cards, { taskId: tid });
  }

  if (kind === 'negotiation_call') {
    const taskId = body.taskId || '';
    const t = getTaskData(user.id, taskId);
    if (!t) return { error: '谈判任务不存在，请先生成谈判大纲' };
    const data = t.data;
    const err = playbook.negotiationValidate(data);
    if (err) return { error: err };
    const q = quota.consume(user, 'call');
    if (!q.ok) return { error: q.error };
    const retry = Math.max(1, Number(body.retry) || 1);
    const call = playbook.simulateCall({ kind: 'negotiation', data, attitude: body.attitude || data.attitude, retry });
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '外呼录音转写', title: `AI 外呼记录（谈判） · ${call.callId}`, content: callTranscriptDoc(call, data) });
    addEvidence(user.id, { taskId, name: `谈判通话录音 ${call.recordingNo}（${call.recordingFile}）`, kind: '通话录音', source: 'AI 外呼系统（演示）', content: call.transcript });
    const calls = (Array.isArray(data.calls) ? data.calls : []).concat([{ callId: call.callId, recordingNo: call.recordingNo, recordingFile: call.recordingFile, durationSec: call.durationSec, attitude: call.attitude, result: call.resultLabel, retry, at: call.startedAt }]);
    advanceFlow(taskId, 'negotiation_called', { calls, lastCall: calls[calls.length - 1], transcript: call.transcript }, 'negotiation_called');
    const steps = [
      { label: `读取谈判大纲结构化参数并校验（${data.counterpartyName} / ${data.phone}）`, status: 'done' },
      { label: `发起 AI 外呼（第 ${retry} 次${retry > 1 ? '，重复拨打策略' : ''}），接通 ${call.contact}`, status: 'done' },
      { label: `AI 按大纲标准化沟通，通话 ${call.durationSec} 秒`, status: 'done' },
      { label: `全程录音 ${call.recordingFile}，自动存档并写入证据链`, status: 'done' },
    ];
    const summary = `已按《谈判大纲》发起 AI 外呼（第 ${retry} 次）：接通 **${call.contact}**（${call.to}），通话 ${call.durationSec} 秒，录音编号 ${call.recordingNo}（${call.recordingFile}）。\n\n通话结果：${call.resultLabel}。\n\n下一步可对本次通话生成《沟通纪要》并获取后续行动建议（拒绝沟通 → 律师函；达成共识 → 书面协议）。\n\n本次外呼已扣减额度：${quota.quotaNote(q)}。`;
    const cards = [
      stepsCard('外呼执行过程', steps),
      docCard(doc, { summary: '按大纲参数外呼的通话转写文本', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      actionsCard('下一步', [
        { label: '分析通话 · 生成沟通纪要', action: 'negotiation_analyze', taskId },
        { label: '再次拨打', action: 'negotiation_call', taskId, retry: Math.min(3, retry + 1) },
        { label: '生成律师函', action: 'lawyer_letter', taskId },
        { label: 'AI 线上立案', action: 'filing_from_task', taskId },
      ]),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'negotiation_analyze') {
    const taskId = body.taskId || '';
    const t = getTaskData(user.id, taskId);
    const transcript = String(body.transcript || (t && t.data.transcript) || '').trim();
    if (!transcript) return { error: '请填写通话转写文本，或先完成一次 AI 外呼' };
    const res = legal.analyzeTranscript(transcript);
    const tid = taskId || createTask(user.id, conv ? conv.id : null, 'negotiation', '电话谈判 · 通话分析', {});
    const doc = draftDoc({ taskId: tid, convId: conv ? conv.id : null, docType: '通话纪要', title: '通话纪要（谈判沟通）', content: res.minutes });
    addEvidence(user.id, { taskId: tid, name: '通话录音转写与纪要', kind: '通话记录', source: 'AI 外呼 / 用户上传转写', content: transcript + '\n---\n' + res.minutes });
    advanceFlow(tid, 'negotiation_done', { transcript, minutes: res.minutes }, 'negotiation_done');
    const summary = `已完成通话分析并生成《通话纪要》，转写文本与纪要已写入证据链（含哈希存证）。\n\n关键要点：${res.points.join('；')}\n\n后续行动建议：${res.negative ? '对方明确拒绝沟通 → 建议立即生成盖章版律师函并评估线上立案' : res.positive ? '对方表达协商意愿 → 建议生成书面《还款协议》并请对方 24 小时内确认' : '未获明确承诺 → 建议 48 小时后再次外呼并准备律师函'}。`;
    const buttons = [];
    if (!res.negative) buttons.push({ label: '达成共识 · 生成书面还款协议', action: 'negotiation_agreement', taskId: tid });
    buttons.push({ label: '对方拒绝 · 生成律师函', action: 'collection_escalate', taskId: tid });
    buttons.push({ label: 'AI 线上立案', action: 'filing_from_task', taskId: tid });
    const cards = [
      docCard(doc, { summary: '通话摘要、承诺事项、情绪与风险标签、后续行动建议', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      actionsCard('下一步', buttons),
    ];
    return push(summary, cards, { taskId: tid });
  }

  if (kind === 'negotiation_agreement') {
    const taskId = body.taskId || '';
    const t = getTaskData(user.id, taskId);
    if (!t) return { error: '谈判任务不存在' };
    const d = t.data;
    const bd = playbook.interestBreakdown(d);
    const content = playbook.genAgreement(Object.assign({}, d, { unpaid: d.unpaid || d.amount || 0, waiver: bd.waiver, overdueDays: bd.days }));
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '还款协议', title: `还款协议 · ${d.debtor || d.counterpartyName || '对方'}`, content });
    addEvidence(user.id, { taskId, name: '还款协议（电话谈判达成共识）', kind: '协议', source: '电话谈判', content });
    advanceFlow(taskId, 'agreement', { agreementDocId: doc.id }, 'agreement');
    const summary = `已根据电话谈判结果生成书面《还款协议》：确认欠款本金 ${legal.fmtMoney(d.unpaid || d.amount || 0)} 元，约定首期与余款支付期限、减免条件（逾期则减免失效）及违约责任。\n\n请将协议发送对方签署；对方签署后本债权即进入按约履行阶段，如任一期逾期可立即主张全部剩余款项并起诉。`;
    const cards = [
      docCard(doc, { summary: '达成共识后的书面还款协议（含违约加速到期条款）', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      actionsCard('下一步', [
        { label: '发送协议给对方确认', action: 'collection_send', docId: doc.id, to: d.email || 'legal@debtor-demo.com', taskId },
        { label: '协议逾期 · 生成律师函', action: 'collection_escalate', taskId },
        { label: 'AI 线上立案', action: 'filing_from_task', taskId },
      ]),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'filing_create') {
    const data = {
      plaintiff: body.plaintiff, defendant: body.defendant, cause: body.cause, amount: Number(body.amount || 0),
      court: body.court, dueDate: body.dueDate, facts: body.facts,
    };
    const q = quota.consume(user, 'complaint');
    if (!q.ok) return { error: q.error };
    const interest = data.dueDate ? Math.max(0, Math.round(data.amount * legal.LPR / 365 * Math.max(0, Math.floor((Date.now() - new Date(data.dueDate + 'T00:00:00').getTime()) / 86400000)) * 100) / 100) : 0;
    data.interest = interest;
    const complaint = legal.genComplaint(data);
    const evidenceList = legal.genEvidenceList({ plaintiff: data.plaintiff });
    let taskId = body.taskId || '';
    if (!taskId) taskId = createTask(user.id, conv ? conv.id : null, 'filing', `线上立案 · ${data.defendant}`, data);
    else updateTask(taskId, data, 'filing_materials_ready');
    const doc1 = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '起诉状', title: '民事起诉状', content: complaint });
    const doc2 = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '证据目录', title: '证据目录及证据清单', content: evidenceList });
    const filingId = uid('fil_');
    db.prepare('INSERT INTO filings (id, user_id, task_id, conv_id, court, cause, plaintiff, defendant, amount, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      filingId, user.id, taskId, conv ? conv.id : null, data.court, data.cause, data.plaintiff, data.defendant, data.amount, '待确认提交', JSON.stringify(data), now(), now());
    const checks = [
      { ok: !!data.plaintiff, text: '原告主体信息已填写' },
      { ok: !!data.defendant, text: '被告主体信息已填写' },
      { ok: data.amount > 0, text: `诉讼标的额：${legal.fmtMoney(data.amount)} 元` },
      { ok: !!data.court, text: `管辖法院：${data.court}` },
      { ok: true, text: '起诉状、证据目录已生成，签章版 PDF 需上传' },
    ];
    const summary = `已完成立案材料生成与预审校验：\n\n${checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.text}`).join('\n')}\n\n请核对起诉状与证据目录（证据目录已列明证明目的、关联性与页码），确认无误后点击“开始 AI 线上立案”。提交前需由您接管登录人民法院在线服务账号。\n\n> 套餐额度：${quota.quotaNote(q)}。`;
    const cards = [
      docCard(doc1, { summary: '民事起诉状', actions: [{ label: '预览', action: 'preview_doc', docId: doc1.id }, { label: '下载 Word', action: 'download_doc', docId: doc1.id }] }),
      docCard(doc2, { summary: '证据目录及证据清单', actions: [{ label: '预览', action: 'preview_doc', docId: doc2.id }, { label: '下载 Word', action: 'download_doc', docId: doc2.id }] }),
      actionsCard('预审通过，下一步', [
        { label: '开始 AI 线上立案（模拟提交）', action: 'filing_submit', filingId, taskId },
      ]),
      noteCard('合规提示：线上立案须由您本人完成实名认证与法院账号授权登录，验证码/人脸识别由您接管完成；提交前默认需要您确认，系统不会绕过法院安全机制。'),
    ];
    return push(summary, cards, { taskId, filingId });
  }

  if (kind === 'filing_submit') {
    const filing = db.prepare('SELECT * FROM filings WHERE id = ? AND user_id = ?').get(body.filingId, user.id);
    if (!filing) return { error: '立案申请不存在' };
    if (filing.status === '已提交') return { error: '该立案申请已提交，请勿重复提交' };
    const receipt = `RMFT${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, '0')}${String(new Date().getDate()).padStart(2, '0')}${Math.floor(1000 + Math.random() * 9000)}`;
    db.prepare('UPDATE filings SET status = ?, receipt_no = ?, updated_at = ? WHERE id = ?').run('已提交', receipt, now(), filing.id);
    const data = parseJson(filing.data, {});
    const receiptText = [
      `## 立案申请提交回执`,
      ``,
      `- 回执编号：${receipt}`,
      `- 提交平台：人民法院在线服务（演示环境模拟）`,
      `- 受理法院：${filing.court}`,
      `- 案由：${filing.cause}`,
      `- 原告：${filing.plaintiff}`,
      `- 被告：${filing.defendant}`,
      `- 诉讼标的额：${legal.fmtMoney(filing.amount)} 元`,
      `- 提交时间：${new Date().toLocaleString('zh-CN')}`,
      `- 当前状态：已提交，等待法院审核（通常 1–3 个工作日）`,
      ``,
      `后续请保持手机畅通，查收法院短信或登录人民法院在线服务查看审核结果；如收到补正通知，系统将生成补正任务。`,
    ].join('\n');
    const doc = draftDoc({ taskId: filing.task_id, convId: conv ? conv.id : null, docType: '立案回执', title: `立案回执 · ${receipt}`, content: receiptText });
    addEvidence(user.id, { taskId: filing.task_id, name: '立案提交回执', kind: '立案回执', source: '人民法院在线服务（演示）', content: receiptText });
    if (filing.task_id) updateTask(filing.task_id, { filingId: filing.id, receiptNo: receipt }, 'filed');
    const steps = [
      { label: '生成起诉状、证据目录', status: 'done' },
      { label: '材料预审校验', status: 'done' },
      { label: '用户授权并接管登录法院平台', status: 'done' },
      { label: '自动填写表单并上传材料', status: 'done' },
      { label: '提交立案申请并获取回执', status: 'done' },
    ];
    const summary = `立案申请已提交成功！回执编号：**${receipt}**。\n\n法院将在 1–3 个工作日内审核，审核结果会同步到“案件与文书”。`;
    const cards = [
      stepsCard('AI 线上立案执行过程', steps),
      docCard(doc, { summary: `回执编号 ${receipt}`, actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
    ];
    return push(summary, cards, { taskId: filing.task_id || '', filingId: filing.id });
  }

  if (kind === 'contract_review') {
    const text = String(body.contractText || '').trim();
    if (text.length < 20) return { error: '请粘贴完整的合同正文（至少 20 字）' };
    const stance = body.stance || '甲方';
    const focus = Array.isArray(body.focus) ? body.focus : (body.focus ? [body.focus] : []);
    const q = quota.consume(user, 'contract');
    if (!q.ok) return { error: q.error };
    const res = legal.contractReview(text, stance, focus);
    const taskId = createTask(user.id, conv ? conv.id : null, 'contract', '合同审查 · 在线文本', { stance, focus, score: res.score });
    const report = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '合同审查报告', title: '合同审查报告', content: res.report });
    const revised = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '修订版合同', title: '修订版合同（含修订说明）', content: res.revised });
    const summary = `已完成合同审查（立场：${stance}），风险评分 **${res.score}/100**，共识别 ${res.risks.length} 项风险/提示。\n\n已生成《合同审查报告》与《修订版合同》。\n\n> 套餐额度：${quota.quotaNote(q)}。如需针对某一条款进一步提问，可在下方「条款问答」中圈选条款提问。`;
    const cards = [
      docCard(report, { summary: '含风险清单、修改建议与法律依据', actions: [{ label: '预览', action: 'preview_doc', docId: report.id }, { label: '下载 Word', action: 'download_doc', docId: report.id }] }),
      docCard(revised, { summary: '原文 + AI 修订建议条款', actions: [{ label: '预览', action: 'preview_doc', docId: revised.id }, { label: '下载 Word', action: 'download_doc', docId: revised.id }] }),
      formCard('form_contract_qa', '合同条款问答（圈选条款提问）', '把想追问的合同条款粘贴到下方（相当于在修订版中圈选条款），输入问题，AI 将结合审查立场给出解读与修改建议。',
        [
          { name: 'clause', label: '选中条款原文', type: 'textarea', value: '', placeholder: '粘贴合同中的具体条款，如：甲方有权随时单方解除本合同……', required: true },
          { name: 'question', label: '您的问题', type: 'text', value: '', placeholder: '如：这一条对我方有什么风险？应该怎么改？', required: true },
          { name: 'stance', label: '审查立场', type: 'select', value: stance, options: ['甲方', '乙方', '中立'], required: true },
        ], '提问', 'contract_qa', { convId: conv ? conv.id : null, taskId }),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'contract_qa') {
    const clause = String(body.clause || '').trim();
    const question = String(body.question || '').trim();
    if (!clause) return { error: '请粘贴要提问的合同条款原文' };
    const stance = body.stance || '甲方';
    const answer = legal.contractClauseQA(clause, question, stance);
    let text = answer;
    if (LLM.enabled()) {
      const t0 = Date.now();
      const llm = await LLM.complete([
        { role: 'system', content: SYSTEM_PROMPT + '\n' + rules.promptFor('contract') },
        { role: 'user', content: `你是合同审查专家，审查立场：${stance}。请针对以下合同条款回答用户问题，给出条款解读、风险点、具体修改建议与法律依据，使用 Markdown：\n\n条款：${rules.mask(clause).slice(0, 1500)}\n\n问题：${question || '该条款有什么风险，应如何修改？'}` },
      ], { timeout: 25000 });
      if (llm) text = review(llm, answer, clause);
      logLlmCall(user.id, 'contract_qa', 'main', Date.now() - t0, !!llm, !llm);
    }
    const doc = draftDoc({ taskId: body.taskId || null, convId: conv ? conv.id : null, docType: '条款问答', title: '合同条款问答记录', content: `**选中条款**：${clause}\n\n**问题**：${question || '该条款有什么风险，应如何修改？'}\n\n---\n\n${text}` });
    const cards = [
      docCard(doc, { summary: '条款解读、风险识别与修改建议', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
    ];
    return push(text, cards, { taskId: body.taskId || '' });
  }

  if (kind === 'labor_calc') {
    const modeRaw = String(body.mode || 'N');
    const mode = modeRaw.includes('2N') ? '2N' : modeRaw.includes('N+1') ? 'N+1' : 'N';
    const r = legal.laborCalc(body.salary, body.years, mode);
    const compType = mode === '2N' ? '违法解除赔偿金（2N）' : mode === 'N+1' ? '经济补偿金及代通知金（N+1）' : '经济补偿金（N）';
    const arbitration = legal.genArbitration({
      name: body.name, company: body.company, salary: body.salary, compensation: r.amount, compType,
      reason: body.reason, startDate: `${new Date().getFullYear() - Math.max(1, Math.round(Number(body.years) || 1))}年`,
    });
    const taskId = createTask(user.id, conv ? conv.id : null, 'labor', `劳动用工 · ${body.name || '咨询' }`, { salary: body.salary, years: body.years, mode, amount: r.amount });
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '劳动仲裁申请书', title: '劳动仲裁申请书', content: arbitration });
    const summary = `### 补偿金测算结果\n\n- 月平均工资：${legal.fmtMoney(body.salary)} 元\n- 工作年限：${body.years} 年（折算补偿月数 N = ${r.n}）\n- 计算类型：${compType}\n- 计发基数：${legal.fmtMoney(r.base)} 元${mode !== '2N' && Number(body.salary) > 90000 ? '（已按当地社平工资三倍封顶示例处理）' : ''}\n- **应得金额：${legal.fmtMoney(r.amount)} 元**（${legal.toChineseAmount(r.amount)}）\n\n已为您生成《劳动仲裁申请书》草稿，请核对入职时间、工资标准与解除事实后使用。\n\n> 以上为示例计算，具体以当地上年度职工月平均工资、实际工资构成与裁审口径为准。`;
    const cards = [
      docCard(doc, { summary: '劳动仲裁申请书草稿', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      noteCard('提示：劳动争议申请仲裁的时效期间为一年，自当事人知道或者应当知道其权利被侵害之日起计算。'),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'expert_review') {
    const id = uid('exp_');
    db.prepare('INSERT INTO expert_reviews (id, user_id, question, status, created_at) VALUES (?,?,?,?,?)').run(id, user.id, body.question || '', 'pending', now());
    const msg = conv ? addMessage(conv.id, 'assistant', '已为您创建人工专家审核工单。我们将在 1 个工作日内安排 5 年以上法务/法律专家完成复核，并通过站内信/短信通知您查看审核意见。', { cards: [noteCard(`工单编号：${id}；当前状态：待分配专家；SLA：1 个工作日。`)] }) : null;
    return { message: msg, reviewId: id };
  }

  if (kind === 'filing_from_task') {
    const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(body.taskId, user.id);
    const d = t ? parseJson(t.data, {}) : {};
    const resp = buildFilingForm(user, conv || { id: '' }, '', {
      plaintiff: d.creditor || '智数科技有限公司', defendant: d.debtor || '', amount: d.unpaid || d.total || 0,
      dueDate: d.dueDate || '', facts: d.unpaid ? `被告向原告采购货物，尚欠货款 ${legal.fmtMoney(d.unpaid)} 元未付，经原告多次催告仍未履行。` : '', taskId: body.taskId || '',
    });
    return push(resp.text, resp.cards, { taskId: body.taskId || '' });
  }

  return { error: '未知动作：' + kind };
}

/* ---------------- 多 Agent 协作运行时 ---------------- */
const agents = require('./agents')({
  db, legal, now, uid, parseJson, LLM,
  buildCollectionResponse, buildContractResponse, buildLawyerLetterForm, buildFilingForm,
  buildNegotiationForm, buildLaborForm, buildConsultResponse, handleAction, actionContext, actionMessage,
});

/* ---------------- API v1（吾律式） ---------------- */
const v1 = require('./v1')({
  db, legal, buildDocx, extractDocxText, now, uid, sha256, parseJson, publicUser,
  createTask, updateTask, createDoc, addEvidence, addMessage, convMessages, ensureConversation,
  buildCollectionResponse, buildContractResponse, buildLawyerLetterForm, buildFilingForm,
  buildNegotiationForm, buildLaborForm, buildConsultResponse, UPLOAD_DIR,
  readJson, json, readBody, agents, quota,
});

/* ---------------- HTTP routing ---------------- */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const pathname = u.pathname;
    const method = req.method;

    if (pathname.startsWith('/api/v1/')) return v1.handle(req, res, { pathname, method, url: u });
    if (pathname.startsWith('/api/')) {
      /* ---------- auth ---------- */
      if (pathname === '/api/auth/send-code' && method === 'POST') {
        const b = await readJson(req);
        const phone = String(b.phone || '').trim();
        if (!/^1\d{10}$/.test(phone)) return json(res, 400, { error: '请输入正确的 11 位手机号' });
        return json(res, 200, { ok: true, code: '123456', message: '验证码已发送（演示环境固定为 123456）' });
      }
      if (pathname === '/api/auth/login' && method === 'POST') {
        const b = await readJson(req);
        const phone = String(b.phone || '').trim();
        const code = String(b.code || '').trim();
        if (!/^1\d{10}$/.test(phone)) return json(res, 400, { error: '请输入正确的 11 位手机号' });
        if (code !== '123456') return json(res, 400, { error: '验证码错误（演示环境请输入 123456）' });
        let user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
        if (!user) {
          const id = uid('usr_');
          db.prepare('INSERT INTO users (id, phone, name, created_at) VALUES (?,?,?,?)').run(id, phone, '用户' + phone.slice(-4), now());
          user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        }
        const token = crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)').run(token, user.id, now());
        return json(res, 200, { token, user: publicUser(user) });
      }
      if (pathname === '/api/plans' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM plans ORDER BY price ASC').all().map((p) => ({ ...p, features: parseJson(p.features, []) }));
        return json(res, 200, { plans: rows });
      }
      if (pathname === '/api/lawyers' && method === 'GET') {
        const region = u.searchParams.get('region') || '';
        const specialty = u.searchParams.get('specialty') || '';
        const years = u.searchParams.get('years') || '';
        let rows = db.prepare('SELECT * FROM lawyers ORDER BY years DESC').all().map((l) => ({ ...l, specialties: parseJson(l.specialties, []) }));
        if (region && region !== '全部地区') rows = rows.filter((l) => l.region === region);
        if (specialty && specialty !== '全部领域') rows = rows.filter((l) => l.specialties.includes(specialty));
        if (years && years !== '不限') {
          rows = rows.filter((l) => years === '5 年以下' ? l.years < 5 : years === '5–10 年' ? l.years >= 5 && l.years <= 10 : l.years > 10);
        }
        return json(res, 200, { lawyers: rows });
      }
      const lawyerM = pathname.match(/^\/api\/lawyers\/([\w]+)$/);
      if (lawyerM && method === 'GET') {
        const l = db.prepare('SELECT * FROM lawyers WHERE id = ?').get(lawyerM[1]);
        if (!l) return json(res, 404, { error: '律师不存在' });
        return json(res, 200, { lawyer: { ...l, specialties: parseJson(l.specialties, []) } });
      }
      const shareM = pathname.match(/^\/api\/shares\/([\w]+)$/);
      if (shareM && method === 'GET') {
        const s = db.prepare('SELECT * FROM shares WHERE id = ?').get(shareM[1]);
        if (!s) return json(res, 404, { error: '分享不存在' });
        return json(res, 200, { share: { id: s.id, title: rules.mask(s.title), payload: rules.maskPayload(parseJson(s.payload, {})), createdAt: s.created_at } });
      }

      /* ---------- auth required ---------- */
      const user = getUser(req);
      if (!user) return json(res, 401, { error: '请先登录' });

      if (pathname === '/api/auth/me' && method === 'GET') return json(res, 200, { user: publicUser(user) });
      if (pathname === '/api/me' && method === 'PUT') {
        const b = await readJson(req);
        db.prepare('UPDATE users SET name = COALESCE(?, name), profession = COALESCE(?, profession), city = COALESCE(?, city), age_range = COALESCE(?, age_range), needs = COALESCE(?, needs) WHERE id = ?')
          .run(b.name == null ? null : b.name, b.profession == null ? null : b.profession, b.city == null ? null : b.city, b.ageRange == null ? null : b.ageRange, b.needs == null ? null : b.needs, user.id);
        return json(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) });
      }

      /* ---------- files ---------- */
      if (pathname === '/api/files' && method === 'POST') {
        const b = await readJson(req);
        const name = String(b.name || '未命名文件').slice(0, 120);
        const mime = String(b.mime || '');
        const buf = Buffer.from(String(b.dataBase64 || ''), 'base64');
        if (!buf.length) return json(res, 400, { error: '文件内容为空' });
        if (buf.length > 20 * 1024 * 1024) return json(res, 400, { error: '单个文件不能超过 20MB（演示环境限制）' });
        const id = uid('file_');
        const ext = path.extname(name).toLowerCase().slice(0, 10);
        const fp = path.join(UPLOAD_DIR, id + ext);
        fs.writeFileSync(fp, buf);
        let text = '';
        if (ext === '.docx') text = extractDocxText(buf);
        else if (['.txt', '.md', '.markdown', '.json', '.csv', '.html', '.htm'].includes(ext)) text = buf.toString('utf8').slice(0, 200000);
        else if (ext === '.pdf') text = ''; // PDF 文本解析需接入 OCR/文档解析服务
        db.prepare('INSERT INTO files (id, user_id, name, mime, size, text, path, created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, user.id, name, mime, buf.length, text, fp, now());
        return json(res, 200, { file: { id, name, size: buf.length, mime, hasText: text.length > 0, textPreview: text.slice(0, 200) } });
      }
      if (pathname === '/api/files' && method === 'GET') {
        const rows = db.prepare('SELECT id, name, mime, size, created_at FROM files WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
        return json(res, 200, { files: rows });
      }
      const fileM = pathname.match(/^\/api\/files\/([\w]+)(\/download)?$/);
      if (fileM && method === 'GET') {
        const f = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(fileM[1], user.id);
        if (!f) return json(res, 404, { error: '文件不存在' });
        if (fileM[2]) {
          const data = fs.existsSync(f.path) ? fs.readFileSync(f.path) : Buffer.from('');
          res.writeHead(200, { 'Content-Type': f.mime || 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` });
          return res.end(data);
        }
        return json(res, 200, { file: { id: f.id, name: f.name, size: f.size, mime: f.mime, text: f.text, createdAt: f.created_at } });
      }

      /* ---------- knowledge base ---------- */
      if (pathname === '/api/kb' && method === 'GET') {
        const rows = db.prepare('SELECT k.*, f.size AS file_size FROM kb_items k LEFT JOIN files f ON f.id = k.file_id WHERE k.user_id = ? ORDER BY k.kind DESC, k.created_at DESC').all(user.id);
        return json(res, 200, { items: rows });
      }
      if (pathname === '/api/kb/folder' && method === 'POST') {
        const b = await readJson(req);
        const id = uid('kb_');
        db.prepare('INSERT INTO kb_items (id, user_id, parent_id, kind, name, created_at) VALUES (?,?,?,?,?,?)').run(id, user.id, b.parentId || null, 'folder', String(b.name || '新建文件夹').slice(0, 60), now());
        return json(res, 200, { item: db.prepare('SELECT * FROM kb_items WHERE id = ?').get(id) });
      }
      if (pathname === '/api/kb/attach' && method === 'POST') {
        const b = await readJson(req);
        let f = b.fileId ? db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(b.fileId, user.id) : null;
        if (!f && b.content) {
          const fid = uid('file_');
          const text = String(b.content).slice(0, 200000);
          db.prepare('INSERT INTO files (id, user_id, name, mime, size, text, path, created_at) VALUES (?,?,?,?,?,?,?,?)').run(fid, user.id, String(b.name || '知识库文本').slice(0, 120), 'text/plain', Buffer.byteLength(text), text, '', now());
          f = db.prepare('SELECT * FROM files WHERE id = ?').get(fid);
        }
        if (!f) return json(res, 404, { error: '文件不存在' });
        const id = uid('kb_');
        db.prepare('INSERT INTO kb_items (id, user_id, parent_id, kind, name, file_id, created_at) VALUES (?,?,?,?,?,?,?)').run(id, user.id, b.parentId || null, 'file', f.name, f.id, now());
        return json(res, 200, { item: db.prepare('SELECT * FROM kb_items WHERE id = ?').get(id) });
      }
      const kbM = pathname.match(/^\/api\/kb\/([\w]+)$/);
      if (kbM && method === 'DELETE') {
        db.prepare('DELETE FROM kb_items WHERE id = ? AND user_id = ?').run(kbM[1], user.id);
        return json(res, 200, { ok: true });
      }
      if (kbM && method === 'PATCH') {
        const b = await readJson(req);
        db.prepare('UPDATE kb_items SET name = COALESCE(?, name) WHERE id = ? AND user_id = ?').run(b.name || null, kbM[1], user.id);
        return json(res, 200, { ok: true });
      }

      /* ---------- conversations ---------- */
      if (pathname === '/api/conversations' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100').all(user.id);
        return json(res, 200, { conversations: rows });
      }
      if (pathname === '/api/conversations' && method === 'POST') {
        const b = await readJson(req);
        const conv = ensureConversation(user.id, null, b.title || '新对话');
        return json(res, 200, { conversation: conv });
      }
      const convM = pathname.match(/^\/api\/conversations\/([\w]+)$/);
      if (convM && method === 'GET') {
        const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convM[1], user.id);
        if (!c) return json(res, 404, { error: '会话不存在' });
        return json(res, 200, { conversation: c, messages: convMessages(c.id) });
      }
      if (convM && method === 'DELETE') {
        db.prepare('DELETE FROM messages WHERE conv_id = ?').run(convM[1]);
        db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?').run(convM[1], user.id);
        return json(res, 200, { ok: true });
      }
      if (convM && method === 'PATCH') {
        const b = await readJson(req);
        db.prepare('UPDATE conversations SET title = COALESCE(?, title) WHERE id = ? AND user_id = ?').run(b.title || null, convM[1], user.id);
        return json(res, 200, { ok: true });
      }

      /* ---------- chat SSE ---------- */
      const msgM = pathname.match(/^\/api\/conversations\/([\w]+)\/messages$/);
      if (msgM && method === 'POST') {
        const b = await readJson(req);
        const content = String(b.content || '').trim();
        const fileIds = Array.isArray(b.fileIds) ? b.fileIds : [];
        const kbIds = Array.isArray(b.kbIds) ? b.kbIds : [];
        if (!content && !fileIds.length && !kbIds.length) return json(res, 400, { error: '请输入问题或上传材料' });
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(msgM[1], user.id);
        if (!conv) return json(res, 404, { error: '会话不存在' });
        const files = fileIds.map((id) => db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, user.id)).filter(Boolean);
        for (const kid of kbIds) {
          const k = db.prepare('SELECT * FROM kb_items WHERE id = ? AND user_id = ?').get(kid, user.id);
          if (k && k.file_id) { const f = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(k.file_id, user.id); if (f) files.push(f); }
        }
        if (conv.title === '新对话') {
          const t = (content || (files[0] && files[0].name) || '新对话').replace(/\s+/g, ' ').slice(0, 24);
          db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(t, conv.id);
        }
        addMessage(conv.id, 'user', content || `已上传 ${files.length} 个文件`, { fileNames: files.map((f) => f.name), fileIds: files.map((f) => f.id) });

        // SSE
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        const send = (event, data) => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        send('meta', { conversationId: conv.id, title: db.prepare('SELECT title FROM conversations WHERE id = ?').get(conv.id).title });

        let resp;
        try {
          resp = await agents.runMessage({ user, conv, content, files, options: b.options || {} });
        } catch (err) {
          resp = { intent: 'consult', text: '抱歉，处理过程中出现异常：' + (err && err.message ? err.message : '未知错误') + '。请稍后重试。', cards: [] };
        }
        send('intent', { intent: resp.intent });
        const chunks = resp.text.match(/[\s\S]{1,18}/g) || [resp.text];
        for (const c of chunks) { send('delta', { text: c }); await sleep(14); }
        for (const card of resp.cards || []) { send('card', { card }); await sleep(60); }
        const meta = { intent: resp.intent, trace: resp.trace || [], manualReview: !!resp.manualReview, cards: resp.cards || [], taskId: resp.taskId || null, filingId: resp.filingId || null, options: b.options || {} };
        const saved = addMessage(conv.id, 'assistant', resp.text, meta);
        send('done', { messageId: saved.id, conversationId: conv.id, title: db.prepare('SELECT title FROM conversations WHERE id = ?').get(conv.id).title });
        return res.end();
      }

      /* ---------- actions ---------- */
      const actM = pathname.match(/^\/api\/actions\/([\w]+)$/);
      if (actM && method === 'POST') {
        const b = await readJson(req);
        try {
          const out = await agents.runAction(actM[1], user, b);
          if (out && out.error) return json(res, 400, out);
          return json(res, 200, out);
        } catch (err) {
          return json(res, 500, { error: err && err.message ? err.message : '操作失败' });
        }
      }

      /* ---------- documents / tasks / evidence / filings ---------- */
      if (pathname === '/api/documents' && method === 'GET') {
        const rows = db.prepare('SELECT id, task_id, doc_type, title, sealed, sent_to, sent_at, created_at FROM documents WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id);
        return json(res, 200, { documents: rows });
      }
      const docM = pathname.match(/^\/api\/documents\/([\w]+)(\/docx)?$/);
      if (docM && method === 'GET') {
        const d = db.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').get(docM[1], user.id);
        if (!d) return json(res, 404, { error: '文书不存在' });
        if (docM[2]) {
          const buf = buildDocx(rules.mask(d.title), rules.safeText(d.content));
          res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.title + '.docx')}`, 'Content-Length': buf.length });
          return res.end(buf);
        }
        return json(res, 200, { document: d });
      }
      if (pathname === '/api/tasks' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id).map((t) => ({ ...t, data: parseJson(t.data, {}) }));
        return json(res, 200, { tasks: rows });
      }
      if (pathname === '/api/filings' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM filings WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id).map((f) => ({ ...f, data: parseJson(f.data, {}) }));
        return json(res, 200, { filings: rows });
      }
      if (pathname === '/api/evidence' && method === 'GET') {
        const rows = db.prepare('SELECT id, task_id, name, kind, source, hash, created_at FROM evidence WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').all(user.id);
        return json(res, 200, { evidence: rows });
      }

      /* ---------- member / payment ---------- */
      if (pathname === '/api/orders' && method === 'POST') {
        const b = await readJson(req);
        const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(b.planId);
        if (!plan) return json(res, 404, { error: '套餐不存在' });
        const id = uid('ord_');
        db.prepare('INSERT INTO orders (id, user_id, plan_id, subject, amount, channel, status, created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, user.id, plan.id, `购买${plan.name}（${plan.period}）`, plan.price, b.channel || 'wechat', 'pending', now());
        return json(res, 200, { order: db.prepare('SELECT * FROM orders WHERE id = ?').get(id), plan });
      }
      const payM = pathname.match(/^\/api\/orders\/([\w]+)\/pay$/);
      if (payM && method === 'POST') {
        const issue = rules.confirmationIssue('pay', (await readJson(req))?.confirmed);
        if (issue) return json(res, 400, { error: issue });
        const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(payM[1], user.id);
        if (!o) return json(res, 404, { error: '订单不存在' });
        if (o.status === 'paid') return json(res, 200, { order: o, user: publicUser(user), already: true });
        db.prepare('UPDATE orders SET status = ?, paid_at = ? WHERE id = ?').run('paid', now(), o.id);
        const plan = o.plan_id ? db.prepare('SELECT * FROM plans WHERE id = ?').get(o.plan_id) : null;
        if (plan) {
          const exp = new Date(); exp.setMonth(exp.getMonth() + (plan.period === '年' ? 12 : 1));
          db.prepare('UPDATE users SET plan_code = ?, plan_expire = ? WHERE id = ?').run(plan.code, exp.toISOString().slice(0, 10), user.id);
        }
        return json(res, 200, { order: db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id), user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) });
      }
      if (pathname === '/api/orders' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
        return json(res, 200, { orders: rows });
      }

      /* ---------- lawyer consultation ---------- */
      if (pathname === '/api/consultations' && method === 'POST') {
        const b = await readJson(req);
        const lawyer = db.prepare('SELECT * FROM lawyers WHERE id = ?').get(b.lawyerId);
        if (!lawyer) return json(res, 404, { error: '律师不存在' });
        const question = String(b.question || '').trim();
        if (question.length < 10) return json(res, 400, { error: '请至少填写 10 个字的咨询问题' });
        if (!/^1\d{10}$/.test(String(b.phone || ''))) return json(res, 400, { error: '请填写正确的 11 位联系电话' });
        const cid = uid('cons_');
        const oid = uid('ord_');
        const minutes = Number(b.minutes || 30);
        const amount = Math.round(Number(lawyer.price || 0) * Math.max(1, minutes / 30) * 100) / 100;
        db.prepare('INSERT INTO orders (id, user_id, plan_id, subject, amount, channel, status, created_at) VALUES (?,?,?,?,?,?,?,?)').run(oid, user.id, null, `律师电话咨询 · ${lawyer.name}（${minutes}分钟）`, amount, b.channel || 'wechat', 'pending', now());
        db.prepare('INSERT INTO consultations (id, user_id, lawyer_id, phone, question, region, need_type, minutes, status, order_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(cid, user.id, lawyer.id, b.phone, question, b.region || '', b.needType || '', minutes, 'pending_pay', oid, now());
        return json(res, 200, { consultation: db.prepare('SELECT * FROM consultations WHERE id = ?').get(cid), order: db.prepare('SELECT * FROM orders WHERE id = ?').get(oid), lawyer });
      }
      if (pathname === '/api/consultations' && method === 'GET') {
        const rows = db.prepare('SELECT c.*, l.name AS lawyer_name, l.firm AS lawyer_firm, l.price AS lawyer_price, o.amount AS order_amount FROM consultations c LEFT JOIN lawyers l ON l.id = c.lawyer_id LEFT JOIN orders o ON o.id = c.order_id WHERE c.user_id = ? ORDER BY c.created_at DESC').all(user.id);
        return json(res, 200, { consultations: rows });
      }
      const consPayM = pathname.match(/^\/api\/consultations\/([\w]+)\/pay$/);
      if (consPayM && method === 'POST') {
        const issue = rules.confirmationIssue('pay', (await readJson(req))?.confirmed);
        if (issue) return json(res, 400, { error: issue });
        const c = db.prepare('SELECT * FROM consultations WHERE id = ? AND user_id = ?').get(consPayM[1], user.id);
        if (!c) return json(res, 404, { error: '预约不存在' });
        if (c.order_id) db.prepare('UPDATE orders SET status = ?, paid_at = ? WHERE id = ? AND status != ?').run('paid', now(), c.order_id, 'paid');
        db.prepare('UPDATE consultations SET status = ? WHERE id = ?').run('confirmed', c.id);
        return json(res, 200, { consultation: db.prepare('SELECT * FROM consultations WHERE id = ?').get(c.id) });
      }
      if (pathname === '/api/lawyer/leads' && method === 'GET') {
        const rows = db.prepare('SELECT c.*, u.phone AS user_phone, u.name AS user_name, l.name AS lawyer_name, l.firm AS lawyer_firm, o.amount AS order_amount, o.status AS order_status FROM consultations c LEFT JOIN users u ON u.id = c.user_id LEFT JOIN lawyers l ON l.id = c.lawyer_id LEFT JOIN orders o ON o.id = c.order_id ORDER BY c.created_at DESC LIMIT 100').all();
        return json(res, 200, { leads: rows });
      }

      /* ---------- shares / apikeys / stats ---------- */
      if (pathname === '/api/shares' && method === 'POST') {
        const b = await readJson(req);
        const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(b.convId, user.id);
        if (!c) return json(res, 404, { error: '会话不存在' });
        const id = uid('sh_');
        const msgs = convMessages(c.id).filter((m) => m.id !== b.excludeId);
        db.prepare('INSERT INTO shares (id, user_id, conv_id, title, payload, created_at) VALUES (?,?,?,?,?,?)').run(id, user.id, c.id, rules.mask(c.title), JSON.stringify({ messages: rules.maskPayload(msgs) }), now());
        return json(res, 200, { id, url: `/s/${id}` });
      }
      if (pathname === '/api/apikeys' && method === 'GET') {
        const rows = db.prepare('SELECT id, name, key, calls, created_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
        return json(res, 200, { keys: rows });
      }
      if (pathname === '/api/apikeys' && method === 'POST') {
        const b = await readJson(req);
        const id = uid('key_');
        const key = 'zsk_' + crypto.randomBytes(18).toString('hex');
        db.prepare('INSERT INTO api_keys (id, user_id, name, key, created_at) VALUES (?,?,?,?,?)').run(id, user.id, String(b.name || '默认密钥').slice(0, 40), key, now());
        return json(res, 200, { key: { id, name: b.name || '默认密钥', key, calls: 0, created_at: now() } });
      }
      const keyM = pathname.match(/^\/api\/apikeys\/([\w]+)$/);
      if (keyM && method === 'DELETE') {
        db.prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?').run(keyM[1], user.id);
        return json(res, 200, { ok: true });
      }
      if (pathname === '/api/expert-reviews' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM expert_reviews WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
        return json(res, 200, { reviews: rows });
      }
      if (pathname === '/api/stats' && method === 'GET') {
        const c = (t) => db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
        const paid = db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM orders WHERE status='paid'").get().s;
        return json(res, 200, { stats: { users: c('users'), conversations: c('conversations'), messages: c('messages'), documents: c('documents'), filings: c('filings'), ordersPaid: paid, evidence: c('evidence') } });
      }

      return json(res, 404, { error: '接口不存在' });
    }

    /* ---------- share page ---------- */
    const sharePage = pathname.match(/^\/s\/([\w]+)$/);
    if (sharePage) {
      const s = db.prepare('SELECT * FROM shares WHERE id = ?').get(sharePage[1]);
      if (!s) { res.writeHead(404); return res.end('分享不存在'); }
      const data = rules.maskPayload(parseJson(s.payload, {}));
      const esc = (x) => String(x || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(rules.mask(s.title))} - 分享</title><style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f5f7fb;margin:0;color:#1f2937}.wrap{max-width:820px;margin:0 auto;padding:32px 16px}.card{background:#fff;border:1px solid #e5eaf2;border-radius:14px;padding:24px;margin-bottom:14px;box-shadow:0 2px 10px rgba(15,40,80,.04)}.role{font-size:12px;color:#6b7280;margin-bottom:8px}.content{white-space:pre-wrap;line-height:1.75;font-size:14px}h1{font-size:20px;color:#234B70}.tip{font-size:12px;color:#8a94a6;text-align:center;margin-top:24px}</style></head><body><div class="wrap"><h1>${esc(rules.mask(s.title))}</h1>${(data.messages || []).map((m) => `<div class="card"><div class="role">${m.role === 'user' ? '用户' : '智数 AI 律师'}</div><div class="content">${esc(m.content)}</div></div>`).join('')}<div class="tip">内容由 AI 生成，仅供参考，不构成正式法律意见 · 智数 AI 律师</div></div></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    /* ---------- static ---------- */
    let rel = pathname === '/' ? '/index.html' : pathname;
    let fp = path.join(PUBLIC_DIR, decodeURIComponent(rel));
    if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
    if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
      // SPA fallback for non-api paths
      if (!path.extname(pathname)) fp = path.join(PUBLIC_DIR, 'index.html');
      else { res.writeHead(404); return res.end('not found'); }
    }
    const ext = path.extname(fp).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300' });
    return fs.createReadStream(fp).pipe(res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: '服务器内部错误' });
    else try { res.end(); } catch (_) {}
  }
});

server.listen(PORT, () => {
  console.log(`[智数 AI 律师] http://localhost:${PORT}`);
  console.log(`[模型网关] ${LLM.enabled() ? `已配置 ${LLM.base} · 小模型=${LLM.smallModel} · 主模型=${LLM.mainModel} · 推理模型=${LLM.reasoningModel}` : '未配置 API Key，使用内置规则引擎兜底（配置后自动启用多 Agent 协作与深度思考）'}`);
});
