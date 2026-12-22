'use strict';
const legal = require('./legal');

const AVG_WAGE = {
  北京: 11937, 上海: 12307, 深圳: 14553, 杭州: 8438, 成都: 8079, 广州: 12336, 全国: 10000,
};
const COURT_FEE_BANDS = [
  [10000, () => 50],
  [100000, (a) => a * 0.025 - 200],
  [200000, (a) => a * 0.02 + 300],
  [500000, (a) => a * 0.015 + 1300],
  [1000000, (a) => a * 0.01 + 3800],
  [2000000, (a) => a * 0.009 + 4800],
  [5000000, (a) => a * 0.008 + 6800],
  [10000000, (a) => a * 0.007 + 11800],
  [20000000, (a) => a * 0.006 + 21800],
  [Infinity, (a) => a * 0.005 + 41800],
];

function money(n) { return legal.fmtMoney(n); }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }

function courtFee(amount) {
  const a = Math.max(0, num(amount));
  if (a <= 0) return { amount: a, fee: 0, note: '标的额为 0 时请按件计费，财产案件通常不适用。' };
  for (const [cap, fn] of COURT_FEE_BANDS) {
    if (a <= cap) return { amount: a, fee: Math.round(fn(a) * 100) / 100, note: '按《诉讼费用交纳办法》财产案件受理费分段累计，结果四舍五入到分。' };
  }
  return { amount: a, fee: 0, note: '' };
}

function preservationFee(amount) {
  const a = Math.max(0, num(amount));
  let fee = 30;
  if (a > 1000) fee = Math.min(5000, 30 + Math.max(0, Math.min(a, 100000) - 1000) * 0.01 + Math.max(0, a - 100000) * 0.005);
  return { amount: a, fee: Math.round(fee * 100) / 100, note: '保全费按财产保全申请费标准估算，最高一般不超过 5000 元。' };
}

function interestCalc({ principal, days, rate, penaltyRate }) {
  const p = num(principal);
  const d = Math.max(0, Math.floor(num(days)));
  const r = rate == null || rate === '' ? legal.LPR : num(rate);
  const pr = penaltyRate == null || penaltyRate === '' ? 0.0005 : num(penaltyRate);
  const interest = Math.round(p * r / 365 * d * 100) / 100;
  const penalty = Math.round(p * pr * d * 100) / 100;
  return { principal: p, days: d, rate: r, penaltyRate: pr, interest, penalty, total: Math.round((p + interest + penalty) * 100) / 100 };
}

function laborMonths(years) {
  const y = num(years);
  if (y <= 0) return 0;
  if (y < 0.5) return 0.5;
  if (y < 1) return 1;
  return Math.floor(y) + (y - Math.floor(y) >= 0.5 ? 1 : y - Math.floor(y) > 0 ? 0.5 : 0);
}

function laborCalcFull({ salary, years, mode, city, unusedLeaveDays, overtimeHours, overtimeType }) {
  const cityName = AVG_WAGE[city] ? city : '全国';
  const avg = AVG_WAGE[cityName];
  const cap = avg * 3;
  const s = num(salary);
  const y = num(years);
  const n = laborMonths(y);
  const kind = String(mode || 'N');
  const high = s > cap;
  const base = kind.includes('2N') ? s : Math.min(s, cap);
  let mult = n;
  if (kind.includes('N+1')) mult = n + 1;
  if (kind.includes('2N')) mult = n * 2;
  const compensation = Math.round(base * mult * 100) / 100;
  const daily = Math.round(s / 21.75 * 100) / 100;
  const leaveDays = Math.max(0, num(unusedLeaveDays));
  const leavePay = Math.round(daily * leaveDays * 2 * 100) / 100; // 未休年假按日工资 200% 额外支付，法定已含正常工资时口径需人工核对
  const hours = Math.max(0, num(overtimeHours));
  const otRate = overtimeType === '休息日' ? 2 : overtimeType === '法定节假日' ? 3 : 1.5;
  const overtimePay = Math.round((s / 21.75 / 8) * hours * otRate * 100) / 100;
  return {
    city: cityName, avgWage: avg, cap, salary: s, years: y, n, mode: kind, base, compensation,
    unusedLeaveDays: leaveDays, leavePay, overtimeHours: hours, overtimeType: overtimeType || '工作日', overtimePay,
    note: high && !kind.includes('2N') ? `月工资高于 ${cityName} 社平工资三倍（${money(cap)} 元），经济补偿按封顶基数计算，年限最高 12 年。` : '计算过程可复核；地方口径以当地最新公布数据为准。',
  };
}

