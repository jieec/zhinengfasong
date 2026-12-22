'use strict';
const legal = require('./legal');
const rules = require('./rules');
const dialog = require('./dialog');

const trim = v => typeof v === 'string' ? v.trim() : '';
const real = value => !!trim(value) && !/待确认|待填写|待补充|演示|^示例|^未提供$|^无$|^未知|^某某|^legal@debtor-demo\.com$|0200 0012 0920 0000 888/i.test(value);
const emailOk = value => real(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const cents = n => Math.round(Number(n) * 100);
function amount(value) {
  const s = String(value ?? '').trim();
  return /^\d+(?:\.\d{1,2})?$/.test(s) && Number.isSafeInteger(cents(s)) ? Number(s) : NaN;
}

// 只回填带角色的事实。未说明已付金额时，不能把缺失解释为已付零元。
function extract(content) {
  const text = String(content || '').normalize('NFKC');
  if (/演示数据|示例数据|模拟数据|示例金额/.test(text)) return { demo: true };
  const read = re => text.match(re)?.[1]?.trim() || '';
  const creditor = read(/(?:债权人|我方公司|我方|原告)(?:全称|名称)?\s*[:为是]?\s*([^,。;\s、]+?(?:公司|工作室|经营部))(?=[,。;\s、]|$)/)
    || read(/(?:债权人|我方公司|原告)\s*[:为是]\s*([^,。;\s、]+)/);
  const debtor = read(/(?:债务人|欠款方|对方公司|被告)(?:全称|名称)?\s*[:为是]\s*([^,。;\s、]+)/) || legal.extractDebtor(text);
  const contact = read(/(?:对方联系人|联系人|联系姓名)(?:姓名)?\s*[:为是]?\s*([\p{L}·]{2,20})(?=[,。;\s、]|$)/u);
  const phone = read(/(?:对方电话|联系电话|手机号码?|电话|手机)\s*[:为是]?\s*(1[3-9]\d{9}|0[1-9]\d{1,2}-?\d{7,8})(?!\d)/)
    || read(/(?<!\d)(1[3-9]\d{9}|0[1-9]\d{1,2}-?\d{7,8})(?!\d)/);
  const email = read(/(?:对方邮箱|收件邮箱|邮箱)\s*[:为是]?\s*([\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})/)
    || read(/([\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})/);
  const account = read(/(?:收款账户|收款账号|银行账户)\s*[:为是]?\s*([^,。;\n、]+)/);
  const contractNo = read(/合同编号\s*[:为是]?\s*([\w-]+)/);
  const values = legal.parseAmounts(text, { labelled: true });
  // 只记异常标记，不把原始证件号带入卡片、任务或提示词。
  const identity = read(/(?:身份证|证件)(?:号码|号)?\s*[:为是]?\s*([A-Za-z0-9*-]+)/);
  const idWarning = !!identity && !(/^\d{17}[\dXx]$/.test(identity) &&
    legal.validDate(identity.slice(6,10) + '-' + identity.slice(10,12) + '-' + identity.slice(12,14)));
  return { idWarning, creditor, debtor: creditor && debtor.includes(creditor) ? '' : debtor,
    email, phone, account, contractNo, contact, counterpartyName: contact,
    goal: read(/(?:谈判目标|沟通诉求)\s*[:为是]\s*([^,。;\n]+)/),
    bottomLine: read(/(?:协商底线|谈判底线|底线)\s*[:为是]\s*([^,。;\n]+)/),
    concession: read(/(?:可让步空间|让步空间)\s*[:为是]\s*([^,。;\n]+)/),
    dueDate: legal.extractDueDate(text), ...values, amount: values.unpaid };
}

// 直接复用 R-010 的判断，将问题挂在相应字段上。
function errors(v, kind, bound = {}) {
  const issues = {};
  const strategy = kind === 'negotiation_strategy';
  const lawyer = kind === 'lawyer_letter_create';
  const names = ['creditor', 'debtor'];
  if (v.account && !real(v.account)) issues.account = '请核对收款账户或留空';
  for (const k of ['address','account','creditor','debtor','contractNo']) {
    if (/[\r\n]/.test(String(v[k] || ''))) issues[k] = '请使用单行内容';
  }
  if (strategy) names.push('goal', 'bottomLine', 'concession');
  for (const k of names) if (!real(v[k])) issues[k] = '请填写真实信息';
  if (!emailOk(v.email)) issues.email = '请填写有效邮箱';
  if (v.dueDate && !legal.validDate(v.dueDate)) issues.dueDate = '请核对付款日期';
  if (lawyer) {
    if (!(amount(v.amount) > 0)) issues.amount = '请填写正数';
    return issues;
  }
  for (const [key,, choices] of groups[kind] || []) {
    if (v[key] && ![...choices, SKIP, PENDING].includes(v[key])) issues[key] = '请选择列出的选项';
  }
  if (!strategy && v.debtCause === '其他' && !/^[\p{L}·、（）() ]{1,60}$/u.test(trim(v.debtCauseOther))) {
    issues.debtCauseOther = '请简述成因，金额和日期请在事实栏填写';
  }
  const type = strategy ? bound.debtorType : v.debtorType;
  const debtor = trim(v.debtor);
  const enterprise = /(?:公司|企业|事务所|合作社|合伙企业[（(].+?[）)]|工厂|经营部|工作室|集团|厂|商行|中心)$/u.test(debtor);
  const placeholder = rules.negotiationFieldIssues({ counterpartyName: debtor }).counterpartyName;
  if (type === '个人' && (placeholder || enterprise || !/^[\p{L}· ]{2,40}$/u.test(debtor) || /先生|女士|负责人|经理|总$/.test(debtor))) {
    issues.debtor = 'R-010 请填写个人真实姓名，不使用占位称呼';
  }
  if (type === '企业·公司' && (placeholder || !enterprise || debtor.length < 4 || /^(?:有限责任公司|有限公司|对方公司|贵司|公司)$/.test(debtor))) {
    issues.debtor = 'R-010 请填写企业登记全称';
  }
  const contact = strategy ? 'counterpartyName' : 'contact';
  Object.assign(issues, rules.negotiationFieldIssues({ counterpartyName: v[contact], phone: v.phone }, contact));
  const total = amount(v.total), paid = amount(v.paid);
  const balance = strategy ? 'amount' : 'unpaid';
  if (!(total > 0)) issues.total = 'R-005 请填写合同总额';
  if (!(paid >= 0)) issues.paid = 'R-005 请填写已付金额，未付请填 0';
  if (total > 0 && paid >= total) issues.paid = 'R-005 已付应小于总额';
  if (strategy && !(amount(v.amount) > 0)) issues.amount = 'R-005 请核对尚欠本金';
  if (total > paid && paid >= 0 && v[balance] != null && v[balance] !== '' &&
      cents(amount(v[balance])) !== cents(total) - cents(paid)) {
    issues[balance] = 'R-005 尚欠本金应为总额减已付';
  }
  if (strategy) {
    if (!['待确认', '尚未沟通', '愿意协商', '推诿拖延', '明确拒绝'].includes(v.attitude)) issues.attitude = '请确认对方当前态度';
    if (v.unpaid != null && amount(v.unpaid) !== amount(v.amount)) issues.amount = 'R-005 两个本金值不一致';
    if (bound.confirmedFacts) {
      for (const key of ['total', 'paid', 'amount']) {
        if (amount(v[key]) !== (key === 'amount' ? bound.unpaid : bound[key])) issues[key] = 'R-005 与原任务不一致';
      }
      for (const key of ['creditor', 'debtor', 'account', 'dueDate']) {
        if (bound[key] && trim(v[key]) !== bound[key]) issues[key] = '与原任务不一致';
      }
    }
    for (const key of [...names, contact, 'counterpartyTitle', 'phone', 'scenario', 'attitude', 'email']) {
      if (/[\r\n]/.test(trim(v[key]))) issues[key] = '请使用单行内容';
    }
  }
  return issues;
}

const SKIP = '暂不提供';
const PENDING = '待补充';
const groups = {
  collection_confirm: [
    ['debtCause', '欠款成因', ['货物买卖', '工程服务', '借款', '劳动报酬', '其他']],
    ['debtorType', '欠款方类型', ['个人', '企业·公司']],
    ['paymentAgreement', '付款约定', ['有明确约定', '约定不明确', '没有书面约定']],
    ['collectionHistory', '催收历史', ['未催过', '催过对方承诺还款但未履行', '催过对方拒绝或不回应', '催过对方表示资金困难']],
  ],
  negotiation_strategy: [
    ['negotiationGoal', '谈判目标', ['全额回收', '分期回收', '先收部分']],
    ['negotiationAttitude', '对方当前态度', ['愿意沟通', '拖延', '拒绝沟通', '未接触']],
    ['bottomLineType', '我方底线类型', ['可分期', '不可分期', '可减免部分违约金']],
  ],
};

function answers(kind, v) {
  const out = {};
  for (const [key,, choices] of groups[kind]) out[key] = choices.includes(v[key]) ? v[key] : PENDING;
  if (out.debtCause === '其他') out.debtCauseOther = trim(v.debtCauseOther);
  return out;
}

// 与已确认的谈判参数、还款条件分开，偏好只影响建议段。
function negotiationAdvice(d) {
  const tips = {
    全额回收: '先询问一次结清的可行时间',
    分期回收: '逐期询问金额与付款日期',
    先收部分: '分别核实首笔付款和剩余安排',
    愿意沟通: '请对方先提出可行安排',
    拖延: '争取约定下次明确答复的时间',
    拒绝沟通: '先核实拒绝原因，避免重复打扰',
    未接触: '先核实身份和沟通意愿',
    可分期: '核对每期履行能力',
    不可分期: '确认一次结清是否可行',
    可减免部分违约金: '另行核实减免依据和授权',
  };
  const preferences = [d.negotiationGoal, d.negotiationAttitude, d.bottomLineType].filter(x => tips[x]);
  if (!preferences.length) return '';
  return '建议参考（不作为还款条件）' + preferences.join('、') + '。' + preferences.map(x => tips[x]).join('，') + '。';
}

function advice(d) {
  const tips = [];
  if (d.paymentAgreement === '有明确约定' && !d.dueDate) tips.push('请补充具体付款日期，未确认前只核对本金。');
  if (d.paymentAgreement === '没有书面约定') tips.push('利息起算需另行确认，本次仅核对本金。');
  if (d.collectionHistory === '催过对方表示资金困难') tips.push('建议先协商付款安排，也可转入电话谈判。');
  if (d.collectionHistory === '催过对方拒绝或不回应') tips.push('建议保留送达记录，首轮双轨完成后可依次升级至正式催款函、律师函。');
  return tips.join('');
}

// 材料只补空值。原文已填或用户改过的字段，逐个核对差异后才可确认。
function material({ id, name, text }) {
  const { idWarning, ...facts } = extract(text);
  return { id, name, idWarning, facts: facts.demo ? {} : Object.fromEntries(Object.entries(facts).filter(([,v]) => v !== '')) };
}
// 表单中追加材料时，继续用同一规则生成预览。执行仍按用户所属文件从数据库核对。
function preview(file, baseline = {}) {
  const m = material(file);
  const d = { ...m.facts, materials: [m] };
  for (const key of ['total','paid','unpaid']) {
    const n = amount(baseline[key]);
    if (Number.isFinite(n)) d[key] = n;
  }
  if (legal.validDate(baseline.dueDate)) d.dueDate = baseline.dueDate;
  Object.assign(d, legal.completeAmounts(d));
  return { ...m, provisional: dialog.provisional(d) };
}
function collect(content, files) {
  const facts = extract(content);
  const materials = files.map(material);
  for (const file of materials) {
    for (const [k, v] of Object.entries(file.facts)) if (facts[k] === '' || facts[k] == null) facts[k] = v;
  }
  const amounts = legal.completeAmounts(facts);
  return { ...facts, ...amounts, amount: amounts.unpaid, materials };
}
function checkMaterials(card, input, issues) {
  for (const { id, facts } of card.intake.materials) {
    for (const { name } of card.fields) {
      if (facts[name] == null || String(facts[name]) === String(input[name])) continue;
      if (input.materialChecks?.[id]?.[name] !== String(input[name])) {
        issues[name] ||= '材料与填写内容不同，请核对后确认';
      }
    }
  }
}

function decorate(card, facts) {
  const questions = groups[card.action].map(([name, label, choices]) => ({
    name, label, type: 'radio', options: [...choices, SKIP], business: true,
    value: facts[name] === PENDING ? SKIP : facts[name] || '',
  }));
  if (card.action === 'collection_confirm') questions.splice(1, 0, {
    name: 'debtCauseOther', label: '请简述其他成因', type: 'text', business: true,
    showWhen: { name: 'debtCause', value: '其他' }, value: facts.debtCauseOther || '',
  });
  card.fields.unshift(...questions);
  const options = card.action === 'collection_confirm'
    ? ['仅核对本金，暂不主张附加费用', '按约定明确方向补查合同和到期凭证', '按约定不明方向先协商并留存往来记录']
    : ['仅核实沟通意愿，暂不承诺让步', '愿意协商时询问可行安排', '拒绝沟通时先留存记录并停止施压'];
  card.fields.push({ type: 'select', name: 'scenarioChoice', label: '性质或态度暂不明时，选择处理方向（仅供参考）',
    value: options[0], options, conditional: true });
  card.intake = { provisional: dialog.provisional(facts), alerts: dialog.warnings(facts), idWarning: !!facts.idWarning, materials: facts.materials || [], label: '上传材料（选填）',
    hint: '合同、欠条、对账单、付款凭证或催款记录。可识别 DOCX 和文本，其他格式请手动核对。' };
  return card;
}

function questions(card, demo, confirmed = false) {
  const v = Object.fromEntries(card.fields.map(f => [f.name, f.value]));
  const negotiation = card.action === 'negotiation_strategy';
  const money = value => Number.isFinite(amount(value)) ? legal.fmtMoney(value) + ' 元' : '待确认';
  const lines = [
    negotiation ? '开口谈还款并不容易，我们先理清事实和您能接受的安排。' : '一直等不到回款，难免着急。我们先把账理清，再商量怎样开口。',
    (confirmed ? '已确认的事实' : '从现有信息读到的情况，请您核对') + '：合同总额 ' + money(v.total) +
      '，已付 ' + money(v.paid) + '，尚欠 ' + money(negotiation ? v.amount : v.unpaid) + '，付款日期 ' + (v.dueDate || '待确认') + '。',
    '下面几个问题能帮您制定' + (negotiation ? '谈判' : '催款') + '方案。每题都可暂不提供，之后再核对事实。',
  ];
  if (card.intake?.provisional) lines.push(card.intake.provisional);
  if (demo) lines.push('演示数据不会用于执行。');
  const issues = errors(v, card.action);
  const missing = card.fields.filter(f => issues[f.name]).map(f => f.label);
  if (missing.length) lines.push('后续还需核对\n' + missing.map(item => '- ' + item).join('\n'));
  return rules.safeText(lines.join('\n\n'));
}

function scenario(kind, input, card) {
  const unknown = name => !input[name] || [SKIP, PENDING].includes(input[name]);
  const uncertain = kind === 'collection_confirm'
    ? unknown('debtCause') || unknown('paymentAgreement') || input.paymentAgreement === '约定不明确'
    : unknown('negotiationAttitude') || input.negotiationAttitude === '未接触';
  const options = card.fields.find(f => f.conditional).options;
  return uncertain ? (options.includes(input.scenarioChoice) ? input.scenarioChoice : options[0]) : '';
}

function restore(card, values, issues) {
  if (card.intake) card.intake.review = !card.fields.some(f => f.business && issues[f.name]);
  for (const field of card.fields) {
    const value = values[field.name];
    if (typeof value === 'number' || typeof value === 'string') field.value = value;
    if (issues[field.name]) {
      field.error = issues[field.name];
      field.label += '（' + field.error + '）';
    }
  }
  return card;
}

module.exports = { preview, scenario, collect, material, checkMaterials, decorate, answers, advice, negotiationAdvice, extract, questions, errors, restore, trim, real, emailOk, cents, amount };
