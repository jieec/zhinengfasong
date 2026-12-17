'use strict';
const legal = require('./legal');
const rules = require('./rules');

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
  return { creditor, debtor: creditor && debtor.includes(creditor) ? '' : debtor,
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
  const names = ['creditor', 'debtor', 'account'];
  if (strategy) names.push('goal', 'bottomLine', 'concession');
  for (const k of names) if (!real(v[k])) issues[k] = '请填写真实信息';
  if (!emailOk(v.email)) issues.email = '请填写有效邮箱';
  if (v.dueDate && !legal.validDate(v.dueDate)) issues.dueDate = '请核对付款日期';
  if (lawyer) {
    if (!(amount(v.amount) > 0)) issues.amount = '请填写正数';
    return issues;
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

function questions(card, demo) {
  const values = Object.fromEntries(card.fields.map(f => [f.name, f.value]));
  const issues = errors(values, card.action);
  if (!values.dueDate) issues.dueDate = '付款日未知可留空，仅核对本金';
  const items = card.fields.filter(f => issues[f.name]).map(f => {
    const hint = issues[f.name].replace(/^R-\d+ /, '');
    return '- ' + f.label + '是什么？' + (hint === '请填写真实信息' ? '' : hint + '。');
  });
  return rules.safeText((demo ? '演示数据不会用于执行。\n' : '') +
    (items.length ? '请先确认以下信息\n' + items.join('\n') : '已回填已知信息，请核对后确认。'));
}

function restore(card, values, issues) {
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

module.exports = { extract, questions, errors, restore, trim, real, emailOk, cents, amount };