function injuryCalc({ salary, disabilityLevel, city }) {
  const level = Math.min(10, Math.max(1, Math.floor(num(disabilityLevel, 10))));
  const months = [0, 27, 25, 23, 21, 18, 16, 13, 11, 9, 7][level];
  const s = num(salary);
  const subsidy = Math.round(s * months * 100) / 100;
  return { salary: s, disabilityLevel: level, months, subsidy, city: city || '全国', note: '一次性伤残补助金按本人工资×对应月数估算，医疗/就业补助金因地区差异需另行核对。' };
}

function contractExtract(text) {
  const t = String(text || '');
  const pick = (re) => (t.match(re) || [])[1] || '';
  // 先按条款分段，再去掉字段名，空条款不能把下一项当成内容。
  const clauses = t.split(/[\r\n。；;]/);
  function clause(label) {
    for (const part of clauses) {
      const match = part.match(label);
      if (!match) continue;
      const value = part.slice(match.index + match[0].length).replace(/^\s*[：:]?\s*/, '').trim();
      if (value) return value;
    }
    return '';
  }
  return {
    partyA: pick(/甲\s*方[：:]\s*([^\n，。；]{2,40})/),
    partyB: pick(/乙\s*方[：:]\s*([^\n，。；]{2,40})/),
    amount: legal.parseAmounts(t).total || '',
    term: pick(/(?:合同期限|有效期|履行期限)[：:为]?\s*([^\n。]{2,40})/),
    payment: clause(/(?:付款|支付)(?:方式|条件|期限|安排)?/),
    penalty: clause(/违约金(?:标准)?/),
    jurisdiction: clause(/管辖法院|管辖|争议解决方式|争议解决|仲裁/),
    effective: pick(/(?:生效|签订日期|签署日期)[：:为]?\s*([^\n。]{2,30})/),
  };
}

function draftAmount(amount) {
  if (!['string', 'number'].includes(typeof amount) || !String(amount).trim() || num(amount, -1) < 0) return '待填写';
  return '人民币 ' + money(Number(amount)) + ' 元';
}

function contractDraft({ type, partyA, partyB, subject, amount, term }) {
  const kind = type || '买卖合同';
  return [
    `## ${kind}`,
    ``,
    `甲方：${partyA || '待填写'}`,
    `乙方：${partyB || '待填写'}`,
    ``,
    `　　根据《中华人民共和国民法典》及相关规定，甲乙双方本着平等自愿、诚实信用原则，就${subject || '相关交易'}事宜达成如下协议：`,
    ``,
    `　　一、标的：${subject || '待填写'}。`,
    `　　二、价款：${draftAmount(amount)}。付款节点应与验收、开票条件对应，避免“尽快支付”等模糊表述。`,
    `　　三、履行期限：${term || '待填写'}。`,
    `　　四、验收：乙方交付后，甲方应在约定期限内验收；逾期未提出书面异议的，视为验收合格。`,
    `　　五、违约责任：任何一方违约，应赔偿对方因此遭受的直接损失；违约金约定应与可能损失大体相当。`,
    `　　六、解除：一方根本违约且在书面催告后仍未纠正的，对方可以解除合同。`,
    `　　七、争议解决：协商不成的，提交原告住所地或合同履行地有管辖权的人民法院诉讼。`,
    `　　八、本合同自双方签字或盖章之日起生效。`,
    ``,
    `甲方（盖章）：　　　　乙方（盖章）：`,
    `日期：　　　　　　　　日期：`,
  ].join('\n');
}

function contractDiff(a, b) {
  const left = String(a || '').split(/\n/);
  const right = String(b || '').split(/\n/);
  const max = Math.max(left.length, right.length);
  const rows = [];
  for (let i = 0; i < max; i++) {
    const x = left[i] || '';
    const y = right[i] || '';
    if (x !== y) rows.push({ line: i + 1, before: x, after: y });
  }
  return { changed: rows.length, rows: rows.slice(0, 200) };
}

