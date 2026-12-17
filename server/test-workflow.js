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
else for (const k of ['LLM_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];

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
    if (live) console.log('TRACE', JSON.stringify(m.meta.trace));
    return m.meta;
  }
  async function action(kind, taskId, fields = {}, reject) {
    const r = await post('actions/' + kind, { taskId, convId, ...fields }, reject);
    if (reject) return;
    assert.equal(r?.message?.role, 'assistant', '动作返回失败 ' + kind);
    const m = r.message;
    const meta = m.meta;
    if (meta.draft) {
      assert(!live, kind + ' 被拦截');
      return m;
    }
    const id = meta.taskId || taskId;
    const row = getTask(id);
    const d = data(id);
    assert.equal(row.status, d.flow.stage);
    assert.equal(row.status, d.flow.history.at(-1).stage);
    if (d.total === facts.total || d.unpaid === facts.unpaid) checkMoney(d);
    if (live) console.log(meta.trace.map(t => t.code + '/' + t.via).join(' → '), kind, row.status, d.total, d.paid, d.unpaid);
    return m;
  }
  token = (await post('users/login', { phone: '13800000001', code: '123456' })).token;
  const initial = await message('请帮我催款，合同总额120000元，已付20000元，尚欠100000元，付款日期尚待确认');
  const c = initial.taskId;
  assert(c && getTask(c).status === 'facts_ready');
  checkMoney(data(c));
  if (!live) {
    await action('collection_confirm', c, { ...facts, unpaid: 99999 }, /R-005/);
    await action('collection_confirm', c, { ...facts, phone: '' }, /R-010/);
    await action('collection_dispatch', c, confirmed, /阶段/);
  }
  await action('collection_confirm', c, facts);
  assert.equal(data(c).letterDocId, undefined);
  await action('collection_remind', c);
  const dispatch = { ...confirmed, docId: data(c).reminderDocId, to: facts.email };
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
  await action('collection_letter', c);
  const letter = data(c).letterDocId;
  if (!live) await action('collection_remind', c, { different: true }, /阶段/);
  await action('collection_send', c, { ...dispatch, docId: letter });
  await action('collection_escalate', c);
  const lawyer = data(c).lawyerDocId;
  for (const id of [dispatch.docId, data(c).channels.phone.docId, letter, lawyer]) {
    assert(content(id).includes(legal.fmtMoney(100000)));
    assert.doesNotMatch(content(id), /(?:利息|违约金|减免金额)[^\n。]{0,10}\d[.,\d]*\s*元/);
  }
  console.log('PASS 双轨、正式催款函、律师函草稿及付款日待确认保护');

  if (!live) {
    const send = { ...dispatch, docId: lawyer };
    await action('collection_send', c, send, /R-011/);
    await action('doc_seal', c, send, /R-011/);
    const serial = content(lawyer).match(/编号：律函字.+/)[0];
    decide(db, data(c).lawyerReviewId, 'approve', '林律师', '青禾律师事务所', '执业编号甲');
    await action('workflow_review', c);
    await action('doc_seal', c, send);
    assert(content(lawyer).includes(serial));
    assert.equal(getTask(c).status, 'lawyer_letter_sealed');
    assert(!data(c).lawyerSentAt);
    await action('filing_from_task', c, {}, /阶段/);
    await action('collection_send', c, send);
    await action('filing_from_task', c);
    const filing = { plaintiff: facts.creditor, defendant: facts.debtor, amount: facts.unpaid,
      cause: '买卖合同纠纷', court: '北京市朝阳区人民法院', facts: '被告尚欠货款', dueDate: '2026-01-01' };
    const bad = await action('filing_create', c, filing);
    assert(!JSON.stringify(bad.meta.cards).includes('预审通过'));
    const submit = { ...confirmed, filingId: bad.meta.filingId };
    await action('filing_submit', c, submit, /材料/);
    const complete = { ...filing, materials: '已核对', authority: '已核对' };
    await action('filing_create', c, complete);
    await action('filing_submit', c, submit);
    assert.equal(getTask(c).status, 'filed');
    const independent = await action('filing_create', '', complete);
    assert.equal(getTask(independent.meta.taskId).status, 'filing_materials_ready');
    console.log('PASS R-011 审核、盖章≠发送、预审缺项阻断、补正提交与独立立案');
    const related = await action('negotiation_strategy', c, strategy);
    assert(content(data(related.meta.taskId).outlineDocId).includes('已发送正式催款函'));
    assert.equal(getTask(c).status, 'filed');
  }
  const nego = await message('请制定电话谈判大纲，协商分期还款。合同总额120000元，已付20000元，尚欠100000元。');
  assert(nego.cards.some(card => card.action === 'negotiation_strategy'), '应进入谈判表单');
  const outline = await action('negotiation_strategy', '', strategy);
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
  await action('negotiation_analyze', n, { callId });
  assert(data(n).consensus.explicit && data(n).minutesCallId === callId);
  if (!live) {
    const missing = await action('negotiation_agreement', n);
    assert(missing.meta.incomplete && !data(n).agreementDocId);
    await action('negotiation_terms', n, { ...terms, callId, firstDate: '' });
    assert(!data(n).termsConfirmed);
  }
  await action('negotiation_terms', n, { ...terms, callId });
  await action('negotiation_agreement', n);
  const agreementId = data(n).agreementDocId;
  for (const t of ['42,000.00', '58,000.00', '100,000.00', terms.firstDate, terms.restDate]) assert(content(agreementId).includes(t));
  console.log('PASS 确认大纲、外呼、绑定纪要、确认条件、生成协议，120000/20000/100000 一致');
  if (live) {
    console.log('LLM', JSON.stringify(db.prepare('SELECT scene,tier,model,latency_ms,ok,fallback FROM llm_logs').all()));
    return;
  }
  await action('collection_send', n, { ...dispatch, docId: agreementId });
  assert.equal(getTask(n).status, 'agreement');
  assert(data(n).agreementSentAt);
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
  const partial = (await message('请催款，合同总额12万元，已付2万元，尚欠10万元')).taskId;
  await action('collection_confirm', partial, { ...facts, dueDate: '2025-01-01' });
  await action('collection_remind', partial);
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
  const high = await action('negotiation_strategy', '', { ...strategy, total: 520000, amount: 500000, unpaid: 500000 });
  const h = high.meta.taskId;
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
