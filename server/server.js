'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, UPLOAD_DIR, now, uid } = require('./db');
const { buildDocx, extractDocxText, zipStore } = require('./docgen');
const { extractUploadText } = require('./parse');
const toolkit = require('./toolkit');
const legal = require('./legal');
const rules = require('./rules');
const playbook = require('./playbook');
const quota = require('./quota')({ db, now, uid });
const ENV_FILE = path.join(__dirname, '..', '.env');
if (!process.env.ZHISHU_SKIP_DOTENV && fs.existsSync(ENV_FILE)) {
  try { process.loadEnvFile(ENV_FILE); } catch (_) { /* 本地 .env 读失败时继续用已有环境变量 */ }
}
function logLlmCall(userId, scene, tier, ms, ok, fallback) {
  try {
    const model = LLM.modelFor ? LLM.modelFor({ tier, role: scene === 'contract_qa' ? 'contract' : scene }) : (tier === 'small' ? LLM.smallModel : tier === 'reasoning' ? LLM.reasoningModel : LLM.mainModel);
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

const LLM = require('./llm').createGateway();

const SYSTEM_PROMPT = '你是“智数 AI 律师”，一名严谨、务实的中国法律 AI 助手。请用中文回答，结构清晰、可执行，引用中国现行法律法规时确保准确；无法确定的内容要明确提示不确定性，不得编造法条或案例；涉及重大权益时提示咨询执业律师。回答使用 Markdown。';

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
    id: m.id, role: m.role, content: m.content, meta: { ...parseJson(m.meta, {}), thinking: '' }, createdAt: m.created_at,
  }));
}
function createTask(userId, convId, type, title, data = {}) {
  const id = uid('task_');
  if (!data.flow) data.flow = { stage: 'open', stageAt: now(), history: [{ stage: 'open', at: now() }] };
  db.prepare('INSERT INTO tasks (id, user_id, conv_id, type, title, status, data, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, userId, convId || null, type, title, data.flow.stage, JSON.stringify(data), now(), now());
  return id;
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
function collectionSteps(stage) {
  const stages = [
    ['核对事实', 'facts_confirmed'], ['准备首轮提醒', 'reminder_ready'], ['邮件与电话双轨', 'reminder_sent'],
    ['正式催款函', 'letter_sent'], ['律师审核、盖章与发送', 'lawyer_letter_sent'], ['线上立案', 'filed'],
  ];
  const done = stages.findIndex(([, target]) => target === stage);
  return stages.map(([label], i) => ({ label, status: i <= done ? 'done' : i === done + 1 ? 'active' : 'pending' }));
}

function callTranscriptDoc(call, facts = {}) {
  return [
    `## AI 外呼记录`, ``,
    `- 外呼编号：${call.callId}`, `- 被叫：${call.contact}（${call.to}）`, `- 债务人：${call.debtor || facts.debtor || '—'}`,
    `- 外呼时间：${new Date(call.startedAt).toLocaleString('zh-CN')}`, `- 通话时长：${call.durationSec} 秒`,
    `- 接通状态：${call.connected ? "已接通" : "未接通"}`, `- 录音编号：${call.recordingNo || "无"}`,
    `- 录音文件：${call.recordingFile || "无"}（演示环境；生产环境对接外呼/ASR 后可直接播放与下载）`,
    `- 拨打轮次：第 ${call.retry} 次`, `- 通话结果：${call.resultLabel}`, ``,
    `### 通话转写`, ``, call.transcript, ``,
    call.connected ? '（通话录音及转写文本已自动归档至证据链，含哈希存证。）' : '未接通，无通话转写。',
  ].join('\n');
}

/* ---------------- intent responders ---------------- */
const intake = require('./intake');
const dialog = require('./dialog');
function buildCollectionResponse(user, conv, content, files, options = {}) {
  const facts = intake.collect(content, files);
  const origin = value => facts.demo ? 'demo' : value ? 'extracted' : 'pending';
  const taskId = createTask(user.id, conv.id, 'collection', '智能催款 · ' + (facts.debtor || '待确认'), {
    ...facts, deepThink: options.deepThink, confirmedFacts: false, files: files.map(f => f.name),
    origins: { amounts: origin(facts.total && facts.paid !== ''), dueDate: origin(facts.dueDate),
      parties: origin(facts.creditor && facts.debtor), contacts: origin(facts.contact && facts.phone && facts.email) },
    flow: { stage: 'facts_ready', stageAt: now(), history: [{ stage: 'facts_ready', at: now() }] },
  });
  const card = collectionForm(conv, taskId, facts);
  return { intent: 'collection', intakeOnly: true, text: intake.questions(card, facts.demo),
    cards: [card], taskId, manualReview: rules.needsReview(facts.unpaid) };
}
function collectionForm(conv, taskId, facts) {
  const fields = [
    { name: 'creditor', label: '债权人（我方）', type: 'text', required: true },
    { name: 'debtor', label: '债务人全称', type: 'text', required: true },
    { name: 'total', label: '合同/发票总额（元）', type: 'number', required: true },
    { name: 'paid', label: '已付金额（元）', type: 'number', required: true },
    { name: 'unpaid', label: '尚欠本金（元，留空自动核算）', type: 'number' },
    { name: 'dueDate', label: '约定付款日期', type: 'date' },
    { name: 'address', label: '收件地址（可留空）', type: 'text' },
    { name: 'account', label: '收款账户（可留空）', type: 'text' },
    { name: 'email', label: '对方接收邮箱', type: 'text', required: true },
    { name: 'contact', label: '对方联系人姓名', type: 'text', required: true },
    { name: 'phone', label: '对方联系电话', type: 'text', required: true },
    { name: 'contractNo', label: '合同编号（如有）', type: 'text' },
  ];
  for (const field of fields) field.value = facts[field.name] ?? '';
  return intake.decorate(formCard('', '了解这笔欠款', '可跳过业务问题，下一步核对欠款信息。', fields,
    '确认欠款信息', 'collection_confirm', { taskId, convId: conv.id }), facts);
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
  return { intent: 'contract', text: summary, cards, taskId, metrics: { score: res.score, riskCount: res.risks.length } };
}

function buildLawyerLetterForm(user, conv, content) {
  const a = legal.parseAmounts(content);
  const debtor = legal.extractDebtor(content);
  const cards = [
    formCard('form_lawyer_letter', '起草律师函', '请填写委托方、收函方与诉求，生成后需由合作律所律师审核并盖章。',
      [
        { name: 'creditor', label: '委托方（我方）', type: 'text', value: '', required: true },
        { name: 'debtor', label: '收函方（对方全称）', type: 'text', value: debtor || '', placeholder: '如：北京某某商贸有限公司', required: true },
        { name: 'amount', label: '涉及金额（元）', type: 'number', value: a.unpaid || a.total || '', required: true },
        { name: 'dueDate', label: '付款/履行期限', type: 'date', value: '', required: false },
        { name: 'email', label: '收件邮箱', type: 'text', required: true },
        { name: 'address', label: '收件地址（可留空）', type: 'text' },
    { name: 'account', label: '收款账户（可留空）', type: 'text' },
      ], '核对律师函基本信息', 'lawyer_letter_create', { convId: conv.id }),
  ];
  return { intent: 'lawyer_letter', text: '我可以为您起草律师函。请确认下方信息，生成后支持在线预览、Word 下载，并可在合作律所审核后模拟电子签章与送达。', cards };
}

function buildFilingForm(user, conv, content, preset = {}) {
  const a = legal.parseAmounts(content);
  const debtor = legal.extractDebtor(content) || preset.defendant || '';
  const cards = [
    formCard('form_filing', 'AI 线上立案 · 填写案件信息', '描述纠纷或核对以下信息，AI 将生成起诉状、证据目录并完成材料预审。',
      [
        { name: 'plaintiff', label: '原告（名称/姓名）', type: 'text', value: preset.plaintiff || '', required: true },
        { name: 'defendant', label: '被告（名称/姓名）', type: 'text', value: debtor, placeholder: '如：北京某某商贸有限公司', required: true },
        { name: 'cause', label: '案由', type: 'select', value: preset.cause || '买卖合同纠纷', options: ['买卖合同纠纷', '民间借贷纠纷', '服务合同纠纷', '劳动争议', '房屋租赁合同纠纷', '其他'], required: true },
        { name: 'amount', label: '诉讼标的额（元）', type: 'number', value: preset.amount || a.unpaid || a.total || 0, required: true },
        { name: 'court', label: '管辖法院', type: 'text', value: preset.court || '', required: true },
        { name: 'dueDate', label: '应付款日期', type: 'date', value: preset.dueDate || '', required: false },
        { name: 'facts', label: '事实与理由', type: 'textarea', value: preset.facts || '', placeholder: '简要描述纠纷经过、欠款金额、催告情况等。', required: false },
        { name: 'materials', label: '主体、证据及签章材料', type: 'select', options: ['待核对', '已核对'], value: preset.materials || '待核对' },
        { name: 'authority', label: '管辖及代理授权', type: 'select', options: ['待核对', '已核对'], value: preset.authority || '待核对' },
      ], '生成起诉材料并预审', 'filing_create', { convId: conv.id, taskId: preset.taskId || '' }),
    actionsCard('立案辅助', [
      { label: '材料清单与缺失提示', action: 'filing_checklist', cause: preset.cause || '买卖合同纠纷', convId: conv.id },
      { label: '测算诉讼费与保全费', action: 'court_fee', amount: preset.amount || a.unpaid || a.total || 0, convId: conv.id },
      { label: '生成保全申请书', action: 'preservation_docs', amount: preset.amount || a.unpaid || a.total || 0, convId: conv.id },
    ]),
  ];
  return { intent: 'filing', manualReview: rules.needsReview(preset.amount || a.unpaid || a.total), text: '已进入 AI 全流程线上立案。请核对案件信息，我将生成民事起诉状、证据目录，完成材料预审校验，并模拟人民法院在线服务提交过程。', cards };
}

function buildNegotiationForm(user, conv, content, preset = {}, files = []) {
  preset = { ...intake.collect(content, files), ...preset };
  const amount = preset.amount;
  const desc = '以下选择仅供制定方案参考，具体参数请在下一步核对并确认。';
  const cards = [
    formCard('form_negotiation', '电话谈判 · 沟通前信息收集', desc,
      [
        { name: 'creditor', label: '债权人', type: 'text', value: preset.creditor || '', required: true },
        { name: 'debtor', label: '债务人', type: 'text', value: preset.debtor || '', required: true },
        { name: 'account', label: '收款账户（可留空）', type: 'text', value: preset.account || '' },
        { name: 'email', label: '收件邮箱', type: 'text', value: preset.email || '', required: true },
        { name: 'total', label: '总额（元）', type: 'number', value: preset.total ?? '', required: true },
        { name: 'paid', label: '已付（元）', type: 'number', value: preset.paid ?? '', required: true },
        { name: 'dueDate', label: '约定付款日期', type: 'date', value: preset.dueDate || '' },
        { name: 'counterpartyName', label: '对方联系人姓名', type: 'text', value: preset.counterpartyName || '', placeholder: '如：李强（不能填写“对方负责人”）', required: true },
        { name: 'counterpartyTitle', label: '对方职务', type: 'text', value: preset.counterpartyTitle || '', required: false },
        { name: 'phone', label: '对方联系电话', type: 'text', value: preset.phone || '', placeholder: '11 位手机号或带区号座机', required: true },
        { name: 'scenario', label: '谈判场景', type: 'select', value: preset.scenario || '欠款协商', options: ['欠款协商', '货款催收', '劳动争议/裁员补偿', '合同纠纷', '消费维权', '租赁纠纷'], required: true },
        { name: 'amount', label: '尚欠本金（元）', type: 'number', value: amount, required: true },
        { name: 'attitude', label: '对方当前态度', type: 'select', value: preset.attitude || '', options: ['', '待确认', '尚未沟通', '愿意协商', '推诿拖延', '明确拒绝'], required: true },
        { name: 'goal', label: '谈判目标（沟通诉求）', type: 'text', value: preset.goal || '', required: true },
        { name: 'bottomLine', label: '协商底线', type: 'text', value: preset.bottomLine || '', required: true },
        { name: 'concession', label: '可让步空间', type: 'text', value: preset.concession || '', required: true },
      ], '确认事实并生成《谈判大纲》', 'negotiation_strategy', { convId: conv.id, taskId: preset.taskId || '' }),
  ];
  intake.decorate(cards[0], preset);
  return {
    intent: 'negotiation', manualReview: rules.needsReview(amount),
    text: intake.questions(cards[0], preset.demo, preset.confirmedFacts),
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
        { name: 'city', label: '工作城市', type: 'select', value: '全国', options: ['全国', '北京', '上海', '深圳', '杭州', '成都', '广州'], required: false },
        { name: 'unusedLeaveDays', label: '未休年假天数', type: 'number', value: 0, required: false },
        { name: 'overtimeHours', label: '加班小时数', type: 'number', value: 0, required: false },
        { name: 'overtimeType', label: '加班类型', type: 'select', value: '工作日', options: ['工作日', '休息日', '法定节假日'], required: false },
        { name: 'reason', label: '解除/争议原因', type: 'textarea', value: '公司以组织架构调整为由单方解除劳动合同，未提前三十日通知，也未支付经济补偿。', required: false },
      ], '计算补偿并生成仲裁申请书', 'labor_calc', { convId: conv.id }),
    actionsCard('劳动工具', [
      { label: '劳动争议证据清单', action: 'labor_tools', convId: conv.id },
      { label: '起草劳动合同', action: 'extra_doc', docKind: 'labor_contract', convId: conv.id },
    ]),
  ];
  return { intent: 'labor', text: '我可以帮您核算经济补偿金，并生成劳动仲裁申请书。请填写以下信息（计算规则：每满一年支付一个月工资；六个月以上不满一年按一年计；不满六个月支付半个月工资；高收入者按当地社平工资三倍封顶）。', cards };
}