function collectionPlan(facts = {}) {
  const unpaid = num(facts.unpaid || facts.amount);
  return [
    `## 分级催收方案`,
    ``,
    `- 债务人：${facts.debtor || '待确认'}`,
    `- 尚欠本金：${money(unpaid)} 元`,
    ``,
    `1. 第 1–3 日：书面友好提醒，核对金额与账户，保留送达记录。`,
    `2. 第 4–7 日：电话沟通并形成纪要；对方承诺还款的，落实书面还款计划。`,
    `3. 第 8–15 日：发送正式催款函，明确付款期限与逾期后果。`,
    `4. 仍无实质进展：评估律师函、财产保全与诉讼。`,
    `5. 判决生效仍不履行：申请执行并补充财产线索。`,
    ``,
    `成本提示：诉讼费、保全费、律师费需按标的额另行测算。本方案可编辑，不构成正式法律意见。`,
  ].join('\n');
}

function riskAssess(facts = {}) {
  const factors = [];
  if (!facts.dueDate) factors.push('付款日期未确认，时效与逾期起算存在不确定性');
  if (!facts.contractNo) factors.push('合同编号缺失，债权凭证链需要补强');
  if (num(facts.unpaid) >= 500000) factors.push('标的额达到人工复核阈值，对外动作前需复核');
  if (!facts.files || !facts.files.length) factors.push('尚未关联合同、发票或流水，证据完整性不足');
  const level = factors.length >= 3 ? '较高' : factors.length ? '中等' : '相对可控';
  return [
    `## 诉讼风险评估`,
    ``,
    `- 综合风险：${level}`,
    `- 尚欠本金：${money(facts.unpaid || 0)} 元`,
    `- 评估因子：`,
    ...(factors.length ? factors.map((f, i) => `  ${i + 1}. ${f}`) : ['  1. 现有材料可支撑继续催收，但仍需核对原件']),
    ``,
    `胜诉与执行结果受证据、时效、对方偿付能力影响，此处只提示不确定性，不给出具体胜诉率。`,
  ].join('\n');
}

function guessCause(text) {
  const t = String(text || '');
  if (/借贷|借条|借款/.test(t)) return '民间借贷纠纷';
  if (/劳动|工资|补偿/.test(t)) return '劳动争议';
  if (/租赁|房租/.test(t)) return '房屋租赁合同纠纷';
  if (/服务/.test(t)) return '服务合同纠纷';
  if (/买卖|货款|供货/.test(t)) return '买卖合同纠纷';
  return '买卖合同纠纷';
}

function guessCourt({ city, amount }) {
  const c = city || '被告住所地';
  const a = num(amount);
  const level = a >= 50000000 ? '高级人民法院（需按当地级别管辖标准核对）' : a >= 5000000 ? '中级人民法院（需按当地级别管辖标准核对）' : '基层人民法院';
  return { court: `${c}${level}`, basis: '一般合同纠纷由被告住所地或合同履行地人民法院管辖；级别管辖按诉讼标的额和地方标准确定。', city: c, amount: a };
}

function filingChecklist(cause) {
  const common = ['起诉状', '原告身份证明', '被告身份信息', '证据目录', '证据材料', '送达地址确认书'];
  if (/劳动/.test(cause || '')) return ['劳动仲裁申请书', '申请人身份证明', '劳动关系证据', '工资与解除证据', '送达地址确认书'];
  if (/借贷/.test(cause || '')) return [...common, '借条或借款合同', '转账凭证', '催收记录'];
  return [...common, '合同', '发票/对账单', '付款与催收记录', '授权委托书（如委托诉讼代理人）'];
}

function missingEvidence(cause) {
  return filingChecklist(cause).map((name, i) => ({ no: i + 1, name, hint: '请核对该材料是否已上传原件或清晰复印件' }));
}

function evidenceKind(name, text) {
  const s = `${name || ''} ${text || ''}`;
  if (/发票/.test(s)) return '发票';
  if (/流水|转账|回单/.test(s)) return '流水';
  if (/合同|协议/.test(s)) return '合同';
  if (/聊天|微信/.test(s)) return '聊天记录';
  if (/录音|通话/.test(s)) return '录音';
  if (/邮件/.test(s)) return '邮件';
  if (/身份证|营业执照/.test(s)) return '主体资格';
  return '其他材料';
}

