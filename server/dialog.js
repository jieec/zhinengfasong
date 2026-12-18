'use strict';

const legal = require('./legal');
const rules = require('./rules');
const playbook = require('./playbook');
const money = n => n === '' || n == null || !Number.isFinite(Number(n)) ? '待确认' : legal.fmtMoney(n) + ' 元';
const labels = { creditor: '债权人', debtor: '债务人', total: '合同总额', paid: '已付', unpaid: '尚欠', dueDate: '付款日期' };
const value = (key, v) => ['total', 'paid', 'unpaid'].includes(key) ? money(v) : v || '待确认';
const balance = d => d.total !== '' && d.paid !== '' && Number.isFinite(+d.total) && Number.isFinite(+d.paid) && +d.total >= +d.paid
  ? (Math.round(d.total * 100) - Math.round(d.paid * 100)) / 100 : null;

function formula(d) {
  const computed = balance(d);
  return '合同总额 − 已付 = 尚欠\n' + money(d.total) + ' − ' + money(d.paid) + ' = ' + money(computed) +
    (computed == null && d.unpaid !== '' && d.unpaid != null ? '（申报尚欠 ' + money(d.unpaid) + '，待核对）' : '');
}
function warnings(d) {
  const alerts = [];
  if (d.idWarning || d.materials?.some(m => m.idWarning)) alerts.push('证件号格式异常，暂不采用该号码。请核对原件，修正或确认暂不使用。');
  if (balance(d) != null && d.unpaid !== '' && d.unpaid != null && balance(d) !== Number(d.unpaid)) {
    alerts.push('尚欠与总额减已付不一致。暂按算式核对，请修正金额口径。');
  }
  for (const m of d.materials || []) {
    for (const [k,label] of Object.entries(labels)) {
      const other = m.facts[k];
      if (other == null || String(other) === String(d[k])) continue;
      alerts.push(label + '不一致，材料中的值为 ' + value(k, other) + '。暂列口述或先填值 ' +
        value(k, d[k]) + '，请对照原件选择或修正。');
    }
  }
  return alerts.map(t => rules.mask(t));
}
function provisional(d) {
  const alerts = warnings(d);
  const points = [];
  if (balance(d) == null || !d.dueDate || alerts.length || d.unpaid === '') {
    if (balance(d) == null || alerts.length || d.unpaid === '') points.push('总额和已付是否与凭证相符，尚欠按哪个口径核对？');
    if (!d.dueDate || alerts.some(t => t.includes('日期'))) points.push('付款日能否确认？无法确认可留空，仅核对本金。');
    if (alerts.length) points.push('请核对下方标出的差异，以哪份信息为准？');
    return '**暂定核算 · 待确认**\n\n- 合同总额 ' + money(d.total) + '\n- 已付 ' + money(d.paid) +
      '\n- 尚欠 ' + money(balance(d) ?? d.unpaid) + '\n- 付款日期 ' + (d.dueDate || '待确认') +
      '\n\n' + formula(d) + '\n\n' + points.map((p,i) => (i+1) + '. ' + p).join('\n');
  }
  return '';
}
function confirmedList(d, original = {}) {
  const diffs = [];
  for (const [k, label] of Object.entries(labels)) {
    const values = new Set([original[k], ...(d.materials || []).map(m => m.facts[k])]);
    for (const v of values) if (v !== '' && v != null && String(v) !== String(d[k])) {
      diffs.push(label + ' ' + value(k,v) + ' → ' + value(k,d[k]));
    }
  }
  return rules.mask(['**最终提取清单 · 已按确认值重算**',
    ...Object.entries(labels).map(([k,l]) => '- ' + l + ' ' + value(k,d[k])),
    formula(d), diffs.length ? '与暂定或材料的差异 · ' + diffs.join('，') : '',
    d.idExcluded ? '格式异常的证件号已排除，请另行核对原件。' : '',
    d.scenarioChoice ? '暂按' + d.scenarioChoice + '推进，事实性质待确认。' : '',
  ].filter(Boolean).join('\n'));
}

