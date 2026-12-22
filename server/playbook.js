'use strict';
/**
 * 吾律对标 · 智能催款 / 电话谈判 业务剧本（纯函数，无 IO）
 * - interestBreakdown：逾期利息（LPR）+ 违约金（日万分之五示例）明细
 * - reminderScript：首轮友好提醒（邮件正文 + 电话话术 + 5% 滞纳金减免）
 * - simulateCall：AI 外呼模拟（结构化参数 → 通话转写 + 录音编号 + 结果标签）
 * - negotiationValidate：内容 + 联系方式 双重校验
 * - negotiationOutline：谈判大纲（身份信息 / 事实陈述 / 法律依据 / 沟通诉求 / 协商底线）
 * - genAgreement：达成共识后的书面还款协议
 */
const legal = require('./legal');
const rules = require('./rules');
const { fmtMoney, toChineseAmount, dateStr, LPR } = legal;

const PENALTY_DAILY = 0.0005; // 日万分之五（示例；合同约定优先）
const WAIVER_RATE = 0.05; // 首轮提醒限时减免 5% 违约金

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
function schedule(start = new Date()) {
  const date = n => new Date(+start + (8 + n * 24) * 3600000).toISOString().slice(0, 10);
  return { start: date(0), reminder: date(3), escalation: date(7) };
}

function interestBreakdown(f = {}) {
  const principal = round2(f.unpaid || 0);
  const days = Math.max(0, Number(f.overdueDays) || 0);
  const interest = round2(principal * LPR / 365 * days);
  const penalty = round2(principal * PENALTY_DAILY * days);
  const totalDue = round2(principal + interest + penalty);
  const waiver = round2(penalty * WAIVER_RATE);
  return {
    principal, days, lpr: LPR, lprPercent: +(LPR * 100).toFixed(1),
    interest, penaltyDaily: PENALTY_DAILY, penalty, totalDue,
    waiverRate: WAIVER_RATE, waiver, waiverTotal: round2(totalDue - waiver),
  };
}

function breakdownLines(bd) {
  if (!bd || !bd.days) return [];
  return [
    `- 欠款本金：${fmtMoney(bd.principal)} 元`,
    `- 逾期天数：${bd.days} 天`,
    `- 逾期利息（年化 ${bd.lprPercent}% LPR）：${fmtMoney(bd.interest)} 元`,
    `- 违约金（按日万分之五示例，合同约定优先）：${fmtMoney(bd.penalty)} 元`,
    `- **合计应付款项：${fmtMoney(bd.totalDue)} 元**`,
  ];
}