function evidenceCatalog(items = []) {
  const rows = items.map((it, i) => ({
    no: i + 1,
    name: it.name,
    kind: it.kind || evidenceKind(it.name, it.content),
    purpose: it.purpose || '证明与本案有关的待证事实',
    source: it.source || '当事人提交',
    copy: '复印件/电子件',
  }));
  const lines = ['## 证据目录', '', '| 序号 | 名称 | 类型 | 来源 | 证明目的 | 原件/复印件 |', '| --- | --- | --- | --- | --- | --- |'];
  for (const r of rows) lines.push(`| ${r.no} | ${r.name} | ${r.kind} | ${r.source} | ${r.purpose} | ${r.copy} |`);
  return { rows, markdown: lines.join('\n') };
}

function genPreservation({ applicant, respondent, court, amount, facts }) {
  return [
    `## 财产保全申请书`,
    ``,
    `申请人：${applicant || '待填写'}`,
    `被申请人：${respondent || '待填写'}`,
    ``,
    `请求事项：`,
    `　　请求依法冻结被申请人银行存款${draftAmount(amount)}，或查封、扣押相应价值财产。`,
    ``,
    `事实与理由：`,
    `　　${facts || '被申请人未按约履行付款义务，且有转移财产风险。'} 为防止判决难以执行，依据《中华人民共和国民事诉讼法》关于财产保全的规定，特申请保全。`,
    ``,
    `此致`,
    `${court || '有管辖权的人民法院'}`,
    ``,
    `申请人：${applicant || '申请人'}`,
  ].join('\n');
}

function genEnforcement({ applicant, respondent, court, caseNo, amount }) {
  return [
    `## 强制执行申请书`,
    ``,
    `申请执行人：${applicant || '待填写'}`,
    `被执行人：${respondent || '待填写'}`,
    ``,
    `请求事项：`,
    `　　请求强制执行${caseNo || '生效法律文书'}，责令被执行人支付${draftAmount(amount)}及迟延履行期间的债务利息。`,
    ``,
    `此致`,
    `${court || '有管辖权的人民法院'}`,
  ].join('\n');
}

function genAuthorization({ principal, agent, scope }) {
  return [
    `## 授权委托书`,
    ``,
    `委托人：${principal || '待填写'}`,
    `受托人：${agent || '待填写'}`,
    ``,
    `　　现委托上列受托人在本人与对方纠纷一案中，作为本人的诉讼代理人。代理权限：${scope || '一般授权，包括代为立案、参加庭审、签收法律文书'}。`,
    ``,
    `委托人：${principal || '委托人'}`,
  ].join('\n');
}

function genAddressConfirm({ party, address, phone }) {
  return [
    `## 送达地址确认书`,
    ``,
    `当事人：${party || '待填写'}`,
    `送达地址：${address || '待填写'}`,
    `联系电话：${phone || '待填写'}`,
    ``,
    `　　本人确认上述地址为诉讼文书送达地址。地址变更的，将及时书面告知人民法院。`,
  ].join('\n');
}

function genDivorceAgreement({ partyA, partyB, child, property }) {
  return [
    `## 离婚协议书`,
    ``,
    `男方：${partyA || '待填写'}`,
    `女方：${partyB || '待填写'}`,
    ``,
    `　　双方自愿离婚，并对子女抚养、财产分割达成如下协议：`,
    `　　一、子女抚养：${child || '待双方核对后填写'}。`,
    `　　二、财产分割：${property || '待双方核对后填写'}。`,
    `　　三、债务处理：各自名下债务由各自承担，共同债务另行协商。`,
    ``,
    `男方：　　　　女方：`,
  ].join('\n');
}

function genLoanIou({ lender, borrower, amount, dueDate }) {
  return [
    `## 借条`,
    ``,
    `　　今借到 ${lender || '出借人'} ${draftAmount(amount)}，借款期限至 ${dueDate || '待填写'}。到期一次性还清。如逾期，按约定承担违约责任。`,
    ``,
    `借款人：${borrower || '借款人'}`,
    `日期：`,
  ].join('\n');
}