async function buildConsultResponse(user, conv, content, files, options, intentLabel = 'consult') {
  const { human, missing } = dialog.consultation(content);
  if (human) return { intent: 'consult', requestHuman: true, intakeOnly: true, cards: [],
    text: '可以申请由真人律师接手，预计通过站内消息联系。是否登记待分配工单？' };
  if (missing.length) return { intent: 'consult', intakeOnly: true,
    text: '为判断具体情形，请先核对以下缺项。暂不清楚的可留空。',
    cards: [formCard('', '补充案情', '仅补充影响判断的信息。', missing.map(([name,label]) => ({ name, label, type: 'text' })),
      '查看初步分析', 'consult_clarify', { convId: conv.id, question: rules.mask(content).slice(0,1200) })] };
  const text = rules.safeText(legal.consultAnswer(content, files));
  const cards = [
    actionsCard('需要更稳妥的结论？', [
      { label: '发起人工专家审核', action: 'expert_review', question: content.slice(0, 300) },
      { label: '预约律师电话咨询', action: 'goto_consult' },
      { label: '检索内置法规要点', action: 'research_query', question: content.slice(0, 300) },
      { label: '打开法律计算器', action: 'goto_tools' },
      ...(intentLabel === 'family' ? [{ label: '起草离婚协议书', action: 'family_docs', convId: conv.id }] : []),
    ]),
  ];
  return { intent: intentLabel, directAnswer: true, text, cards };
}

