'use strict';

// 默认只跑规则，--live 仅对两条虚构消息启用已配置网关。动作均为本地模拟。
const assert = require('node:assert/strict');
const http = require('node:http');
const sqlite = require('node:sqlite');
const legal = require('./legal');
const playbook = require('./playbook');
const decide = require('./review-workflow');
const live = process.argv.includes('--live');
if (live) assert(process.env.LLM_API_KEY, '请先配置模型环境变量');
else {
  process.env.ZHISHU_SKIP_DOTENV = '1';
  for (const k of ['LLM_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'DOUBAO_API_KEY', 'ARK_API_KEY', 'KIMI_API_KEY', 'DASHSCOPE_API_KEY', 'QWEN_API_KEY']) delete process.env[k];
}

// 启动真实 HTTP 路由，仅测试进程使用内存数据库和回环监听。
const Database = sqlite.DatabaseSync;
sqlite.DatabaseSync = class extends Database { constructor() { super(':memory:'); } };
const listen = http.Server.prototype.listen;
let server;
http.Server.prototype.listen = function (port, cb) {
  server = this;
  return listen.call(this, 0, '127.0.0.1', cb);
};
require('./server');
sqlite.DatabaseSync = Database;
http.Server.prototype.listen = listen;
const { db } = require('./db');
const getTask = id => db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const data = id => JSON.parse(getTask(id).data);
const content = id => db.prepare('SELECT content FROM documents WHERE id=?').get(id).content;
const used = kind => db.prepare('SELECT sum(used) AS n FROM usage_quota WHERE kind=?').get(kind).n;
const count = () => db.prepare('SELECT count(*) AS n FROM evidence').get().n;
const facts = { creditor: '青禾供应有限公司', debtor: '蓝川贸易有限公司', contact: '林明', phone: '13800000001',
  email: 'finance@example.invalid', account: '青禾对公账户', total: 120000, paid: 20000, unpaid: 100000, dueDate: '' };
const strategy = { ...facts, amount: facts.unpaid, counterpartyName: facts.contact, attitude: '愿意协商',
  goal: '确认偿还全部本金', bottomLine: '双方书面确认期限', concession: '可分期' };
const terms = { firstPay: 42000, firstDate: '2027-02-01', restDate: '2027-04-01', confirmed: true };
const checkMoney = d => assert.deepEqual([d.total, d.paid, d.unpaid], [120000, 20000, 100000]);
const confirmed = { confirmed: true };
const types = m => m.meta.cards.map(c => c.type);
const human = m => m.meta.cards.flatMap(c => c.buttons || []).find(b => b.action === 'expert_review');
const buttons = m => m.meta.cards.flatMap(c => c.type === 'actions' ? c.buttons.filter(b => b.action !== 'expert_review') : []);
const field = (m, name) => m.meta.cards.find(c => c.type === 'form').fields.find(f => f.name === name);
function checkCards(m, step) {
  const rank = { form: 0, actions: 1, note: 2, steps: 2, deliverable: 3 };
  let last = -1;
  for (const card of m.meta.cards) {
    assert(rank[card.type] >= last, step + ' 卡片顺序 ' + types(m));
    last = rank[card.type];
    if (card.type === 'note') assert(!m.content.includes(card.text), step + ' 报告重复');
    if (card.type === 'deliverable') {
      assert(!m.content.includes(content(card.docId)), step + ' 文档正文重复');
      assert(card.actions.every(b => ['preview_doc', 'download_doc'].includes(b.action)));
    }
  }
  if (live) console.log('CARDS', step, types(m).join(' → ') || '正文', buttons(m).map(b => b.action).join(','));
}
function checkStage(m, stage) {
  const allowed = {
    facts_confirmed: ['collection_remind', 'negotiation_from_task'],
    reminder_ready: ['collection_call', 'collection_dispatch'],
    reminder_sent: ['collection_document_confirm', 'collection_letter', 'negotiation_from_task'],
    letter_ready: ['collection_send'], open: ['collection_document_confirm'], letter_sent: ['collection_document_confirm','collection_escalate', 'negotiation_from_task'],
    lawyer_letter_ready: ['workflow_review'], lawyer_letter_reviewed: ['doc_seal'],
    lawyer_letter_sealed: ['collection_send'], lawyer_letter_sent: ['filing_from_task'],
    filing_materials_ready: ['filing_submit'], negotiation_ready: ['negotiation_call'],
    negotiation_called: ['negotiation_analyze'], negotiation_done: ['negotiation_call'],
    terms_confirmed: ['negotiation_agreement'], agreement: ['collection_send'],
  };
  const valid = m.meta.manualReview ? ['workflow_review'] : allowed[stage] || [];
  for (const b of buttons(m)) assert(valid.includes(b.action), stage + ' 不应出现 ' + b.action);
}
function checkRetry(m, action, fields) {
  assert.deepEqual(types(m), human(m) ? ['form','actions'] : ['form']);
  const card = m.meta.cards[0];
  assert.equal(card.action, action);
  assert.deepEqual(card.fields.filter(f => f.error).map(f => f.name).sort(), fields.sort());
  for (const f of card.fields.filter(f => f.error)) assert(f.label.includes(f.error));
}

async function run() {
  const origin = 'http://127.0.0.1:' + server.address().port + '/api/v1/';
  let token, convId;
  async function post(url, body = {}, reject) {
    const response = await fetch(origin + url, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    const result = await response.json();
    if (reject) {
      assert.equal(response.status, 400, '应拒绝 ' + url);
      assert.match(JSON.stringify(result), reject);
      return;
    }
    assert.equal(response.status, 200, url + ' ' + (result.message || result.error || response.status));
    assert.equal(result.code, 0, result.message);
    return result.data;
  }
  async function message(text) {
    convId = (await post('conversations')).conversation.id;
    const { assistant_message: m } = await post('conversations/' + convId + '/messages', { content: text, options: { deepThink: false } });
    checkCards(m, m.meta.intent);
    assert.deepEqual(types(m), ['form']);
    const card = m.meta.cards[0];
    const collecting = card.action === 'collection_confirm';
    assert.match(m.content, collecting ? /^一直等不到回款/ : /^开口谈还款/);
    assert(m.content.includes('合同总额 120,000.00 元，已付 20,000.00 元，尚欠 100,000.00 元，付款日期 待确认'));
    assert.match(m.content, /下面几个问题能帮您制定.*方案.*暂不提供/);
    assert.match(m.content, /联系电话/);
    assert.match(m.content, /暂定核算[\s\S]*合同总额 − 已付 = 尚欠[\s\S]*120,000.00 元 − 20,000.00 元 = 100,000.00 元/);
    assert.equal(field(m,'scenarioChoice').options.length, 3);
    assert(!m.meta.thinking);
    assert(m.meta.trace.every(t => Array.isArray(t.ruleIds) && Array.isArray(t.checks) && t.tier && t.ms >= 0 && Array.isArray(t.fields)));
    assert(m.meta.trace.some(t => t.checks.some(x => x.includes('R-005'))));
    assert.match(card.intake.label, /上传材料（选填）/);
    const radio = card.fields.filter(f => f.type === 'radio');
    const expected = collecting ? [
      ['欠款成因', '货物买卖', '工程服务', '借款', '劳动报酬', '其他'],
      ['欠款方类型', '个人', '企业·公司'],
      ['付款约定', '有明确约定', '约定不明确', '没有书面约定'],
      ['催收历史', '未催过', '催过对方承诺还款但未履行', '催过对方拒绝或不回应', '催过对方表示资金困难'],
    ] : [
      ['谈判目标', '全额回收', '分期回收', '先收部分'],
      ['对方当前态度', '愿意沟通', '拖延', '拒绝沟通', '未接触'],
      ['我方底线类型', '可分期', '不可分期', '可减免部分违约金'],
    ];
    assert.deepEqual(radio.map(f => [f.label, ...f.options]), expected.map(row => [...row, '暂不提供']));
    assert(radio.every(f => f.business && !f.required));
    if (collecting) assert.deepEqual(field(m, 'debtCauseOther').showWhen, { name: 'debtCause', value: '其他' });
    else for (const k of ['goal','bottomLine','concession','attitude']) assert.equal(field(m, k).value, '');
    if (live) console.log('INTAKE', card.action, '共情 → 复述 → 说明 →', card.intake.label, '→', radio.map(f => f.label).join(' → '), '→ 核对事实');
    assert.doesNotMatch(m.content, /利息|违约金|减免|核算摘要|阶梯式催款/);
    assert.match(m.content, /付款日期/);
    assert.equal(field(m, 'total').value, 120000);
    assert.equal(field(m, 'paid').value, 20000);
    assert.doesNotMatch(m.content, /合同\/发票总额|已付金额/);
    if (live) console.log('TRACE', JSON.stringify(m.meta.trace));
    return m.meta;
  }
  async function action(kind, taskId, fields = {}, reject) {
    const r = await post('actions/' + kind, { taskId, convId, ...fields }, reject);
    if (reject) return;
    assert.equal(r?.message?.role, 'assistant', '动作返回失败 ' + kind);
    const m = r.message;
    const meta = m.meta;
    checkCards(m, kind);
    if (meta.draft) {
      assert(!live, kind + ' 被拦截');
      return m;
    }
    const id = meta.taskId || taskId;
    const row = getTask(id);
    const d = data(id);
    checkStage(m, row.status);
    if (['collection_dispatch','negotiation_call','doc_seal','filing_submit'].includes(kind)) {
      const timeline = meta.cards.find(c => c.type === 'steps' && c.title.includes('模拟执行记录'));
      assert(timeline, kind);
      const sequence = timeline.steps.map(s => s.label).join(' → ');
      assert.match(sequence, /^准备中 → 执行中 → (已完成|部分完成) → 等待回执/);
      if (kind === 'collection_dispatch') {
        assert.match(sequence, /无回复.*D\+3.*D\+7.*部分回复.*拒绝/);
        assert(sequence.includes(d.schedule.reminder) && sequence.includes(d.schedule.escalation));
        if (row.status !== 'reminder_sent') assert.match(sequence, /部分完成/);
      }
    }
    if (['collection_remind','negotiation_strategy','negotiation_analyze'].includes(kind) && !meta.incomplete) {
      const note = meta.cards.find(c => c.type === 'note');
      assert.match(note.text, /^\*\*.*\*\*\n依据 .*R-005[\s\S]*测算 · 截至 \d{4}-\d\d-\d\d[\s\S]*合同总额 − 已付 = 尚欠[\s\S]*风险提示[\s\S]*下一步[^？]*？$/);
    }
    assert.equal(row.status, d.flow.stage);
    assert.equal(row.status, d.flow.history.at(-1).stage);
    if (d.total === facts.total || d.unpaid === facts.unpaid) checkMoney(d);
    if (live) console.log(meta.trace.map(t => t.code + '/' + t.via).join(' → '), kind, row.status, d.total, d.paid, d.unpaid);
    return m;
  }
  token = (await post('users/login', { phone: '13800000001', code: '123456' })).token;
  if (!live) {
    const complete = '请准备电话谈判大纲。债权人：青禾供应有限公司，债务人：蓝川贸易有限公司，联系人：林明，电话：13800000001，' +
      '邮箱：finance@example.invalid，收款账户：青禾对公账户，合同总额12万元，已付2万元，付款日期2025年3月1日，协商底线：书面确认。';
    const chat = (await post('conversations')).conversation.id;
    const { assistant_message: full } = await post('conversations/' + chat + '/messages', { content: complete });
    assert.deepEqual(types(full), ['form']);
    assert.doesNotMatch(full.content, /请先确认以下信息|利息|违约金/);
    for (const [k, v] of Object.entries({ amount: 100000, paid: 20000, dueDate: '2025-03-01', email: facts.email,
      phone: facts.phone, counterpartyName: facts.contact, bottomLine: '书面确认' })) assert.equal(field(full, k).value, v);
    const intake = require('./intake');
    assert.equal(intake.extract('仅知道尚欠 10 万元').paid, '');
    assert.equal(intake.extract('合同总额12万元，已付0元').paid, 0);
    const merged = intake.collect('合同总额12万元', [{ id: 'm', name: '凭证.txt', text: '已付2万元' }]);
    checkMoney(merged);
    for (const [paid, label] of [['', '待确认'], [0, '0.00 元']]) {
      const card = { action: 'collection_confirm', fields: [{ name: 'paid', value: paid }] };
      assert(intake.questions(card).includes('已付 ' + label));
    }
    console.log('PASS 完整输入免追问，未知已付金额与零元分开处理');
  }
  const initial = await message('请帮我催款，合同总额120000元，已付20000元，尚欠100000元，付款日期尚待确认');
  const c = initial.taskId;
  assert(c && getTask(c).status === 'facts_ready');
  checkMoney(data(c));
  if (!live) {
    const badAmount = await action('collection_confirm', c, { ...facts, unpaid: 99999 });
    checkRetry(badAmount, 'collection_confirm', ['unpaid']);
    assert.match(badAmount.content, /R-005/);
    assert.equal(field(badAmount, 'email').value, facts.email);
    const badPhone = await action('collection_confirm', c, { ...facts, phone: '' });
    checkRetry(badPhone, 'collection_confirm', ['phone']);
    assert.match(badPhone.content, /R-010/);
    assert(human(badPhone), '连续规则拦截须提供人工入口');
    assert.equal(field(badPhone, 'paid').value, facts.paid);
    assert.equal(getTask(c).status, 'facts_ready');
    await action('collection_dispatch', c, confirmed, /阶段/);
  }
  if (!live) checkRetry(await action('collection_confirm', c, { ...facts, debtorType: '企业·公司', debtor: '蓝川' }), 'collection_confirm', ['debtor']);
  const selection = await action('collection_confirm', c, { ...facts, debtCause: '货物买卖', debtorType: '企业·公司',
    paymentAgreement: '有明确约定', collectionHistory: '催过对方表示资金困难' });
  assert.match(selection.content, /请补充具体付款日期.*协商.*电话谈判/);
  assert.equal(data(c).dueDate, '');
  assert.deepEqual(types(selection), ['actions']);
  assert.deepEqual(buttons(selection).map(b => b.plan || b.action), ['A','B','C','negotiation_from_task']);
  assert.match(selection.content, /最终提取清单[\s\S]*温和催款[\s\S]*律师函升级[\s\S]*立案准备[\s\S]*推荐 A/);
  assert.doesNotMatch(selection.content, /成功率|服务费/);
  if (!live) await action('collection_remind', c, {}, /选择/);
  assert.equal(data(c).letterDocId, undefined);
  const prepared = await action('collection_remind', c, { plan: 'C' });
  assert.equal(data(c).plan, 'C');
  assert.equal(getTask(c).status,'reminder_ready');
  if (live) console.log('REPORT', JSON.stringify(prepared.meta.trace));
  assert.deepEqual(types(prepared), ['actions', 'note', 'steps', 'deliverable']);
  assert.match(prepared.meta.cards[1].text, /核算摘要[\s\S]*100,000/);
  console.log('PASS 澄清先于核算、表单复用、当前方案先于报告与文档');
  const dispatch = { ...confirmed, docId: data(c).reminderDocId, to: facts.email };
  assert.match(content(dispatch.docId), /欠款成因：货物买卖[\s\S]*我们愿意一起商量/);
  console.log('PASS 开场与逐字金额、选项顺序、企业抬头、明确约定补日期、资金困难协商提醒');
  assert(content(dispatch.docId).includes(data(c).schedule.reminder));
  if (!live) {
    assert.match((await action('collection_dispatch', c, { ...dispatch, confirmed: false })).content, /R-002/);
    await action('collection_call', c, dispatch);
    assert.equal(getTask(c).status, 'reminder_ready');
    await action('collection_letter', c, {}, /阶段/);
    await action('collection_send', c, dispatch, /文书/);
    await action('collection_escalate', c, {}, /阶段/);
    console.log('PASS 人工确认、缺联系方式、覆盖金额、单独外呼与非法跳步');
  }
  const dual = await action('collection_dispatch', c, dispatch);
  assert.equal(used('call'), 1);
  assert(data(c).channels.phone.connected && data(c).channels.email.sent);
  if (!live) {
    const n = count();
    assert.equal((await action('collection_dispatch', c, dispatch)).id, dual.id);
    assert.equal(count(), n);
    assert.equal(used('call'), 1);
  }
  async function twice(kind, id, body = {}) {
    const view = await action(kind, id, body);
    const task = view.meta.taskId;
    const field = kind === 'collection_letter' ? 'letterDocId' : 'lawyerDocId';
    const first = buttons(view)[0];
    assert.match(view.content, /基本信息清单[\s\S]*收件地址 待提供/);
    assert.equal(first.action,'collection_document_confirm');
    assert(!data(task)[field]);
    if (!live) {
      await action(first.action,task,{version:first.version},/当前版本/);
      await action(first.action,task,{version:'forged',confirmed:true},/当前版本/);
    }
    const secondView = await action(first.action,task,{version:first.version,confirmed:true});
    const second = buttons(secondView)[0];
    assert.equal(view.content.split('\n\n')[0],secondView.content.split('\n\n')[0]);
    assert.notEqual(first.version,second.version);
    assert(!data(task)[field]);
    if (!live) {
      await action(first.action,task,{version:first.version,confirmed:true,nonce:1},/当前版本/);
      assert(!data(task)[field]);
    }
    await action(second.action,task,{version:second.version,confirmed:true});
    assert(data(task)[field]);
    assert.equal(data(task).checklist,null);
    assert.match(content(data(task)[field]), /收件地址：________/);
    return task;
  }
  await twice('collection_letter', c);
  const letter = data(c).letterDocId;
  if (!live) {
    await action('collection_dispatch', c, { ...dispatch, priorCallId: 'stale' }, /阶段/);
    const stale = await action('collection_remind', c, { different: true });
    assert.equal(buttons(stale).length, 0);
  }
  await action('collection_send', c, { ...dispatch, docId: letter });
  await twice('collection_escalate', c);
  console.log('PASS 暂定核算、方案 C 不跳步、正式函及律师函双重确认与版本绑定');
  const lawyer = data(c).lawyerDocId;
  for (const id of [dispatch.docId, data(c).channels.phone.docId, letter, lawyer]) {
    assert(content(id).includes(legal.fmtMoney(100000)));
    assert.doesNotMatch(content(id), /(?:利息|违约金|减免金额)[^\n。]{0,10}\d[.,\d]*\s*元/);
  }
  console.log('PASS 双轨、正式催款函、律师函草稿及付款日待确认保护');

  {
    // 审核只录入测试进程的内存工单。
    const send = { ...dispatch, docId: lawyer };
    if (!live) {
      await action('collection_send', c, send, /R-011/);
      await action('doc_seal', c, send, /R-011/);
    }
    const serial = content(lawyer).match(/编号：律函字.+/)[0];
    decide(db, data(c).lawyerReviewId, 'approve', '林律师', '青禾律师事务所', '执业编号甲');
    await action('workflow_review', c);
    await action('doc_seal', c, send);
    assert(content(lawyer).includes(serial));
    assert.equal(getTask(c).status, 'lawyer_letter_sealed');
    assert(!data(c).lawyerSentAt);
    if (!live) await action('filing_from_task', c, {}, /阶段/);
    await action('collection_send', c, send);
    await action('filing_from_task', c);
    const filing = { plaintiff: facts.creditor, defendant: facts.debtor, amount: facts.unpaid,
      cause: '买卖合同纠纷', court: '北京市朝阳区人民法院', facts: '被告尚欠货款', dueDate: '2026-01-01' };
    if (!live) {
      const bad = await action('filing_create', c, filing);
      assert(!JSON.stringify(bad.meta.cards).includes('预审通过'));
      checkRetry(bad, 'filing_create', ['materials', 'authority']);
      assert.equal(field(bad, 'facts').value, filing.facts);
      await action('filing_submit', c, { ...confirmed, filingId: bad.meta.filingId }, /材料/);
    }
    const complete = { ...filing, materials: '已核对', authority: '已核对' };
    const reviewed = await action('filing_create', c, complete);
    await action('filing_submit', c, { ...confirmed, filingId: reviewed.meta.filingId });
    assert.equal(getTask(c).status, 'filed');
    console.log('PASS 内存模拟审核、确认盖章、确认发送、立案预审与提交');
    if (!live) {
      const independent = await action('filing_create', '', complete);
      assert.equal(getTask(independent.meta.taskId).status, 'filing_materials_ready');
      console.log('PASS R-011 审核、盖章≠发送、预审缺项阻断、补正提交与独立立案');
      const related = await action('negotiation_strategy', c, strategy);
      assert(content(data(related.meta.taskId).outlineDocId).includes('已发送正式催款函'));
      assert.equal(getTask(c).status, 'filed');
    }
  }
  const nego = await message('请制定电话谈判大纲，协商分期还款。合同总额120000元，已付20000元，尚欠100000元。');
  assert(nego.cards.some(card => card.action === 'negotiation_strategy'), '应进入谈判表单');
  if (!live) {
    const bad = await action('negotiation_strategy', '', { ...strategy, phone: '123', counterpartyName: '对方负责人' });
    checkRetry(bad, 'negotiation_strategy', ['counterpartyName', 'phone']);
    assert.equal(field(bad, 'goal').value, strategy.goal);
    assert.equal(field(bad, 'amount').value, strategy.amount);
    assert.match(bad.content, /R-010/);
    const badDate = await action('negotiation_strategy', '', { ...strategy, dueDate: '2026-02-30' });
    checkRetry(badDate, 'negotiation_strategy', ['dueDate']);
  }
  const suggestions = { negotiationGoal: '先收部分', negotiationAttitude: '拖延', bottomLineType: '可分期' };
  if (!live) checkRetry(await action('negotiation_strategy', '', { ...strategy, ...suggestions, goal: '', concession: '', bottomLine: '' }),
    'negotiation_strategy', ['goal', 'concession', 'bottomLine']);
  const outline = await action('negotiation_strategy', '', { ...strategy, ...suggestions });
  assert.match(outline.meta.cards[1].text, /先收部分、拖延、可分期.*核实首笔付款/);
  assert.equal(data(outline.meta.taskId).goal, strategy.goal);
  assert.equal(data(outline.meta.taskId).attitude, strategy.attitude);
  assert.equal(data(outline.meta.taskId).terms, undefined);
  console.log('PASS 谈判偏好仅作建议，不覆盖已确认参数或形成协议条件');
  assert.deepEqual(types(outline), ['actions', 'note', 'deliverable']);
  assert.match(outline.meta.cards[1].text, /谈判大纲/);
  const n = outline.meta.taskId;
  const call = { ...confirmed, outlineDocId: data(n).outlineDocId };
  if (!live) {
    await action('negotiation_strategy', n, { ...strategy, goal: '书面确认分期偿还' });
    await action('negotiation_call', n, call, /当前版本/);
    call.outlineDocId = data(n).outlineDocId;
    assert.match((await action('negotiation_call', n, { ...call, confirmed: false })).content, /R-002/);
  }
  const dial = await action('negotiation_call', n, call);
  const callId = dial.meta.callId;
  for (const value of [120000, 20000, 100000]) assert(data(n).transcript.includes(legal.fmtMoney(value)));
  const minutes = await action('negotiation_analyze', n, { callId });
  assert.deepEqual(types(minutes), ['form', 'note', 'deliverable']);
  assert.match(minutes.meta.cards[1].text, /通话纪要/);
  assert(data(n).consensus.explicit && data(n).minutesCallId === callId);
  if (!live) {
    const missing = await action('negotiation_agreement', n);
    assert(missing.meta.incomplete && !data(n).agreementDocId);
    const retry = await action('negotiation_terms', n, { ...terms, callId, firstDate: '' });
    checkRetry(retry, 'negotiation_terms', ['firstDate']);
    assert.equal(field(retry, 'firstPay').value, terms.firstPay);
    assert.equal(field(retry, 'restDate').value, terms.restDate);
    assert.equal(retry.meta.cards[0].callId, callId);
    console.log('PASS R-010 与日期错误只标错项，保留有效输入和本次外呼版本');
    assert(!data(n).termsConfirmed);
  }
  await action('negotiation_terms', n, { ...terms, callId });
  await action('negotiation_agreement', n);
  const agreementId = data(n).agreementDocId;
  for (const t of ['42,000.00', '58,000.00', '100,000.00', terms.firstDate, terms.restDate]) assert(content(agreementId).includes(t));
  console.log('PASS 确认大纲、外呼、绑定纪要、确认条件、生成协议，120000/20000/100000 一致');
  await action('collection_send', n, { ...dispatch, docId: agreementId });
  assert.equal(getTask(n).status, 'agreement');
  assert(data(n).agreementSentAt);
  if (live) {
    const calls = db.prepare('SELECT scene,tier,model,latency_ms,ok,fallback FROM llm_logs').all();
    console.log('LLM', JSON.stringify(calls));
    assert.equal(calls.filter(r => r.scene === 'route' && r.ok).length, 2);
    assert(calls.some(r => r.scene === 'collection' && r.ok));
    return;
  }
  const other = await action('negotiation_strategy', '', { ...strategy, attitude: '明确拒绝' });
  const t = other.meta.taskId;
  const no = await action('negotiation_call', t, { ...confirmed, outlineDocId: data(t).outlineDocId });
  const ref = { callId: no.meta.callId };
  const snapshot = data(t);
  db.prepare('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify({ ...snapshot, transcript: '' }), t);
  await action('negotiation_analyze', t, ref);
  assert.equal(getTask(t).status, 'transcript_pending');
  await action('negotiation_analyze', t, { ...ref, transcript: snapshot.transcript });
  await action('negotiation_agreement', t, {}, /共识/);
  assert(!legal.analyzeTranscript('我方：我承诺还款10万元\n对方：考虑一下').consensus.explicit);
  assert.deepEqual(legal.analyzeTranscript('对方：我承诺支付4.2万元，余款58,000元').consensus.amounts, [42000, 58000]);
  console.log('PASS 协议发送不串阶段、缺转写停留、拒绝及我方建议不构成共识');
  console.log('PASS 报告结论、规则依据、测算、风险与单问，播报序列和折叠摘要字段');
  const partial = (await message('请催款，合同总额12万元，已付2万元，尚欠10万元')).taskId;
  await action('collection_confirm', partial, { ...facts, debtCause: '货物买卖', paymentAgreement: '有明确约定', dueDate: '2025-01-01' });
  const gentle = await action('collection_remind', partial, { plan: 'A' });
  assert.equal(data(partial).plan, 'A');
  assert.match(gentle.meta.cards[1].text, /以实际凭证\/法院认定为准/);
  const incomplete = { ...dispatch, docId: data(partial).reminderDocId, attitude: '未接通' };
  await action('collection_dispatch', partial, incomplete);
  assert.equal(getTask(partial).status, 'reminder_ready');
  const { email, phone } = data(partial).channels;
  assert(email.sent && !phone.connected);
  await action('collection_letter', partial, {}, /阶段/);
  const prior = count();
  await action('collection_dispatch', partial, { ...incomplete, timestamp: 1 });
  assert.equal(prior, count());
  await action('collection_dispatch', partial, { ...incomplete, priorCallId: phone.id, attitude: '愿意协商' });
  assert.equal(count(), prior + 1);
  assert.deepEqual(data(partial).channels.email, email);
  assert.equal(getTask(partial).status, 'reminder_sent');
  assert(data(partial).interestDetail.waiver > 0);
  console.log('PASS 邮件成功、电话未通时停留，R-004 去重，重拨不重发邮件');
  token = (await post('users/login', { phone: '13800000002', code: '123456' })).token;
  convId = (await post('conversations')).conversation.id;
  const emailFailure = (await message('请帮我催款，合同总额12万元，已付2万元，尚欠10万元，联系人林明，债权人：青禾供应有限公司，债务人：蓝川贸易有限公司')).taskId;
  assert.equal(data(emailFailure).contact, facts.contact);
  assert.equal(data(emailFailure).creditor, facts.creditor);
  await action('collection_confirm', emailFailure, { account: facts.account, email: facts.email, phone: facts.phone });
  await action('collection_remind', emailFailure, { plan: 'A' });
  const send = { ...dispatch, docId: data(emailFailure).reminderDocId };
  db.exec("CREATE TEMP TRIGGER fail_mail BEFORE INSERT ON evidence WHEN NEW.name='首轮提醒邮件' BEGIN SELECT RAISE(ABORT, 'mail'); END");
  const bounced = await action('collection_dispatch', emailFailure, send);
  db.exec('DROP TRIGGER fail_mail');
  const saved = data(emailFailure).channels;
  assert(saved.phone.connected && !saved.email.sent);
  assert.equal(db.prepare('SELECT sent_at FROM documents WHERE id=?').get(send.docId).sent_at || '', '');
  const [again] = buttons(bounced);
  assert.equal(again.priorEmailId, saved.email.id);
  const before = [count(), used('call')];
  await action('collection_dispatch', emailFailure, send);
  assert.deepEqual([count(), used('call')], before);
  await action('collection_dispatch', emailFailure, { ...again, ...confirmed });
  await action('collection_dispatch', emailFailure, { ...again, ...confirmed });
  assert.equal(getTask(emailFailure).status, 'reminder_sent');
  assert.deepEqual([count(), used('call')], [before[0] + 1, before[1]]);
  assert.deepEqual(data(emailFailure).channels.phone, saved.phone);
  console.log('PASS 邮件失败只回滚邮件，复用电话结果，重复补发只写一次证据');
  db.prepare("UPDATE usage_quota SET used=5 WHERE kind='call'").run();
  const limited = (await message('请催款，合同总额12万元，已付2万元，尚欠10万元')).taskId;
  await action('collection_confirm', limited, facts);
  await action('collection_remind', limited, { plan: 'A' });
  const noQuota = await action('collection_dispatch', limited, { ...dispatch, docId: data(limited).reminderDocId });
  assert(data(limited).channels.email.sent);
  assert.match(data(limited).channels.phone.error, /额度|权益/);
  assert.equal(buttons(noQuota)[0].phoneOnly, true);
  db.prepare("UPDATE usage_quota SET used=1 WHERE kind='call'").run();
  await action('collection_dispatch', limited, { ...buttons(noQuota)[0], ...confirmed });
  assert.equal(getTask(limited).status, 'reminder_sent');
  console.log('PASS 额度不足保留邮件成功记录，额度恢复后只重拨电话');
  convId = (await post('conversations')).conversation.id;
  const personal = (await message('请催款，合同总额12万元，已付2万元，尚欠10万元')).taskId;
  const proposed = { ...facts, debtorType: '个人', debtor: '林明', debtCause: '其他', debtCauseOther: '技术咨询费',
    paymentAgreement: '没有书面约定', collectionHistory: '催过对方拒绝或不回应', dueDate: '2025-02-01' };
  for (const debtor of ['对方负责人', facts.debtor]) {
    const rejected = await action('collection_confirm', personal, { ...proposed, debtor });
    checkRetry(rejected, 'collection_confirm', ['debtor']);
    assert.match(rejected.content, /R-010/);
  }
  checkRetry(await action('collection_confirm', personal, { ...proposed, debtCauseOther: '' }), 'collection_confirm', ['debtCauseOther']);
  const refused = await action('collection_confirm', personal, proposed);
  assert.match(refused.content, /正式催款函、律师函/);
  assert.deepEqual(buttons(refused).map(b => b.plan || b.action), ['A','B','C','negotiation_from_task']);
  const linkedForm = await action('negotiation_from_task', personal);
  const plan = await action('collection_remind', personal, { plan: 'B' });
  assert(human(plan));
  assert.equal(data(personal).plan, 'B');
  assert.match(plan.meta.cards[1].text, /欠款成因：技术咨询费.*利息起算需另行确认/);
  const p = data(personal);
  assert.equal(p.interestDetail.days, 0);
  for (const doc of [content(p.reminderDocId), legal.genCollectionLetter(p), legal.genLawyerLetter(p)]) {
    assert.match(doc, /欠款成因：技术咨询费/);
    assert.doesNotMatch(doc, /贵司|购销合同|利息.{0,15}元|违约金.{0,15}元/);
  }
  assert.match(linkedForm.content, /已确认的事实.*2025-02-01/);
  const linked = await action('negotiation_strategy', personal, { ...strategy, debtor: p.debtor, dueDate: p.dueDate });
  assert.doesNotMatch(content(data(linked.meta.taskId).outlineDocId), /贵司|利息：[\d,]/);
  console.log('PASS 个人 R-010、其他成因、拒绝后提示升级不跳步、无书面约定不计息并传至关联谈判');

  const skipped = (await message('请催款，合同总额12万元，已付2万元，尚欠10万元')).taskId;
  const skip = { debtCause: '暂不提供', debtorType: '暂不提供', paymentAgreement: '暂不提供', collectionHistory: '暂不提供' };
  checkRetry(await action('collection_confirm', skipped, { ...facts, ...skip, phone: '' }), 'collection_confirm', ['phone']);
  const fileId = 'file_intake';
  db.prepare('INSERT INTO files (id,user_id,name,mime,size,text,path,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(fileId, getTask(skipped).user_id, '付款凭证.txt', 'text/plain', 50, '已付3万元，付款日期2025年2月1日', '', Date.now());
  const attached = { ...facts, ...skip, fileIds: [fileId], dueDate: '2025-02-01' };
  const mismatch = await action('collection_confirm', skipped, attached);
  checkRetry(mismatch, 'collection_confirm', ['paid']);
  assert.equal(field(mismatch, 'paid').value, 20000);
  assert.equal(mismatch.meta.cards[0].intake.materials[0].facts.paid, 30000);
  assert.equal(getTask(skipped).status, 'facts_ready');
  await action('collection_confirm', skipped, { ...attached, materialChecks: { [fileId]: { paid: '20000' } } });
  assert.equal(getTask(skipped).status, 'facts_confirmed');
  for (const k of Object.keys(skip)) assert.equal(data(skipped)[k], '待补充');
  assert.deepEqual(data(skipped).files, ['付款凭证.txt']);
  console.log('PASS 全跳过仍校验联系方式、材料冲突保留输入并逐项确认、跳过项记待补充');
  convId = (await post('conversations')).conversation.id;
  // 不使用真实证件或外部存储。口述、材料与用户确认分别保留口径。
  const abnormalFile = 'file_anomaly';
  db.prepare('INSERT INTO files (id,user_id,name,mime,size,text,path,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(abnormalFile, getTask(skipped).user_id, '合同.txt', 'text/plain', 100,
      '债务人：青云贸易有限公司，合同总额14万元，已付3万元，付款日期2025年5月2日，身份证号：12345', '', Date.now());
  async function ask(content, fileIds = []) {
    convId = (await post('conversations')).conversation.id;
    return (await post('conversations/' + convId + '/messages', { content, fileIds })).assistant_message;
  }
  const conflict = await ask('请催款，债务人：蓝川贸易有限公司，合同总额12万元，已付2万元，付款日期2025年3月1日', [abnormalFile]);
  const alerts = conflict.meta.cards[0].intake.alerts.join(' ');
  for (const match of ['付款日期不一致','证件号格式异常','合同总额不一致','债务人不一致']) assert(alerts.includes(match), match);
  assert(!alerts.includes('12345'));
  assert.match(conflict.content,/暂定核算/);
  const corrected = { ...facts, total: 140000, paid: 30000, unpaid: 110000, debtor: '青云贸易有限公司', dueDate: '2025-05-02' };
  const id = conflict.meta.taskId;
  assert.match((await action('collection_confirm',id,corrected)).content,/R-001/);
  assert.equal(getTask(id).status,'facts_ready');
  const revised = await action('collection_confirm',id,{ ...corrected, excludeInvalidId: true });
  assert.match(revised.content,/已按确认值重算[\s\S]*140,000.00 元 − 30,000.00 元 = 110,000.00 元[\s\S]*120,000.00 元 → 140,000.00 元/);
  assert.equal(data(id).unpaid,110000);
  assert.match(revised.content,/暂按.*待确认/);
  console.log('PASS 四类异常、证件号排除确认、暂定重算和差异、保守情形标注');
  const directId = await twice('lawyer_letter_create', '', { creditor: facts.creditor, debtor: facts.debtor,
    amount: 80000, email: facts.email, account: '' });
  assert.match(data(directId).verifiedLists[0].text,/已付 待提供/);
  assert.match(content(data(directId).lawyerDocId), /收款账户 ________/);
  console.log('PASS 独立律师函双重确认、可选字段留空');
  for (const question of ['什么是欠款催告？','民法典第五百七十七条是什么？','有无欠款类案？']) {
    const answer = await ask(question);
    assert.equal(answer.meta.intent,'consult');
    assert(!types(answer).includes('form'));
    assert.match(answer.content,/^\*\*结论[\s\S]*依据[\s\S]*适用提示[\s\S]*下一步建议[\s\S]*仅供参考/);
  }
  const known = await ask('请催款，合同总额12万元，已付2万元，付款日期2025年5月2日');
  assert.doesNotMatch(known.content,/暂定核算/);
  const clarify = await ask('我遇到欠款纠纷怎么办？');
  assert.equal(clarify.meta.cards[0].action,'consult_clarify');
  const help = await ask('请转真人律师');
  const apply = human(help);
  assert(apply);
  const ticket = await post('actions/expert_review', { convId, question: apply.question });
  const againTicket = await post('actions/expert_review', { convId, question: apply.question });
  assert.equal(ticket.reviewId,againTicket.reviewId);
  assert.equal(db.prepare('SELECT status FROM expert_reviews WHERE id=?').get(ticket.reviewId).status,'pending');
  console.log('PASS 直答与案情分流、主动转人工仅登记、待分配工单复用');

  const high = await action('negotiation_strategy', '', { ...strategy, total: 520000, amount: 500000, unpaid: 500000 });
  assert(human(high));
  const h = high.meta.taskId;
  const entry = await post('actions/expert_review', { convId, taskId: h });
  assert.equal(entry.reviewId, data(h).reviewId);
  assert.match(entry.message.content,/待分配/);
  const highCall = { ...confirmed, outlineDocId: data(h).outlineDocId, amount: 1, expertApproved: true };
  assert.match((await action('negotiation_call', h, highCall)).content, /R-008/);
  decide(db, data(h).reviewId, 'approve', '林专家');
  await action('negotiation_call', h, highCall);
  assert.equal(getTask(h).status, 'negotiation_called');
  assert(!content(data(h).outlineDocId).includes(require('./rules').MANUAL_DRAFT));
  const commitment = legal.analyzeTranscript('对方：我承诺首期先付42%，余款于2027年4月1日付清').consensus;
  assert.equal(commitment.firstPercent, '42');
  assert.deepEqual(commitment.dates, ['2027-04-01']);
  assert.equal(legal.extractDueDate('签约日期2026-01-01，付款日期3月4日'), '');
  assert.equal(legal.extractDueDate('签约日期2026-01-01，付款日期2026年3月4日'), '2026-03-04');
  assert.deepEqual(playbook.schedule(new Date('2026-12-30T18:00:00Z')),
    { start: '2026-12-31', reminder: '2027-01-03', escalation: '2027-01-07' });
  console.log('PASS R-008 工单审批与伪造拦截、签约日期分离、北京时间 D+3/D+7');
}
server.once('listening', async () => {
  try { await run(); console.log('PASS workflow', live ? 'live' : 'offline'); }
  catch (e) { console.error('FAIL', e.stack); process.exitCode = 1; }
  finally { server.close(); }
});