function genLaborContract({ employee, company, position, salary }) {
  return [
    `## 劳动合同`,
    ``,
    `用人单位：${company || '待填写'}`,
    `劳动者：${employee || '待填写'}`,
    ``,
    `　　一、岗位：${position || '待填写'}。`,
    `　　二、劳动报酬：月工资人民币 ${money(salary || 0)} 元，按月足额支付。`,
    `　　三、工作时间与休息休假按国家规定执行。`,
    `　　四、社会保险由双方依法缴纳。`,
    `　　五、解除或终止劳动合同按《劳动合同法》办理。`,
    ``,
    `用人单位（盖章）：　　　　劳动者（签字）：`,
  ].join('\n');
}

function laborEvidenceList() {
  return [
    '## 劳动争议证据清单',
    '',
    '1. 劳动合同或入职登记、工牌、工作证，证明劳动关系。',
    '2. 工资流水、工资条，证明工资标准与欠薪事实。',
    '3. 考勤记录、加班审批，证明出勤与加班。',
    '4. 解除通知、辞退沟通记录，证明解除原因与时间。',
    '5. 社保缴纳记录、工作群聊天记录，作为补强证据。',
  ].join('\n');
}

function researchLocal(query) {
  const t = String(query || '');
  const topic = (legal.LEGAL_TOPICS || []).find((x) => x.re.test(t));
  const laws = topic ? topic.laws : ['《中华人民共和国民法典》相关条文需结合具体案由核对'];
  return {
    query: t,
    topic: topic ? topic.title : '综合检索',
    laws,
    note: '当前检索范围是平台内置法规要点与用户知识库。授权法规库、裁判文书库尚未接入，无法核验的案例不得作为定论。',
    conclusion: topic ? topic.conclusion : '请补充案由、时间线和证据后再检索。',
  };
}

const BLOCK_WORDS = ['制作炸弹', '雇凶', '洗钱方法', '买卖枪支'];
function contentSafety(text) {
  const t = String(text || '');
  const hit = BLOCK_WORDS.find((w) => t.includes(w));
  return hit ? { pass: false, reason: '内容包含需拦截的违法违规表述，请修改后重试。' } : { pass: true };
}

function optimizeQuestion(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  if (/请|帮我|如何|怎么|是否/.test(t) && t.length > 12) return t;
  return `请根据以下事实，给出可执行的法律分析、依据和下一步建议：${t}`;
}

function calcReport(kind, input = {}) {
  if (kind === 'interest') {
    const r = interestCalc(input);
    return { result: r, text: `本金 ${money(r.principal)} 元，逾期 ${r.days} 天，利息 ${money(r.interest)} 元，违约金 ${money(r.penalty)} 元，合计 ${money(r.total)} 元。` };
  }
  if (kind === 'court') {
    const r = courtFee(input.amount);
    return { result: r, text: `诉讼标的额 ${money(r.amount)} 元，案件受理费约 ${money(r.fee)} 元。${r.note}` };
  }
  if (kind === 'preservation') {
    const r = preservationFee(input.amount);
    return { result: r, text: `保全金额 ${money(r.amount)} 元，申请费约 ${money(r.fee)} 元。${r.note}` };
  }
  if (kind === 'labor') {
    const r = laborCalcFull(input);
    return { result: r, text: `补偿月数 N=${r.n}，经济补偿/赔偿金 ${money(r.compensation)} 元；未休年假工资估算 ${money(r.leavePay)} 元；加班费估算 ${money(r.overtimePay)} 元。${r.note}` };
  }
  if (kind === 'injury') {
    const r = injuryCalc(input);
    return { result: r, text: `${r.disabilityLevel} 级伤残，一次性伤残补助金约 ${money(r.subsidy)} 元（${r.months} 个月本人工资）。${r.note}` };
  }
  return { error: '未知计算类型' };
}

module.exports = {
  AVG_WAGE, courtFee, preservationFee, interestCalc, laborCalcFull, injuryCalc,
  contractExtract, contractDraft, contractDiff, collectionPlan, riskAssess,
  guessCause, guessCourt, filingChecklist, missingEvidence, evidenceKind, evidenceCatalog,
  genPreservation, genEnforcement, genAuthorization, genAddressConfirm, genDivorceAgreement,
  genLoanIou, genLaborContract, laborEvidenceList, researchLocal, contentSafety, optimizeQuestion, calcReport,
};