/* ---------------- 首轮友好提醒（阶梯式施压 · 第一阶） ---------------- */
function reminderScript(f = {}, bd) {
  const b = f.dueDate ? bd || interestBreakdown(f) : interestBreakdown({ unpaid: f.unpaid });
  const debtor = f.debtor || '待确认';
  const discuss = f.collectionHistory === '催过对方表示资金困难';
  const contact = f.contact || '经办人';
  const { reminder: deadline, escalation } = f.schedule || schedule();
  const request = discuss ? '理解您近期资金周转不易，我们愿意一起商量。请在 ' + deadline + ' 前回复可行的付款安排' : '请在 ' + deadline + ' 前核对并结清';
  const offer = f.dueDate && b.days
    ? '违约金可减免 5%，减免金额 ' + fmtMoney(b.waiver) + ' 元，实际应付 ' + fmtMoney(b.waiverTotal) + ' 元'
    : '暂不计算逾期费用和减免金额';
  return [
    `## 首轮友好提醒方案（邮件 + 电话双轨）`,
    ``,
    `- 提醒对象：${debtor}（${contact}）`,
    `- 接收邮箱：${f.email || '待确认'}`,
    `- ${discuss ? '协商回复期限' : '结清期限'}：${deadline} 前，${offer}。`,
    ``,
    `### 一、邮件正文`,
    `**主题**：关于双方合作项下款项的付款提醒（${deadline} 前）`,
    ``,
    `${debtor}${debtor === contact ? '' : ' ' + contact}：`,
    ``,
    `　　您好！${legal.causeText(f) ? legal.causeText(f) + '。' : ''}截至 ${dateStr()}，${legal.salutation(f)}尚欠我司款项如下：`,
    ``,
    ...(f.dueDate && b.days ? breakdownLines(b) : ['本金 ' + fmtMoney(b.principal) + ' 元']).map((l) => '　　' + l.replace(/^- /, '· ')),
    ``,
    `　　${request}，${offer}。`,
    ``,
    `　　如${legal.salutation(f)}对金额或欠款事由有异议，请在收到本邮件后 2 个工作日内书面回复并提供依据，我司将及时核对。感谢配合！`,
    ``,
    `　　付款账户：户名 ${f.creditor || '待确认'}；开户行 ${f.account || '待确认'}；备注请注明合同编号 ${f.contractNo || '—'}。`,
    ``,
    `　　${f.creditor || '待确认'} 法务部`,
    `　　${dateStr()}`,
    ``,
    `### 二、电话提醒话术（AI 外呼 / 法务致电，通话全程录音）`,
    `1. 开场（0:00）：“${contact}您好，我是${f.creditor || '待确认'}法务部工作人员，关于${legal.salutation(f)}尚欠我司 ${fmtMoney(b.principal)} 元款项一事与您沟通，本次通话将全程录音，仅用于双方沟通记录。”`,
    `2. 确认身份：核对对方姓名、职务及是否负责该笔款项的付款审批。`,
    `3. 陈述事实：合同编号 ${f.contractNo || '—'}，应付总额 ${fmtMoney(f.total || 0)} 元，已付 ${fmtMoney(f.paid || 0)} 元，尚欠本金 ${fmtMoney(b.principal)} 元${b.days ? `，已逾期 ${b.days} 天` : ''}。`,
    `4. 给出方案：${request}，${offer}。`,
    `5. 确认安排：请对方明确付款时间、金额与付款账户，并约定今日内回复书面确认。`,
    `6. 异议处理：对方提出质量/对账异议的，请其提供书面证据与具体批次，记录后转交核对，不现场争执。`,
    `7. 收尾：“感谢您的配合，我稍后将本方案发送至${legal.salutation(f)}邮箱，请您查收并回复确认。如 ${deadline} 前未收到款项或书面方案，我司将按流程升级处理，感谢理解。”`,
    ``,
    `### 三、阶梯式跟进节奏（系统自动提示）`,
    `| 阶段 | 时间 | 动作 | 当前状态 |`,
    `| --- | --- | --- | --- |`,
    '| 第 1 阶 · 友好提醒 | D0 | 邮件 + 电话双轨 | 本次生成 |',
    `| 第 2 阶 · 正式催款函 | D+3（${deadline}）未回复 | 确认发送催款函 | 待触发 |`,
    `| 第 3 阶 · 律师函 | D+7（${escalation}）未回复/拒绝 | 审核盖章后确认发送 | 待触发 |`,
    `| 第 4 阶 · 线上立案 | 律师函后仍无果 | 生成起诉状 + 证据目录，AI 线上立案 | 待触发 |`,
    ``,
    `（以上话术与减免方案为 AI 辅助生成，实际减免幅度与期限请以公司审批为准；外呼须遵守通信管理及个人信息保护相关规定，不得骚扰、威胁、恐吓。）`,
  ].join('\n');
}

