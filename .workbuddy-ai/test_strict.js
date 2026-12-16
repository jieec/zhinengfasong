'use strict';
/* 严格复刻回归测试：多 Agent / 阶梯式催款 / 谈判闭环 / 条款问答 / 套餐额度 / 证据链 */
const BASE = 'http://127.0.0.1:8787/api/v1';
let token = '';
let pass = 0; const fails = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fails.push(name + (extra ? ' :: ' + String(extra).slice(0, 220) : '')); console.log('  ✗ ' + name + (extra ? ' :: ' + String(extra).slice(0, 220) : '')); }
}
async function call(method, path, body, raw) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch (_) {}
  if (raw) return { status: r.status, text, json: j };
  return { status: r.status, code: j ? j.code : -1, data: j ? j.data : null, message: j ? j.message : text };
}
const cardsOf = (r) => (r.data && r.data.message && r.data.message.meta && r.data.message.meta.cards) || [];
const msgText = (r) => (r.data && r.data.message && r.data.message.content) || '';
const traceOf = (r) => (r.data && r.data.trace) || (r.data && r.data.message && r.data.message.meta && r.data.message.meta.trace) || [];

(async () => {
  console.log('== 1. Agent 注册表 ==');
  let r = await call('GET', '/agents');
  const agents = (r.data && r.data.agents) || [];
  const codes = agents.map((a) => a.code);
  ok(agents.length === 10, '共 10 个 Agent', agents.length);
  ['RouterAgent', 'ReviewAgent', 'CollectionAgent', 'NegotiationInfoCollectAgent', 'NegotiationAgent', 'LawyerLetterAgent', 'ContractReviewAgent', 'FilingAgent', 'ConsultAgent', 'LaborAgent'].forEach((c) => ok(codes.includes(c), '包含 ' + c));

  console.log('== 2. 登录与额度 ==');
  const phone = '139' + String(Date.now()).slice(-8);
  r = await call('POST', '/users/login', { phone, code: '123456' });
  token = r.data.token;
  ok(!!token, '登录成功');
  r = await call('GET', '/quota');
  ok(r.code === 0 && r.data.quota.plan === 'free', '初始为免费版额度', JSON.stringify(r.data && r.data.quota && r.data.quota.plan));
  const q0 = Object.fromEntries(r.data.quota.items.map((i) => [i.kind, i]));
  ok(q0.seal.limit === 2 && q0.contract.limit === 5 && q0.call.limit === 5 && q0.complaint.limit === 2, '免费版额度 seal2/contract5/call5/complaint2', JSON.stringify(q0));

  console.log('== 3. 智能催款：事实抽取 + 阶梯路径 ==');
  r = await call('POST', '/conversations', { title: '严格复刻测试' });
  const convId = r.data.conversation.id;
  r = await call('POST', `/conversations/${convId}/messages`, { content: '对方公司北京某某商贸有限公司拖欠我司货款 25400 元，合同总额 70000 已付 44600，约定 2026-10-01 付款，请帮我催款。' });
  ok(r.code === 0 && r.data.intent === 'collection', '意图识别为 collection', r.data && r.data.intent);
  const tr = (r.data.assistant_message.meta.trace) || [];
  const tCodes = tr.map((s) => s.code || s.agent);
  ok(tCodes.includes('RouterAgent') && tCodes.includes('CollectionAgent'), 'trace 含 RouterAgent → CollectionAgent', JSON.stringify(tCodes));
  const cards1 = r.data.assistant_message.meta.cards || [];
  const steps1 = cards1.find((c) => c.type === 'steps');
  ok(!!steps1 && steps1.steps.length === 5 && steps1.steps[0].status === 'done' && steps1.steps[1].status === 'active', '阶梯式催款路径 5 步且状态正确', JSON.stringify(steps1 && steps1.steps));
  const form1 = cards1.find((c) => c.type === 'form');
  ok(!!form1 && form1.action === 'collection_confirm' && form1.taskId, '生成欠款确认表单');
  const collectionTaskId = form1.taskId;
  ok(/违约金/.test(r.data.assistant_message.content), '回复含违约金明细');

  console.log('== 4. 确认信息 → 催款函 + 利息/违约金 ==');
  r = await call('POST', '/actions/collection_confirm', { convId, taskId: collectionTaskId, creditor: '智数科技有限公司', debtor: '北京某某商贸有限公司', total: 70000, paid: 44600, dueDate: '2026-10-01', account: '中国工商银行北京中关村支行 0200 0012 0920 0000 888', email: 'finance@debtor-demo.com' });
  ok(r.code === 0, 'collection_confirm 成功', r.message);
  ok(/逾期利息/.test(msgText(r)) && /违约金/.test(msgText(r)) && /合计应付款项/.test(msgText(r)), '摘要含逾期利息/违约金/合计', msgText(r));
  ok(traceOf(r).some((s) => s.code === 'CollectionAgent'), '动作 trace 归属 CollectionAgent', JSON.stringify(traceOf(r).map((s) => s.code)));
  const cards2 = cardsOf(r);
  const letterDoc = cards2.find((c) => c.type === 'deliverable' && c.docType === '催款函');
  ok(!!letterDoc, '生成催款函文书');
  ok(cards2.some((c) => c.type === 'steps'), '附带阶梯进度卡');

  console.log('== 5. 首轮友好提醒（5% 减免） ==');
  r = await call('POST', '/actions/collection_remind', { convId, taskId: collectionTaskId });
  ok(r.code === 0, 'collection_remind 成功', r.message);
  ok(/5%/.test(msgText(r)) && /减免/.test(msgText(r)), '提醒含 5% 减免', msgText(r));
  const remindDoc = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '首轮催款提醒');
  ok(!!remindDoc, '生成首轮提醒方案文书');
  let dr = await call('GET', `/documents/${remindDoc.docId}`);
  ok(dr.data.document.content.includes('邮件正文') && dr.data.document.content.includes('电话提醒话术') && dr.data.document.content.includes('D+7'), '提醒方案含邮件正文/电话话术/阶梯节奏');

  console.log('== 6. 邮件 + AI 外呼双轨 ==');
  r = await call('POST', '/actions/collection_dispatch', { convId, taskId: collectionTaskId, docId: remindDoc.docId, to: 'finance@debtor-demo.com' });
  ok(r.code === 0, 'collection_dispatch 成功', r.message);
  ok(/双轨/.test(msgText(r)) && /录音编号/.test(msgText(r)) && /下次跟进日期/.test(msgText(r)), '双轨跟进摘要完整', msgText(r));
  const dispSteps = cardsOf(r).find((c) => c.type === 'steps');
  ok(!!dispSteps && dispSteps.steps.length === 4, '双轨执行过程 4 步');
  const callDoc = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '外呼录音转写');
  ok(!!callDoc, '生成外呼录音转写文书');
  dr = await call('GET', `/documents/${callDoc.docId}`);
  ok(/录音文件/.test(dr.data.document.content) && /通话转写/.test(dr.data.document.content) && /00:/.test(dr.data.document.content), '外呼记录含录音文件/转写');
  r = await call('GET', '/quota');
  const qCall = r.data.quota.items.find((i) => i.kind === 'call');
  ok(qCall.used === 1, '外呼扣减电话额度 1 次', qCall.used);
  r = await call('GET', '/evidence');
  ok(r.data.evidence.some((e) => e.kind === '通话录音'), '证据链含通话录音');
  ok(r.data.evidence.some((e) => e.kind === '送达记录'), '证据链含送达记录');

  console.log('== 7. 升级律师函 + 电子签章额度 ==');
  r = await call('POST', '/actions/collection_escalate', { convId, taskId: collectionTaskId });
  ok(r.code === 0, 'collection_escalate 成功', r.message);
  const lawyerDoc = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '律师函');
  ok(!!lawyerDoc, '升级生成律师函');
  r = await call('POST', '/actions/doc_seal', { convId, taskId: collectionTaskId, docId: lawyerDoc.docId });
  ok(r.code === 0 && /盖章律师函额度：1\/2/.test(msgText(r)), '首次盖章扣减额度 1/2', msgText(r));
  r = await call('POST', '/actions/doc_seal', { convId, taskId: collectionTaskId, docId: lawyerDoc.docId });
  ok(r.code === 0, '重复盖章已盖章文书不重复扣减', r.message);
  r = await call('GET', '/quota');
  ok(r.data.quota.items.find((i) => i.kind === 'seal').used === 1, '盖章额度仍为 1');

  console.log('== 8. 电话谈判：信息收集 → 双重校验 → 大纲 ==');
  r = await call('POST', '/actions/negotiation_from_task', { convId, taskId: collectionTaskId });
  ok(r.code === 0, 'negotiation_from_task 返回信息收集表单', r.message);
  const negoForm = cardsOf(r).find((c) => c.type === 'form');
  ok(!!negoForm && negoForm.action === 'negotiation_strategy', '表单动作为 negotiation_strategy');
  const fnames = (negoForm.fields || []).map((f) => f.name);
  ok(['counterpartyName', 'phone', 'attitude', 'bottomLine', 'concession', 'goal'].every((n) => fnames.includes(n)), '含姓名/电话/态度/底线/让步/目标', fnames.join(','));
  ok(negoForm.fields.find((f) => f.name === 'counterpartyName').value === '', '联系人姓名不自动编造');
  ok(/债务人：北京某某商贸有限公司/.test(negoForm.description) && /尚欠金额/.test(negoForm.description), '已识别字段在表单说明中提示，避免重复填写', negoForm.description);
  ok(traceOf(r).some((s) => s.code === 'NegotiationInfoCollectAgent'), 'trace 归属 NegotiationInfoCollectAgent', JSON.stringify(traceOf(r).map((s) => s.code)));

  r = await call('POST', '/actions/negotiation_strategy', { convId, taskId: collectionTaskId, counterpartyName: '对方负责人', phone: '13800138000', scenario: '货款催收', amount: 25400, goal: '7 日内付清' });
  ok(r.status === 400 && /内容校验/.test(r.message), '占位称呼被内容校验拦截', r.message);
  r = await call('POST', '/actions/negotiation_strategy', { convId, taskId: collectionTaskId, counterpartyName: '李强', phone: '12345', scenario: '货款催收', amount: 25400, goal: '7 日内付清' });
  ok(r.status === 400 && /联系方式校验/.test(r.message), '非法电话被联系方式校验拦截', r.message);

  r = await call('POST', '/actions/negotiation_strategy', { convId, taskId: collectionTaskId, counterpartyName: '李强', counterpartyTitle: '财务总监', phone: '13800138000', scenario: '货款催收', amount: 25400, attitude: '愿意协商', goal: '7 日内付清全部欠款并书面确认', bottomLine: '至少先付 30% 并书面确认余款', concession: '可减免 5% 违约金，最多分 3 期' });
  ok(r.code === 0, 'negotiation_strategy 成功', r.message);
  ok(traceOf(r).some((s) => s.code === 'NegotiationAgent'), 'trace 归属 NegotiationAgent');
  const outlineDoc = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '谈判大纲');
  ok(!!outlineDoc, '生成谈判大纲文书');
  dr = await call('GET', `/documents/${outlineDoc.docId}`);
  const oc = dr.data.document.content;
  ok(['身份信息', '事实陈述', '法律依据', '沟通诉求', '协商底线', '外呼参数'].every((k) => oc.includes(k)), '大纲含五大要素与外呼参数', oc.slice(0, 200));
  ok(/calleeName/.test(oc) && /retryPolicy/.test(oc), '大纲含结构化外呼 JSON 参数');

  console.log('== 9. 外呼 → 纪要 → 还款协议 ==');
  r = await call('POST', '/actions/negotiation_call', { convId, taskId: collectionTaskId, retry: 1 });
  ok(r.code === 0, 'negotiation_call 成功', r.message);
  ok(/AI 外呼/.test(msgText(r)) && /通话结果/.test(msgText(r)), '外呼结果摘要', msgText(r));
  ok(cardsOf(r).some((c) => c.type === 'steps'), '外呼执行过程步骤卡');
  r = await call('GET', '/quota');
  ok(r.data.quota.items.find((i) => i.kind === 'call').used === 2, '电话额度累计 2 次');

  r = await call('POST', '/actions/negotiation_analyze', { convId, taskId: collectionTaskId });
  ok(r.code === 0, 'negotiation_analyze 复用外呼转写', r.message);
  ok(/通话纪要/.test(msgText(r)) && /后续行动建议/.test(msgText(r)), '纪要含后续行动建议', msgText(r));
  const actBtns = (cardsOf(r).find((c) => c.type === 'actions') || {}).buttons || [];
  ok(actBtns.some((b) => b.action === 'negotiation_agreement'), '提供“生成书面还款协议”动作', JSON.stringify(actBtns.map((b) => b.action)));

  r = await call('POST', '/actions/negotiation_agreement', { convId, taskId: collectionTaskId });
  ok(r.code === 0, 'negotiation_agreement 成功', r.message);
  const agreeDoc = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '还款协议');
  ok(!!agreeDoc, '生成还款协议');
  dr = await call('GET', `/documents/${agreeDoc.docId}`);
  ok(/还款协议/.test(dr.data.document.content) && /违约责任/.test(dr.data.document.content) && /减免/.test(dr.data.document.content), '协议含还款安排/减免/违约责任');

  console.log('== 10. 合同审查 + 条款问答 ==');
  const contractText = '甲方：智数科技有限公司 乙方：北京某某商贸有限公司。乙方应于验收合格后 10 个工作日内支付货款。甲方有权随时单方解除本合同。合同争议由原告所在地人民法院管辖。';
  r = await call('POST', `/conversations/${convId}/messages`, { content: '请帮我审查这份合同：' + contractText });
  ok(r.code === 0 && r.data.intent === 'contract', '合同审查意图', r.data && r.data.intent);
  const pasteForm = (r.data.assistant_message.meta.cards || []).find((c) => c.type === 'form' && c.action === 'contract_review');
  ok(!!pasteForm, '未上传文件时返回合同正文表单');
  r = await call('POST', '/actions/contract_review', { convId, contractText, stance: '乙方', focus: ['违约责任', '解除与终止'] });
  ok(r.code === 0, 'contract_review 成功', r.message);
  ok(/风险评分/.test(msgText(r)) && /修订版合同/.test(msgText(r)), '输出风险评分与修订版', msgText(r).slice(0, 160));
  const qaForm = cardsOf(r).find((c) => c.type === 'form' && c.action === 'contract_qa');
  ok(!!qaForm, '合同审查结果附条款问答表单');
  r = await call('GET', '/quota');
  ok(r.data.quota.items.find((i) => i.kind === 'contract').used === 1, '合同审查扣减额度 1');
  r = await call('POST', '/actions/contract_qa', { convId, clause: '甲方有权随时单方解除本合同。', question: '这一条对我方有什么风险，应该怎么改？', stance: '乙方' });
  ok(r.code === 0, 'contract_qa 成功', r.message);
  ok(/条款解读/.test(msgText(r)) && /风险识别/.test(msgText(r)) && /针对提问的回答/.test(msgText(r)), '条款问答结构完整', msgText(r).slice(0, 160));
  ok(cardsOf(r).some((c) => c.type === 'deliverable' && c.docType === '条款问答'), '条款问答记录文书');

  console.log('== 11. 线上立案：起诉状 + 证据目录（证明目的/关联性） ==');
  r = await call('POST', '/actions/filing_create', { convId, plaintiff: '智数科技有限公司', defendant: '北京某某商贸有限公司', cause: '买卖合同纠纷', amount: 25400, court: '北京市朝阳区人民法院', dueDate: '2026-10-01' });
  ok(r.code === 0, 'filing_create 成功', r.message);
  const filingDocs = cardsOf(r).filter((c) => c.type === 'deliverable');
  const evDoc = filingDocs.find((c) => c.docType === '证据目录');
  ok(!!evDoc, '生成证据目录');
  dr = await call('GET', `/documents/${evDoc.docId}`);
  ok(/证明目的/.test(dr.data.document.content) && /关联性/.test(dr.data.document.content) && /页码/.test(dr.data.document.content), '证据目录含证明目的/关联性/页码');
  ok(/通话录音/.test(dr.data.document.content), '证据目录包含通话录音证据');
  r = await call('GET', '/quota');
  ok(r.data.quota.items.find((i) => i.kind === 'complaint').used === 1, '立案扣减起诉状额度 1');

  console.log('== 12. 高金额触发人工复核 ==');
  r = await call('POST', `/conversations/${convId}/messages`, { content: '对方拖欠我司货款 600000 元，请帮我催款。' });
  const tr2 = (r.data.assistant_message.meta.trace) || [];
  ok(tr2.some((s) => s.code === 'ReviewAgent' && /人工复核/.test(s.action)), '高金额 trace 含 ReviewAgent 人工复核触发', JSON.stringify(tr2.map((s) => s.code + ':' + s.action)));
  ok((r.data.assistant_message.meta.cards || []).some((c) => c.type === 'note' && /高金额/.test(c.text)), '高金额提示卡');

  console.log('== 13. 额度耗尽拦截 + 兑换码升级 ==');
  r = await call('POST', '/actions/lawyer_letter_create', { convId, creditor: '智数科技有限公司', debtor: '北京某某商贸有限公司', amount: 30000, firm: '北京京诚律师事务所', lawyer: '周明远 律师' });
  ok(r.code === 0, '再次生成律师函');
  const l2 = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '律师函');
  r = await call('POST', '/actions/doc_seal', { convId, docId: l2.docId });
  ok(r.code === 0, '第二次盖章成功（2/2）', r.message);
  r = await call('POST', '/actions/lawyer_letter_create', { convId, creditor: '智数科技有限公司', debtor: '北京某某商贸有限公司', amount: 31000, firm: '北京京诚律师事务所', lawyer: '周明远 律师' });
  const l3 = cardsOf(r).find((c) => c.type === 'deliverable' && c.docType === '律师函');
  r = await call('POST', '/actions/doc_seal', { convId, docId: l3.docId });
  ok(r.status === 400 && /权益次数已用完/.test(r.message), '额度耗尽被拦截并提示升级', r.message);
  r = await call('POST', '/redemption_codes/receive', { code: 'ZHISHU-PRO-2026' });
  ok(r.code === 0, '兑换 PRO 套餐成功', r.message);
  r = await call('GET', '/quota');
  const qp = r.data.quota;
  const sealP = qp.items.find((i) => i.kind === 'seal');
  const callP = qp.items.find((i) => i.kind === 'call');
  ok(qp.plan === 'pro' && sealP.limit === 10 && callP.limit === 50 && callP.periodType === 'year', 'PRO 套餐对齐吾律：律师函10/年、电话50/年', JSON.stringify({ plan: qp.plan, seal: sealP.limit, call: callP.limit }));
  r = await call('POST', '/actions/doc_seal', { convId, docId: l3.docId });
  ok(r.code === 0, '升级后盖章成功', r.message);

  console.log('== 14. SSE 回放含 trace ==');
  r = await call('GET', `/conversations/${convId}`);
  const lastAssistant = r.data.messages.filter((m) => m.role === 'assistant').pop();
  const sse = await call('GET', `/conversations/${convId}/${lastAssistant.id}/stream`, null, true);
  ok(sse.status === 200 && /event: trace/.test(sse.text) && /event: done/.test(sse.text), 'SSE 流包含 trace 与 done 事件');

  console.log(`\n结果：通过 ${pass} 项，失败 ${fails.length} 项`);
  if (fails.length) { console.log('失败项：'); fails.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