const choices = {
  A: '温和催款 · 首轮提醒后可发正式催款函。期限较宽，力度温和，成本较低，适合仍愿沟通的情形。',
  B: '律师函升级 · 依次完成提醒、正式函和律师审核。周期适中，力度较强，成本较高，适合多次催告无果。',
  C: '立案准备 · 依次完成前置步骤并整理证据，必要时评估保全。周期较长，力度强，成本较高，适合明确争议。',
};
function plans(d) {
  const refused = d.collectionHistory === '催过对方拒绝或不回应';
  const [plan,reason] = rules.needsReview(d.unpaid) ? ['C','标的较大，先复核证据和执行风险'] :
    refused || d.collectionHistory === '催过对方承诺还款但未履行' ? ['B','前次沟通未能回款，宜留存正式送达记录'] :
      ['A','先保留协商空间，降低沟通成本'];
  return Object.entries(choices).map(([k,v]) => '**' + k + '** ' + v).join('\n\n') +
    '\n\n推荐 ' + plan + '，' + reason + '。均从首轮提醒开始，后续逐步确认。您想采用哪档方案？';
}
function checklist(d, type) {
  // 独立律师函只申报本金，不把内部核算用的已付零元当成用户事实。
  if (d.principalOnly) d = { ...d, total: '', paid: '' };
  return rules.mask(['**' + type + ' · 基本信息清单**',
    ...Object.entries(labels).map(([k,l]) => '- ' + l + ' ' + (d[k] === '' || d[k] == null ? '待提供' : value(k,d[k]))),
    '- 欠款成因 ' + (d.debtCauseOther || (d.debtCause === '待补充' ? '' : d.debtCause) || '待提供'), '- 合同编号 ' + (d.contractNo || '待提供'),
    '- 收件邮箱 ' + d.email, '- 收件地址 ' + (d.address || '待提供'), '- 收款账户 ' + (d.account || '待提供'),
  ].join('\n'));
}
function report(title, d, conclusion, source, risk, question) {
  const bd = d.interestDetail;
  const lines = ['**' + title + ' · ' + conclusion + '**', '依据 · R-005、R-006，' + source,
    '测算 · 截至 ' + playbook.schedule().start, formula(d),
    '- 合同总额 ' + money(d.total) + '，已付 ' + money(d.paid) + '，尚欠本金 ' + money(d.unpaid),
    '- 约定付款日期 ' + (d.dueDate || '待确认')];
  if (bd?.days && d.dueDate && d.paymentAgreement !== '没有书面约定') {
    lines.push('- 逾期利息估算 ' + money(bd.principal) + ' × ' + bd.lprPercent + '% × ' + bd.days + ' ÷ 365 = ' + money(bd.interest),
      '- 违约金估算 ' + money(bd.principal) + ' × ' + bd.penaltyDaily + ' × ' + bd.days + ' = ' + money(bd.penalty),
      '- 合计 ' + money(bd.totalDue) + '，减免估算 ' + money(bd.waiver) + '，减免后 ' + money(bd.waiverTotal),
      '估算以实际凭证/法院认定为准。');
  }
  lines.push('风险提示 · ' + risk, '下一步 · ' + question);
  return rules.mask(lines.join('\n'));
}
function progress(kind, d) {
  const labels = { collection_dispatch: '双轨发送', collection_call: '提醒外呼', negotiation_call: '谈判外呼',
    doc_seal: '盖章', filing_submit: '立案提交', collection_send: '文书发送' };
  if (!labels[kind]) return;
  const partial = kind === 'collection_dispatch' ? d.flow.stage !== 'reminder_sent' :
    kind === 'collection_call' ? !d.channels.phone.connected : kind === 'negotiation_call' && !d.lastCall.connected;
  const steps = ['准备中', '执行中', partial ? '部分完成' : '已完成', '等待回执'].map((label,i) =>
    ({ label, status: i === 3 ? 'pending' : 'done' }));
  if (kind === 'filing_submit') steps.push({ label: '已生成模拟提交回执，未接入法院', status: 'done' });
  if (kind === 'doc_seal') steps.push({ label: '仅盖章，待另行确认发送', status: 'pending' });
  if (['collection_call','collection_dispatch','negotiation_call','collection_send'].includes(kind)) {
    const s = d.schedule || playbook.schedule();
    steps.push({ label: '无回复时 D+3（' + s.reminder + '）跟进，D+7（' + s.escalation +
      '）仍无回复再评估升级。部分回复先核对剩余争议，明确拒绝则留存记录并评估人工介入。不会自动发送。', status: 'pending' });
  }
  return { title: labels[kind] + ' · 模拟执行记录', steps };
}


// 只公开检查名称、编号和字段名。草稿、模型思维文本与字段值均不在摘要内。
function summarize(trace) {
  for (const step of trace) {
    step.ruleIds = [...new Set([...(step.ruleIds || []), ...((step.action + ' ' + step.detail).match(/R-\d{3}/g) || [])])];
    step.checks ||= [];
    if (step.agent === 'review' && step.context?.fields?.includes('draft')) {
      step.checks.push('R-005 金额与日期', 'R-012 标识和免责声明', 'R-013 脱敏');
    }
    step.checks = [...new Set(step.checks)];
    step.tier ||= 'rule';
    step.fields = [...new Set([...(step.context?.fields || []), ...(step.modelContext?.fields || [])])];
  }
  return trace;
}
function handoff(cards, reason, taskId) {
  const entry = { label: '转真人律师 · 提交待分配工单', action: 'expert_review', question: reason, taskId };
  let card = cards.find(c => c.type === 'actions');
  if (!card) {
    card = { id: 'human', type: 'actions', buttons: [] };
    cards.splice(cards.filter(c => c.type === 'form').length, 0, card);
  }
  card.title = reason + '。可申请人工接手，预计通过站内消息沟通，当前仅模拟登记。';
  if (!card.buttons.some(b => b.action === 'expert_review')) card.buttons.push(entry);
}
function consultation(text) {
  const human = /转(?:接)?(?:真人|人工)|找(?:个|位)?(?:真人|人工)?律师|人工(?:律师|复核|服务)|真人律师/.test(text);
  const direct = /法律依据|法条|类案|判例|案例|什么是|是什么|什么意思|如何定义|概念|法律规定|第[一二三四五六七八九十百千零\d]+条/.test(text);
  const concrete = !direct && !human && !/帮我催款|起草|制定.*大纲|提交立案|审查合同/.test(text) && /我|本人|本案|我们|对方|房东|公司|客户/.test(text) && /怎么办|怎么处理|能否|该如何|能不能|如何维权/.test(text);
  const missing = [];
  if (concrete) {
    if (!/合同|借款|欠款|买卖|劳动|公司|租赁|朋友|同事|家人/.test(text)) missing.push(['relation','双方关系与争议事项']);
    if (!/年|月|日|昨天|今天|上周|最近|\d{4}-/.test(text)) missing.push(['when','事情发生或履行的时间']);
    if (!/凭证|证据|转账|记录|书面|证明|欠条/.test(text)) missing.push(['proof','现有材料或证据']);
  }
  return { human, direct, concrete, missing };
}
module.exports = { formula, warnings, provisional, confirmedList, choices, plans, checklist, report, progress, summarize, handoff, consultation };