/* ---------------- AI 外呼模拟 ---------------- */
function simulateCall(opts = {}) {
  const kind = opts.kind || 'reminder';
  const facts = opts.facts || opts.data || {};
  const data = opts.data || {};
  const attitude = opts.attitude || data.attitude || '愿意协商';
  const retry = Math.max(1, Number(opts.retry) || 1);
  const debtor = facts.debtor || data.debtor || data.counterpartyName || data.counterparty || '对方负责人';
  const contact = data.counterpartyName || data.counterparty || facts.contact || '经办人';
  const phone = data.phone || facts.phone;
  if (rules.negotiationIssues({ counterpartyName: contact, phone }).length) throw Error('R-010 外呼联系人或号码无效');
  if (kind === 'negotiation' && (!facts.confirmedFacts || !Number.isFinite(facts.total) ||
      !Number.isFinite(facts.paid) || round2(facts.total - facts.paid) !== facts.unpaid)) {
    throw Error('R-005 请先确认本次谈判事实');
  }
  const amount = round2(facts.unpaid);
  const bd = interestBreakdown({ unpaid: amount, overdueDays: facts.dueDate ? facts.overdueDays : 0 });
  const deadline = (facts.schedule || schedule()).reminder;
  const offer = facts.dueDate && bd.days
    ? '逾期利息 ' + fmtMoney(bd.interest) + ' 元、违约金 ' + fmtMoney(bd.penalty) + ' 元，可减免 5%，约 ' + fmtMoney(bd.waiver) + ' 元。'
    : '暂不计算逾期费用和减免金额。';
  const now = new Date();
  const callId = `CALL${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}${require('node:crypto').randomUUID()}`;
  if (kind === 'reminder' && attitude === '未接通') {
    return { callId, kind, to: phone, debtor, contact, retry, startedAt: now.toISOString(),
      connected: false, durationSec: 0, transcript: '', resultLabel: '未接通' };
  }
  const durationSec = 80 + Math.floor(Math.random() * 160);
  const recordingNo = 'REC-' + callId;
  const recordingFile = callId + '.mp3';
  const mm = (s) => `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
  const L = [];
  L.push(`【${mm(0)}】我方（AI 法务）：${contact}您好，我是${facts.creditor || '待确认'}法务部工作人员，关于${legal.salutation(facts)}${amount ? '尚欠 ' + fmtMoney(amount) + ' 元款项' : '合同款项'}一事与您沟通，本次通话将全程录音，仅用于双方沟通记录。`);
  L.push(`【${mm(12)}】对方（${contact}）：您好，我这边先了解一下情况，您说。`);
  if (kind === 'negotiation') {
    L.push(`【${mm(25)}】我方：根据现有材料${facts.contractNo ? '（编号 ' + facts.contractNo + '）' : ''}，${legal.salutation(facts)}应付 ${fmtMoney(facts.total)} 元，已付 ${fmtMoney(facts.paid)} 元，尚欠本金 ${fmtMoney(amount)} 元${bd.days ? '，已逾期 ' + bd.days + ' 天' : ''}。我司的诉求是${data.goal || '在 取得明确还款承诺并书面确认'}。`);
    if (attitude === '明确拒绝') {
      L.push(`【${mm(48)}】对方：这个款项我们不认可，你们想起诉就起诉吧，我这边不接受任何分期方案。`);
      L.push(`【${mm(62)}】我方：理解您的意见。如${legal.salutation(facts)}对金额有异议，请于 3 日内提供书面依据及对账材料，我司将依法核对；同时提醒，逾期付款的利息、违约金及实现债权费用按合同和法律规定由违约方承担。本次沟通情况我们将如实记录。`);
    } else if (attitude === '推诿拖延') {
      L.push(`【${mm(46)}】对方：最近资金确实紧张，领导也在出差，具体什么时候能付我现在定不了，再等等吧。`);
      L.push(`【${mm(64)}】我方：理解${legal.salutation(facts)}的资金安排，但需要明确可执行的方案。按我司底线：${data.bottomLine || '书面确认付款计划'}；如${legal.salutation(facts)}有困难，可接受${data.concession || '协商分期'}。请您今天内给出第一笔款项的金额和日期。`);
      L.push(`【${mm(82)}】对方：那我先跟领导汇报一下，明天给您答复。`);
    } else if (attitude === '愿意协商') {
      L.push(`【${mm(44)}】对方：金额我们核对过没有异议，确实是我们这边资金周转出了点问题，愿意配合解决。`);
      L.push(`【${mm(58)}】我方：感谢配合。按我司方案：${data.goal || '7 日内结清'}；如一次性支付有困难，我司可接受${data.concession || '分期安排另行书面确认'}。您看哪种方式可行？`);
      L.push(`【${mm(76)}】对方：我同意分期偿还全部欠款，具体金额和日期另行书面确认。`);
      L.push(`【${mm(88)}】我方：好的，请您于今日 18:00 前将付款计划以邮件或微信书面确认，我司收到后出具书面协议。感谢您的配合。`);
    } else {
      L.push('【00:44】对方：我还需要核对材料，稍后答复。');
    }
  } else if (kind === 'letter') {
    L.push(`【${mm(24)}】我方：我司已委托律师事务所就${legal.salutation(facts)}拖欠款项事宜出具《律师函》，今日已通过邮件发送，特此电话告知，请查收并及时处理。`);
    L.push(`【${mm(46)}】对方：${attitude === '明确拒绝' ? '收到了，但我们目前没有付款计划。' : '好的，我这边查收一下，会和领导汇报。'}`);
    L.push(`【${mm(62)}】我方：律师函载明请${legal.salutation(facts)}于收到之日起 7 日内支付欠款本金 ${fmtMoney(amount)} 元及逾期利息、违约金，逾期我司将依法提起诉讼并申请财产保全，由此产生的诉讼费、保全费、律师费将由${legal.salutation(facts)}承担。请您务必重视。`);
  } else {
    const request = facts.collectionHistory === '催过对方表示资金困难' ? '我们愿意协商，请在 ' + deadline + ' 前回复付款计划' : '请在 ' + deadline + ' 前结清';
    L.push(`【${mm(22)}】我方：尚欠本金 ${fmtMoney(amount)} 元，${request}。${offer}`);
    if (attitude === '明确拒绝') {
      L.push(`【${mm(45)}】对方：我们没钱，也不认可这个金额，你们爱怎么处理怎么处理。`);
      L.push(`【${mm(60)}】我方：如${legal.salutation(facts)}对金额有异议，请于 2 个工作日内书面提出并附依据；否则我司将按流程升级发送正式催款函及律师函。本次通话已录音存档。`);
    } else if (attitude === '推诿拖延') {
      L.push(`【${mm(43)}】对方：最近资金紧张，领导不在，付不了，再等等吧。`);
      L.push(`【${mm(60)}】我方：请在 ${deadline} 前给出明确回复。`);
      L.push(`【${mm(78)}】对方：那我先问问领导，过两天回复你。`);
    } else {
      L.push(`【${mm(42)}】对方：金额对的，我们确实还没付，这两天安排一下。`);
      L.push(`【${mm(56)}】我方：${request}。`);
      L.push(`【${mm(74)}】对方：可以，我收到邮件后确认。`);
    }
  }
  L.push(`【${mm(durationSec - 6)}】我方：感谢您的接听，本次通话已录音存档，后续书面材料将发送至${legal.salutation(facts)}邮箱，祝您工作顺利。`);
  const resultLabel = attitude === '明确拒绝'
    ? '对方明确拒绝沟通，建议升级律师函 / 线上立案'
    : attitude === '推诿拖延'
      ? '对方推诿拖延，未获明确付款时间，建议 48 小时后再次跟进'
      : attitude !== '愿意协商' ? '尚未取得明确承诺' : '对方愿意协商，已取得初步付款意向，需 24 小时内书面确认';
  return {
    callId, kind, to: phone, contact, debtor, connected: true, durationSec,
    recordingNo, recordingFile, transcript: L.join('\n'), attitude, resultLabel, retry,
    startedAt: now.toISOString(), outlineRef: data.outlineDocId || '',
  };
}

/* ---------------- 电话谈判 · 信息校验与大纲 ---------------- */
function negotiationValidate(d = {}) {
  return rules.negotiationIssues(d).join('；');
}

function negotiationOutline(d = {}) {
  const bd = interestBreakdown({ unpaid: d.unpaid || d.amount || 0, overdueDays: d.overdueDays || 0 });
  const name = d.counterpartyName || d.counterparty || '待补充';
  const title = d.counterpartyTitle || '负责人';
  const phone = d.phone || '待补充';
  const amount = round2(d.unpaid || d.amount || 0);
  const goal = d.goal || '取得明确还款承诺并书面确认';
  const bottomLine = d.bottomLine || '须书面确认首期及余款安排';
  const concession = d.concession || '可协商分期，具体条件另行书面确认';
  const deadline = d.deadline || '待双方确认';
  const params = JSON.stringify({
    calleeName: name, calleeTitle: title, phone, amount,
    goal, bottomLine, concession, deadline,
    retryPolicy: d.retryPolicy || '未接通间隔 2 小时重拨，最多 2 次；接通后按大纲沟通并全程录音',
  }, null, 2);
  return [
    `## 电话谈判大纲`,
    ``,
    `- 大纲编号：NG-${Date.now().toString(36).toUpperCase()}`,
    `- 生成时间：${dateStr()}`,
    `- 谈判场景：${d.scenario || '货款催收'}`,
    `- 涉及金额：${fmtMoney(amount)} 元${bd.days ? `（逾期 ${bd.days} 天）` : ''}`,
    ``,
    `### 一、身份信息`,
    `| 角色 | 姓名 / 名称 | 职务 | 联系方式 |`,
    `| --- | --- | --- | --- |`,
    `| 我方 | ${d.self || '我方法务部'} | 法务专员 | 待确认 |`,
    `| 对方 | ${name} | ${title} | ${phone} |`,
    `| 债务人 | ${d.debtor || name} | — | — |`,
    ``,
    `### 二、事实陈述`,
    `- ${legal.causeText(d) || '欠款成因：待补充'}${d.contractNo ? '（合同编号 ' + d.contractNo + '）' : ''}；`,
    `- 应付总额：${fmtMoney(d.total || amount)} 元，已付：${fmtMoney(d.paid || 0)} 元，**尚欠本金：${fmtMoney(amount)} 元（${toChineseAmount(amount)}）**；`,
    d.dueDate ? `- 约定付款日：${d.dueDate}${bd.days ? '，已逾期 ' + bd.days + ' 天' : ''}；` : `- 约定付款日：待确认；`,
    bd.days ? `- 逾期利息：${fmtMoney(bd.interest)} 元；违约金：${fmtMoney(bd.penalty)} 元；合计：${fmtMoney(bd.totalDue)} 元；` : `- 逾期利息/违约金：暂未起算；`,
    `- 已采取措施：${d.priorAction || '暂无执行记录'}；`,
    `- 对方态度：${d.attitude || '尚未沟通'}；争议焦点：${d.dispute || '暂未提出'}。`,
    ``,
    `### 三、法律依据`,
    `1. 《中华人民共和国民法典》第五百零九条：当事人应当按照约定全面履行自己的义务；`,
    `2. 《中华人民共和国民法典》第五百七十七条：当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任；`,
    `3. 《中华人民共和国民法典》第五百七十九条、第六百二十六条：未支付价款、报酬等金钱债务的，对方可以请求其支付；`,
    `4. 《中华人民共和国民法典》第五百八十五条：约定的违约金过分高于造成的损失的，可请求适当减少（提示：违约金约定宜控制在合理范围）；`,
    `5. 《中华人民共和国民事诉讼法》第一百二十二条：起诉条件及管辖依据。`,
    ``,
    `### 四、沟通诉求`,
    `1. 核心诉求：${goal}；`,
    `2. 明确金额：确认尚欠本金 ${fmtMoney(amount)} 元${bd.days ? '及利息、违约金' : ''}无异议；`,
    `3. 明确时间：${deadline} 前一次性结清；确有困难的，须于本次通话中确定第一笔款项金额与日期；`,
    `4. 书面确认：通话结束后 24 小时内以邮件/书面形式确认还款安排。`,
    ``,
    `### 五、协商底线`,
    `- **底线**：${bottomLine}；`,
    `- **可让步空间**：${concession}；`,
    `- **让步阶梯**：以双方明确确认的金额与日期为准；`,
    `- **退出条件**：对方明确拒绝、否认债务或拒绝任何书面承诺的，结束谈判并转律师函 / 线上立案。`,
    ``,
    `### 六、沟通话术与异议应对`,
    `- 开场：“${name}您好，我是${d.creditor || d.self || '待确认'}法务部工作人员，关于${legal.salutation(d)}尚欠 ${fmtMoney(amount)} 元款项一事与您沟通，本次通话将全程录音，仅用于双方沟通记录。”`,
    `- 施压要点（依法依规）：陈述合同与对账事实；说明逾期利息、违约金及诉讼费、保全费、律师费由违约方承担；提示失信及限高风险；始终保留协商空间，不威胁、不辱骂、不骚扰。`,
    `- “资金紧张”：理解困难，但需今天确认第一笔款项金额与日期；`,
    `- “货物有质量问题”：请对方提供书面证据与批次，质量争议可另行协商，但不构成拒付全部款项的正当理由；`,
    `- “领导不在/再等等”：约定具体回电时间，并立即发送对账函与还款计划模板；`,
    `- “不认可金额”：逐项核对合同、发票、送货单、已付流水，必要时要求书面确认对账单。`,
    ``,
    `### 七、外呼参数（结构化，供 AI 外呼系统调用）`,
    '```json',
    params,
    '```',
    ``,
    `### 八、合规提示`,
    `外呼前须确认对方联系方式来源合法、通话目的正当；通话开始时告知录音；禁止在非合理时段高频拨打、禁止向无关第三人透露债务信息。`,
  ].join('\n');
}