/* ---------------- action handlers ---------------- */
// 对外动作只信任服务端保存的标的额和外呼联系人，不能用请求中的低金额覆盖。
function actionContext(kind, user, body) {
  return workflow.supports(kind) ? workflow.context(kind, user, body) : {};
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

  if (workflow.supports(kind)) return workflow.execute(kind, user, body, context);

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
    const stance = String(body.stance || '甲方').slice(0, 20);
    const answer = legal.contractClauseQA(clause, question, stance);
    let text = answer;
    if (LLM.enabled()) {
      const t0 = Date.now();
      const llm = await LLM.complete([
        { role: 'system', content: SYSTEM_PROMPT + '\n' + rules.promptFor('contract') },
        { role: 'user', content: `你是合同审查专家，审查立场：${stance}。请针对以下合同条款回答用户问题，给出条款解读、风险点、具体修改建议与法律依据，使用 Markdown：\n\n条款：${rules.mask(clause).slice(0, 1500)}\n\n问题：${rules.mask(question).slice(0, 600) || '该条款有什么风险，应如何修改？'}` },
      ], { tier: 'main', role: 'contract', deepThink: body.options?.deepThink ?? body.deepThink, maxTokens: 3072 });
      if (llm) text = review(llm, answer, clause);
      context.modelCall = { tier: (body.options?.deepThink ?? body.deepThink) === true ? 'reasoning' : 'main', ms: Date.now() - t0, via: llm ? 'llm' : 'rule' };
      logLlmCall(user.id, 'contract_qa', context.modelCall.tier, context.modelCall.ms, !!llm, !llm);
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
    const r = toolkit.laborCalcFull({
      salary: body.salary, years: body.years, mode, city: body.city,
      unusedLeaveDays: body.unusedLeaveDays, overtimeHours: body.overtimeHours, overtimeType: body.overtimeType,
    });
    const compType = mode === '2N' ? '违法解除赔偿金（2N）' : mode === 'N+1' ? '经济补偿金及代通知金（N+1）' : '经济补偿金（N）';
    const other = Math.round((r.leavePay + r.overtimePay) * 100) / 100;
    const arbitration = legal.genArbitration({
      name: body.name, company: body.company, salary: body.salary, compensation: r.compensation, compType,
      other, reason: body.reason, startDate: `${new Date().getFullYear() - Math.max(1, Math.round(Number(body.years) || 1))}年`,
    });
    const taskId = createTask(user.id, conv ? conv.id : null, 'labor', `劳动用工 · ${body.name || '咨询' }`, { salary: body.salary, years: body.years, mode, amount: r.compensation });
    const doc = draftDoc({ taskId, convId: conv ? conv.id : null, docType: '劳动仲裁申请书', title: '劳动仲裁申请书', content: arbitration });
    const summary = `### 补偿金测算结果\n\n- 月平均工资：${legal.fmtMoney(r.salary)} 元\n- 工作年限：${r.years} 年（折算补偿月数 N = ${r.n}）\n- 计算类型：${compType}\n- 计发基数：${legal.fmtMoney(r.base)} 元（${r.city} 社平工资三倍封顶 ${legal.fmtMoney(r.cap)} 元）\n- **经济补偿/赔偿金：${legal.fmtMoney(r.compensation)} 元**（${legal.toChineseAmount(r.compensation)}）\n- 未休年假工资估算：${legal.fmtMoney(r.leavePay)} 元\n- 加班费估算：${legal.fmtMoney(r.overtimePay)} 元\n\n已为您生成《劳动仲裁申请书》草稿，请核对入职时间、工资标准与解除事实后使用。\n\n> ${r.note}`;
    const cards = [
      docCard(doc, { summary: '劳动仲裁申请书草稿', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
      noteCard('提示：劳动争议申请仲裁的时效期间为一年，自当事人知道或者应当知道其权利被侵害之日起计算。'),
    ];
    return push(summary, cards, { taskId });
  }

  if (kind === 'consult_clarify') {
    const question = [body.question, body.relation, body.when, body.proof].map(intake.trim).join(' ');
    const base = legal.consultAnswer(question);
    return push(review(rules.safeText(base), base, question), []);
  }
  if (kind === 'legal_calc') {
    const report = toolkit.calcReport(body.calcKind || 'interest', body);
    if (report.error) return { error: report.error };
    return push(`### 规则计算结果\n\n${report.text}`, [noteCard('金额由规则代码计算，模型不得改动数字。')]);
  }
  if (kind === 'collection_plan') {
    const task = body.taskId ? db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(body.taskId, user.id) : null;
    const facts = task ? parseJson(task.data, {}) : body;
    const text = toolkit.collectionPlan(facts);
    const doc = draftDoc({ taskId: task ? task.id : null, convId: conv ? conv.id : null, docType: '催收方案', title: '分级催收方案', content: text });
    return push(text, [docCard(doc, { summary: '可编辑的分级催收方案', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] })]);
  }
  if (kind === 'risk_assess') {
    const task = body.taskId ? db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(body.taskId, user.id) : null;
    const facts = task ? parseJson(task.data, {}) : body;
    return push(toolkit.riskAssess(facts), [noteCard('此处只提示不确定性，不给出具体胜诉率。')]);
  }
  if (kind === 'preservation_docs' || kind === 'extra_doc') {
    const docKind = kind === 'preservation_docs' ? 'preservation' : String(body.docKind || 'preservation');
    const makers = {
      preservation: () => toolkit.genPreservation({ applicant: body.applicant || body.plaintiff, respondent: body.respondent || body.defendant, court: body.court, amount: body.amount, facts: body.facts }),
      enforcement: () => toolkit.genEnforcement({ applicant: body.applicant, respondent: body.respondent, court: body.court, caseNo: body.caseNo, amount: body.amount }),
      authorization: () => toolkit.genAuthorization({ principal: body.principal, agent: body.agent, scope: body.scope }),
      address: () => toolkit.genAddressConfirm({ party: body.party, address: body.address, phone: body.phone }),
      divorce: () => toolkit.genDivorceAgreement({ partyA: body.partyA, partyB: body.partyB, child: body.child, property: body.property }),
      iou: () => toolkit.genLoanIou({ lender: body.lender, borrower: body.borrower, amount: body.amount, dueDate: body.dueDate }),
      labor_contract: () => toolkit.genLaborContract({ employee: body.employee || body.name, company: body.company, position: body.position, salary: body.salary }),
      evidence_list: () => toolkit.laborEvidenceList(),
    };
    const titles = { preservation: '财产保全申请书', enforcement: '强制执行申请书', authorization: '授权委托书', address: '送达地址确认书', divorce: '离婚协议书', iou: '借条', labor_contract: '劳动合同', evidence_list: '劳动争议证据清单' };
    if (!makers[docKind]) return { error: '未知文书类型' };
    const content = makers[docKind]();
    const doc = draftDoc({ convId: conv ? conv.id : null, docType: titles[docKind], title: titles[docKind], content });
    return push(`已生成《${titles[docKind]}》草稿，请核对主体、金额与事实后使用。`, [
      docCard(doc, { summary: titles[docKind] + '草稿', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] }),
    ]);
  }
  if (kind === 'filing_checklist') {
    const cause = body.cause || toolkit.guessCause(body.facts || '');
    const list = toolkit.filingChecklist(cause);
    const missing = toolkit.missingEvidence(cause);
    const court = toolkit.guessCourt({ city: body.city || user.city, amount: body.amount });
    const text = `## 立案材料清单\n\n- 建议案由：${cause}\n- 建议管辖：${court.court}\n- 管辖说明：${court.basis}\n\n` + list.map((n, i) => `${i + 1}. ${n}`).join('\n') + '\n\n### 缺失提示\n' + missing.map((m) => `- ${m.name}：${m.hint}`).join('\n');
    return push(text, [noteCard('线上立案仍为模拟提交，正式提交前须人工确认。')]);
  }
  if (kind === 'court_fee') {
    const fee = toolkit.courtFee(body.amount);
    const pre = toolkit.preservationFee(body.amount);
    return push(`### 费用测算\n\n- 诉讼标的额：${legal.fmtMoney(fee.amount)} 元\n- 案件受理费约：${legal.fmtMoney(fee.fee)} 元\n- 财产保全申请费约：${legal.fmtMoney(pre.fee)} 元\n\n${fee.note}\n${pre.note}`, [noteCard('费用由规则计算，最终以法院核定为准。')]);
  }
  if (kind === 'evidence_catalog') {
    const rows = db.prepare('SELECT name, kind, source FROM evidence WHERE user_id = ? ORDER BY created_at ASC LIMIT 200').all(user.id);
    const files = db.prepare('SELECT name, text FROM files WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
    const items = [...rows, ...files.map((f) => ({ name: f.name, kind: toolkit.evidenceKind(f.name, f.text), source: '用户上传' }))];
    const cat = toolkit.evidenceCatalog(items);
    const doc = draftDoc({ convId: conv ? conv.id : null, docType: '证据目录', title: '证据目录', content: cat.markdown });
    return push(cat.markdown, [docCard(doc, { summary: '按已提交材料生成的证据目录', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] })]);
  }
  if (kind === 'contract_extract') {
    const text = String(body.contractText || body.text || '').trim();
    if (text.length < 10) return { error: '请提供合同正文' };
    const info = toolkit.contractExtract(text);
    return push(`### 合同要素抽取\n\n- 甲方：${info.partyA || '未识别'}\n- 乙方：${info.partyB || '未识别'}\n- 金额：${info.amount || '未识别'}\n- 期限：${info.term || '未识别'}\n- 付款：${info.payment || '未识别'}\n- 违约金：${info.penalty || '未识别'}\n- 争议解决：${info.jurisdiction || '未识别'}\n- 生效：${info.effective || '未识别'}`, []);
  }
  if (kind === 'contract_draft') {
    const content = toolkit.contractDraft(body);
    const doc = draftDoc({ convId: conv ? conv.id : null, docType: '合同草稿', title: body.type || '合同草稿', content });
    return push('已按规则模板生成合同草稿，请补充商务条款后审查。', [docCard(doc, { summary: '合同模板草稿', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] })]);
  }
  if (kind === 'contract_diff') {
    const diff = toolkit.contractDiff(body.before || body.contractText, body.after || body.revised);
    const text = diff.changed ? `共 ${diff.changed} 处差异：\n\n` + diff.rows.map((r) => `- 第 ${r.line} 行\n  - 原文：${r.before || '（空）'}\n  - 对照：${r.after || '（空）'}`).join('\n') : '两份文本逐行一致。';
    return push(text, []);
  }
  if (kind === 'labor_tools') {
    const doc = draftDoc({ convId: conv ? conv.id : null, docType: '证据清单', title: '劳动争议证据清单', content: toolkit.laborEvidenceList() });
    return push(toolkit.laborEvidenceList(), [docCard(doc, { summary: '劳动争议常用证据', actions: [{ label: '预览', action: 'preview_doc', docId: doc.id }, { label: '下载 Word', action: 'download_doc', docId: doc.id }] })]);
  }
  if (kind === 'family_docs') {
    return handleAction('extra_doc', user, { ...body, docKind: 'divorce' }, { review, manualReview, context });
  }
  if (kind === 'research_query') {
    const q = String(body.question || body.query || '').trim();
    const local = toolkit.researchLocal(q);
    let kb = [];
    try { kb = agents.kbSearch(user.id, q, 5); } catch (_) { kb = []; }
    const text = `## 检索结果\n\n- 主题：${local.topic}\n- 结论要点：${local.conclusion}\n- 相关依据：\n${local.laws.map((l) => `  - ${l}`).join('\n')}\n\n${kb.length ? '### 知识库命中\n' + kb.map((h, i) => `${i + 1}. 《${h.name}》：${h.snippet}`).join('\n') : '知识库暂无匹配文件。'}\n\n> ${local.note}`;
    return push(text, [noteCard('授权法规库与裁判文书库尚未接入，无法核验的内容不得作为定论。')]);
  }
  if (kind === 'expert_review') {
    if (!conv) return { error: '请从当前会话发起申请' };
    const task = body.taskId && db.prepare('SELECT * FROM tasks WHERE id=? AND user_id=? AND conv_id=?').get(body.taskId, user.id, conv.id);
    if (body.taskId && !task) return { error: '请核对当前任务' };
    const data = task ? JSON.parse(task.data) : {};
    const question = (task?.id || conv.id) + ' · 转真人律师 · ' + rules.mask(String(body.question || '主动申请').slice(0,300));
    let id = data.reviewId && db.prepare("SELECT id FROM expert_reviews WHERE id=? AND user_id=? AND status='pending'").get(data.reviewId,user.id)?.id;
    id ||= db.prepare("SELECT id FROM expert_reviews WHERE user_id=? AND question=? AND status='pending'").get(user.id, question)?.id;
    if (!id) {
      id = uid('exp_');
      db.prepare('INSERT INTO expert_reviews (id, user_id, question, status, created_at) VALUES (?,?,?,?,?)').run(id, user.id, question, 'pending', now());
      try { db.prepare('INSERT INTO notices (id, user_id, title, body, read, created_at) VALUES (?,?,?,?,?,?)').run(uid('ntc_'), user.id, '专家审核工单已创建', `工单编号：${id}；当前状态：待分配专家。`, 0, now()); } catch (_) {}
    }
    return { ...push('已登记待分配工单。分配后由人工接手，预计通过站内消息联系。当前仅模拟登记，尚未接单或联系。', [
      noteCard('工单编号 ' + id + ' · 待分配')]), reviewId: id };
  }

  return { error: '未知动作：' + kind };
}