/* ---------------- 达成共识 · 书面还款协议 ---------------- */
function genAgreement(d = {}) {
  const amount = round2(d.unpaid || d.amount || 0);
  if (!d.consensus?.explicit || !d.termsConfirmed || !(d.firstPay > 0 && d.firstPay < amount) ||
      !legal.validDate(d.firstDate) || !legal.validDate(d.restDate) || d.firstDate >= d.restDate) {
    throw Error('请确认双方共识、首期金额和两期付款日期');
  }
  const first = round2(d.firstPay);
  const rest = round2(amount - first);
  const { firstDate, restDate } = d;
  return [
    `## 还款协议`,
    ``,
    `甲方（债权人）：${d.creditor || '待确认'}`,
    `乙方（债务人）：${d.debtor || '待填写'}`,
    d.counterpartyName ? `乙方联系人：${d.counterpartyName}${d.phone ? '　联系电话：' + d.phone : ''}` : '',
    ``,
    `${legal.causeText(d) ? legal.causeText(d) + '。' : ''}${d.contractNo ? '合同编号：' + d.contractNo + '。' : ''}经双方友好协商，就乙方清偿欠款事宜达成如下协议：`,
    ``,
    `**第一条 欠款确认**`,
    `截至 ${dateStr()}，乙方确认尚欠甲方款项本金人民币 ${fmtMoney(amount)} 元（${toChineseAmount(amount)}）${d.overdueDays ? `，已逾期 ${d.overdueDays} 天` : ''}。乙方对上述金额及计算方式无异议。`,
    ``,
    `**第二条 还款安排**`,
    `1. 乙方于 ${firstDate} 前向甲方支付首期款项人民币 ${fmtMoney(first)} 元（${toChineseAmount(first)}）；`,
    `2. 剩余款项人民币 ${fmtMoney(rest)} 元，乙方于 ${restDate} 前一次性付清；`,
    `3. 付款账户：户名 ${d.creditor || '待确认'}；开户行 ${d.account || '待确认'}；备注注明“还款 + 合同编号 ${d.contractNo || '—'}”。`,
    ``,
    ' **第三条 付款确认**', '以实际到账记录为准。',
    ``,
    `**第四条 违约责任**`,
    `乙方任何一期未按期足额支付的，剩余全部款项立即到期，甲方有权就全部未付款项（含逾期利息、违约金）一并主张，并有权向人民法院提起诉讼、申请财产保全；由此产生的诉讼费、保全费、律师费、差旅费等实现债权的费用由乙方承担。`,
    ``,
    `**第五条 争议解决**`,
    `因本协议发生的争议，双方应友好协商解决；协商不成的，提交甲方所在地有管辖权的人民法院诉讼解决。`,
    ``,
    `**第六条 其他**`,
    `本协议自双方签字（盖章）之日起生效，一式两份，双方各执一份，具有同等法律效力。本协议不影响甲方就本协议签订前已发生的其他债权主张权利。`,
    ``,
    `甲方（盖章）：${d.creditor || '待确认'}`,
    `授权代表：________________`,
    `日期：${dateStr()}`,
    ``,
    `乙方（盖章/签字）：${d.debtor || '________________'}`,
    `授权代表/本人：________________`,
    `日期：${dateStr()}`,
    ``,
    `（本协议由 AI 辅助起草，正式签署前请由公司法务或合作律师审核主体、金额、担保与违约条款。）`,
  ].filter((x) => x !== '' || true).join('\n');
}

module.exports = {
  schedule, PENALTY_DAILY, WAIVER_RATE, interestBreakdown, breakdownLines, reminderScript,
  simulateCall, negotiationValidate, negotiationOutline, genAgreement,
};