/* ---------------- 多 Agent 协作运行时 ---------------- */
const workflow = require('./workflow')({
  db, now, uid, sha256, quota, createTask, createDoc, addEvidence, actionMessage,
  docCard, actionsCard, stepsCard, noteCard, formCard, collectionForm, collectionSteps, buildLawyerLetterForm, buildFilingForm, buildNegotiationForm, callTranscriptDoc,
});
const agents = require('./agents')({
  db, legal, now, uid, parseJson, LLM,
  buildCollectionResponse, buildContractResponse, buildLawyerLetterForm, buildFilingForm,
  buildNegotiationForm, buildLaborForm, buildConsultResponse, handleAction, actionContext, actionMessage,
});

/* ---------------- API v1（吾律式） ---------------- */
const v1 = require('./v1')({
  db, legal, buildDocx, extractDocxText, extractUploadText, zipStore, now, uid, sha256, parseJson, publicUser,
  createTask, createDoc, addEvidence, addMessage, convMessages, ensureConversation,
  LLM, buildCollectionResponse, buildContractResponse, buildLawyerLetterForm, buildFilingForm,
  buildNegotiationForm, buildLaborForm, buildConsultResponse, UPLOAD_DIR,
  readJson, json, readBody, agents, quota, toolkit,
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
        const rows = db.prepare('SELECT * FROM plans ORDER BY price ASC').all().map((p) => ({ ...p, features: parseJson(p.features, []).filter(item => !/责任险|保险/.test(item)) }));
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
        if (s.revoked) return json(res, 404, { error: '分享已撤销' });
        if (s.expires_at && s.expires_at < now()) return json(res, 404, { error: '分享已过期' });
        return json(res, 200, { share: { id: s.id, title: rules.mask(s.title), payload: rules.maskPayload(parseJson(s.payload, {})), createdAt: s.created_at, expiresAt: s.expires_at || '' } });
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
        const text = await extractUploadText(name, buf, mime, LLM);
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
          resp = await agents.runMessage({ user, conv, content, files, options: b.options || {}, kbIds });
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
      if (s.revoked) { res.writeHead(404); return res.end('分享已撤销'); }
      if (s.expires_at && s.expires_at < now()) { res.writeHead(404); return res.end('分享已过期'); }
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
  console.log(`[模型网关] ${LLM.describe ? LLM.describe() : (LLM.enabled() ? `已配置 ${LLM.base} · 小模型=${LLM.smallModel} · 主模型=${LLM.mainModel} · 推理模型=${LLM.reasoningModel}` : '未配置 API Key，使用内置规则引擎兜底（配置后自动启用多 Agent 协作与深度思考）')}`);
});
