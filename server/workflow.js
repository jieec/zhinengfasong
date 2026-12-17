'use strict';
const rules = require('./rules');
const legal = require('./legal');
const playbook = require('./playbook');

const transitions = {
  collection: { facts_ready: ['facts_confirmed'], facts_confirmed: ['reminder_ready'],
    reminder_ready: ['reminder_sent'], reminder_sent: ['letter_ready'], letter_ready: ['letter_sent'],
    letter_sent: ['lawyer_letter_ready'] },
  lawyer_letter: { open: ['lawyer_letter_ready'] },
  filing: { open: ['filing_incomplete', 'filing_materials_ready'] },
  negotiation: { open: ['negotiation_ready'], negotiation_ready: ['negotiation_ready', 'negotiation_called'],
    negotiation_called: ['transcript_pending', 'negotiation_done'], transcript_pending: ['negotiation_done'],
    negotiation_done: ['terms_confirmed', 'negotiation_called'], terms_confirmed: ['agreement'] },
};
const shared = {
  lawyer_letter_ready: ['lawyer_letter_reviewed'], lawyer_letter_reviewed: ['lawyer_letter_sealed'],
  lawyer_letter_sealed: ['lawyer_letter_sent'], lawyer_letter_sent: ['filing_incomplete', 'filing_materials_ready'],
  filing_incomplete: ['filing_materials_ready'], filing_materials_ready: ['filed'],
};

const readOnly = new Set(['workflow_review', 'negotiation_from_task', 'filing_from_task']);
const trim = value => typeof value === 'string' ? value.trim() : '';
const real = value => !!trim(value) && !/待确认|待填写|待补充|演示|^示例|^未提供$|^无$|^未知|^某某|^legal@debtor-demo\.com$|0200 0012 0920 0000 888/i.test(value);
const emailOk = value => real(value) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const money = n => legal.fmtMoney(n) + ' 元';
const cents = n => Math.round(Number(n) * 100);
function amount(value) {
  const s = String(value ?? '').trim();
  return /^\d+(?:\.\d{1,2})?$/.test(s) && Number.isSafeInteger(cents(s)) ? Number(s) : NaN;
}
function requireStep(ok, message) {
  if (!ok) throw new WorkflowError(message);
}
class WorkflowError extends Error {}
function missingFiling(f) {
  return [
    [real(f.plaintiff), '原告'], [real(f.defendant), '被告'], [real(f.cause), '案由'],
    [amount(f.amount) > 0, '有效标的额'], [real(f.court) && /法院$/.test(f.court), '管辖法院'],
    [real(f.facts), '事实与理由'], [legal.validDate(f.dueDate), '应付款日期'],
    [f.materials === '已核对', '主体、证据及签章材料'], [f.authority === '已核对', '管辖及代理授权'],
  ].filter(([ok]) => !ok).map(([, label]) => label);
}

module.exports = function workflow(deps) {
  const { db, now, uid, sha256, quota, createTask, createDoc, addEvidence, actionMessage,
    docCard, actionsCard, stepsCard, formCard, collectionSteps, buildFilingForm, buildNegotiationForm, callTranscriptDoc } = deps;
  db.exec('CREATE TABLE IF NOT EXISTS workflow_results (key TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL)');
  function lookup(table, id, owner) {
    if (!id) return null;
    const row = db.prepare('SELECT * FROM ' + table + ' WHERE id=? AND user_id=?').get(id, owner);
    requireStep(row, '任务、文书或申请不存在，或与当前用户不匹配');
    return row;
  }
  function approved(id, userId) {
    if (!id) return false;
    const ticket = lookup('expert_reviews', id, userId);
    return ticket.status === 'approved' && !!ticket.result;
  }
  function context(kind, user, body) {
    const doc = lookup('documents', body.docId, user.id);
    const filing = lookup('filings', body.filingId, user.id);
    const taskId = body.taskId || doc?.task_id || filing?.task_id;
    const task = lookup('tasks', taskId, user.id);
    requireStep(!doc || (task && doc.task_id === task.id), '文档与任务不一致');
    requireStep(!filing || (task && filing.task_id === task.id), '立案申请与任务不一致');
    if (body.convId) {
      lookup('conversations', body.convId, user.id);
      requireStep(!task?.conv_id || body.convId === task.conv_id, '会话与任务不一致');
    }
    const data = task ? JSON.parse(task.data) : {};
    if (task && data.flow?.stage !== task.status) return { error: '任务阶段不一致，请重新确认事实' };
    if (kind === 'negotiation_call' && body.outlineDocId !== data.outlineDocId) return { error: '请确认当前版本大纲' };
    const strategy = kind === 'negotiation_strategy';
    const value = kind === 'collection_confirm' ? (cents(body.total) - cents(body.paid)) / 100 :
      kind === 'filing_create' ? amount(body.amount) : filing?.amount ?? (task ? data.unpaid ?? data.amount : body.amount);
    return { task, doc, filing, data, amount: value,
      expertApproved: data.reviewAmount === value && approved(data.reviewId, user.id),
      phone: strategy ? body.phone : data.phone,
      counterpartyName: strategy ? body.counterpartyName : data.counterpartyName,
      unmaskedDocument: doc && ['collection_send', 'collection_dispatch'].includes(kind) && rules.mask(doc.content) !== doc.content };
  }

  // 同步事务覆盖额度、文书、证据、历史及首次响应。模型调用不进入事务。
  function execute(kind, user, body, ctx) {
    // R-004 以执行对象和版本标识高风险动作，忽略时间戳等非业务字段。
    const ids = {
      collection_send: [body.docId, body.to], collection_dispatch: [body.docId, body.to, body.priorCallId],
      collection_call: [ctx.data.reminderDocId], doc_seal: [body.docId],
      negotiation_call: [body.outlineDocId, body.priorCallId], filing_submit: [body.filingId],
    };
    const fields = ids[kind] ? [ctx.task?.id, ...ids[kind]] : Object.keys(body).sort().map(k => [k, body[k]]);
    const key = sha256(JSON.stringify([user.id, kind, fields]));
    db.exec('BEGIN IMMEDIATE');
    try {
      const cached = !readOnly.has(kind) && db.prepare('SELECT result FROM workflow_results WHERE key=?').get(key);
      if (cached) { db.exec('COMMIT'); return JSON.parse(cached.result); }
      const out = perform(kind, user, body, ctx);
      if (!readOnly.has(kind) && !out.message.meta.incomplete) {
        db.prepare('INSERT INTO workflow_results VALUES (?,?,?)').run(key, JSON.stringify(out), now());
      }
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      if (e instanceof WorkflowError) return { error: e.message };
      throw e;
    }
  }

  function perform(kind, user, body, ctx) {
    const { doc, filing } = ctx;
    let { task, data: d } = ctx;
    const conv = { id: body.convId || task?.conv_id || '' };
    const at = (...states) => requireStep(task && states.includes(task.status), '当前阶段不允许此操作：' + (task?.status || '缺少任务'));
    function start(type, title) {
      const id = createTask(user.id, conv.id || null, type, title);
      task = lookup('tasks', id, user.id);
      d = JSON.parse(task.data);
    }
    function move(stage, patch = {}) {
      const prev = task.status;
      if (stage !== prev || stage === 'negotiation_ready') {
        const allowed = transitions[task.type]?.[prev] || shared[prev] || [];
        requireStep(allowed.includes(stage), '禁止跳步或倒退：' + prev + ' → ' + stage);
      }
      const time = now();
      const history = d.flow?.history || [];
      if (prev !== stage || stage === 'negotiation_ready') history.push({ stage, at: time });
      const flow = { stage, stageAt: history.at(-1)?.at || time, history };
      d = { ...d, ...patch, flow };
      db.prepare('UPDATE tasks SET status=?,data=?,updated_at=? WHERE id=? AND user_id=?')
        .run(stage, JSON.stringify(d), time, task.id, user.id);
      task.status = stage;
    }
    function consume(item) {
      const result = quota.consume(user, item);
      requireStep(result.ok, result.error);
    }
    function ticket(question) {
      const id = uid('exp_');
      db.prepare("INSERT INTO expert_reviews (id,user_id,question,status,created_at) VALUES (?,?,?,'pending',?)")
        .run(id, user.id, task.id + ' · ' + question, now());
      return id;
    }
    function reviewAmount(value) {
      if (!rules.needsReview(value)) return;
      if (d.reviewAmount !== value || !d.reviewId) {
        d.reviewAmount = value;
        d.reviewId = ticket('R-008 标的额人工复核 ' + money(value));
      }
    }
    const pending = () => !!d.reviewId && !approved(d.reviewId, user.id);
    const button = (label, action, extra = {}) => ({ label, action, taskId: task.id, ...extra });
    const next = (...buttons) => actionsCard('下一步', buttons);
    const deliver = (item, summary) => docCard(item, { summary, actions: [
      { label: '预览', action: 'preview_doc', docId: item.id },
      { label: '下载 Word', action: 'download_doc', docId: item.id },
    ] });
    function result(text, cards = [], extra = {}) {
      const manualReview = pending();
      if (manualReview) {
        text = rules.MANUAL_DRAFT + ' R-008 工单 ' + d.reviewId + '\n\n' + text;
        cards.push(next(button('查看人工复核结果', 'workflow_review')));
      }
      return actionMessage(user, body, text, cards, { taskId: task?.id, manualReview, ...extra });
    }
    function document(type, title, content) {
      return createDoc(user.id, { taskId: task.id, convId: conv.id, docType: type, title,
        content: (pending() && type !== '律师函' ? rules.MANUAL_DRAFT + '\n\n' : '') + content });
    }
    function evidence(name, content, category = '送达记录') {
      addEvidence(user.id, { taskId: task.id, name, kind: category, source: '本地模拟', content });
    }
    function checkDoc(id, type) {
      requireStep(doc && doc.id === id && doc.doc_type === type, '文书类型或版本与任务不一致');
    }
    function contacts() {
      requireStep(d.confirmedFacts && real(d.creditor) && real(d.debtor), '请先确认双方主体及欠款事实');
      requireStep(emailOk(d.email), '请补充有效收件邮箱');
      const errors = rules.negotiationIssues({ counterpartyName: d.contact, phone: d.phone });
      requireStep(!errors.length, errors.join('；'));
    }
    function sendButton(id, label) {
      return button(label, 'collection_send', { docId: id, to: d.email });
    }
    function prior(data) {
      return [data.channels?.email?.sent && '已发送提醒邮件', data.channels?.phone?.connected && '已电话提醒',
        data.letterSentAt && '已发送正式催款函', data.lawyerSentAt && '已发送律师函'].filter(Boolean).join('、');
    }
    function callRecord(call, facts) {
      const record = document('外呼录音转写', '通话记录 · ' + call.callId, callTranscriptDoc(call, facts));
      evidence('模拟外呼 ' + call.callId, call.transcript, '通话记录');
      return { id: call.callId, recordingNo: call.recordingNo, recordingFile: call.recordingFile, durationSec: call.durationSec,
        connected: call.connected, at: call.startedAt, docId: record.id, result: call.resultLabel };
    }

    if (kind === 'collection_confirm') {
      at('facts_ready');
      requireStep(body.demo !== true && body.source !== 'demo', '演示数据不能用于执行，请核对真实事实');
      const total = amount(body.total), paid = amount(body.paid);
      requireStep(total > paid && paid >= 0, 'R-005 请核对合同总额和已付金额');
      const unpaid = (cents(total) - cents(paid)) / 100;
      if (body.unpaid != null && body.unpaid !== '') requireStep(amount(body.unpaid) === unpaid, 'R-005 尚欠金额必须等于合同总额减已付金额');
      const creditor = trim(body.creditor), debtor = trim(body.debtor), account = trim(body.account);
      requireStep(real(creditor) && real(debtor) && real(account), '请确认债权人、债务人和真实收款账户');
      const dueDate = trim(body.dueDate);
      requireStep(!dueDate || legal.validDate(dueDate), '请核对付款日期');
      const phone = trim(body.phone), contact = trim(body.contact || body.counterpartyName), email = trim(body.email);
      const errors = rules.negotiationIssues({ counterpartyName: contact, phone });
      requireStep(!errors.length && emailOk(email), [...errors, !emailOk(email) && '请填写有效收件邮箱'].filter(Boolean).join('；'));
      const facts = legal.collectionFacts('', [], { creditor, debtor, account, email, total, paid, dueDate, contractNo: trim(body.contractNo) });
      const bd = playbook.interestBreakdown(facts);
      reviewAmount(unpaid);
      move('facts_confirmed', { ...facts, contact, phone, confirmedFacts: true, interestDetail: bd,
        origins: { ...d.origins, parties: 'confirmed', amounts: 'confirmed', dueDate: dueDate ? 'confirmed' : 'pending', contacts: 'confirmed' },
        interest: bd.interest, penalty: bd.penalty, totalDue: bd.totalDue });
      return result('已核对本金 ' + money(unpaid) + '。' + (dueDate ? '约定付款日：' + dueDate : '付款日期待确认，暂不核算逾期费用。'),
        [stepsCard('阶梯式催款进度', collectionSteps(task.status)), next(button('准备首轮友好提醒', 'collection_remind'),
          button('定制谈判大纲', 'negotiation_from_task'))]);
    }
    if (kind === 'collection_remind') {
      at('facts_confirmed');
      contacts();
      const schedule = playbook.schedule();
      const reminder = document('首轮催款提醒', '首轮友好提醒 · ' + d.debtor,
        playbook.reminderScript({ ...d, schedule }, d.interestDetail));
      move('reminder_ready', { reminderDocId: reminder.id, schedule });
      const callee = d.contact + ' ' + rules.mask(d.phone);
      const offer = d.overdueDays ? '减免金额 ' + money(d.interestDetail.waiver) + '，减免后应付 ' + money(d.interestDetail.waiverTotal) : '暂不计算逾期费用及减免金额';
      return result('首轮提醒已准备。提醒期限 ' + schedule.reminder + '，' + offer + '。', [
        deliver(reminder, '邮件正文和电话话术'), stepsCard('阶梯式催款进度', collectionSteps(task.status)),
        next(button('邮件 + 电话双轨发送（模拟）', 'collection_dispatch', { docId: reminder.id, to: d.email, callee }),
          button('仅电话提醒（模拟）', 'collection_call', { docId: reminder.id, callee }))]);
    }
    if (kind === 'collection_dispatch' || kind === 'collection_call') {
      at('reminder_ready');
      contacts();
      requireStep(!body.callKind || body.callKind === 'reminder', '仅支持首轮提醒');
      const dual = kind === 'collection_dispatch';
      checkDoc(d.reminderDocId, '首轮催款提醒');
      const channels = { ...d.channels };
      if (channels.phone && !channels.phone.connected) {
        requireStep(dual && body.priorCallId === channels.phone.id, '请根据最近的未接通记录确认重拨');
      }
      if (!dual && channels.phone?.connected) return result('电话已接通，请补齐邮件。');
      if (!channels.phone?.connected) {
        consume('call');
        const call = playbook.simulateCall({ facts: d, attitude: body.attitude });
        channels.phone = callRecord(call, d);
        channels.attempts = [...(channels.attempts || []), channels.phone];
      }
      if (dual && !channels.email?.sent) {
        requireStep(body.to === d.email, '收件人与确认信息不一致');
        channels.email = { sent: true, at: now(), to: d.email, docId: doc.id };
        db.prepare('UPDATE documents SET sent_to=?,sent_at=? WHERE id=?').run(d.email, channels.email.at, doc.id);
        evidence('首轮提醒邮件', d.email + '\n' + doc.content);
      }
      const done = channels.email?.sent && channels.phone?.connected;
      move(done ? 'reminder_sent' : 'reminder_ready', { channels, nextFollowUpAt: done ? d.schedule.reminder : null });
      return result(done ? '已模拟完成双轨跟进。D+3 跟进日 ' + d.schedule.reminder + '，D+7 跟进日 ' + d.schedule.escalation + '。'
        : channels.email?.sent ? '邮件已发送，电话尚未接通。' : '邮件尚未发送，请补齐双轨。', [
        stepsCard('双轨跟进', [{ label: '提醒邮件', status: channels.email?.sent ? 'done' : 'pending' },
          { label: '电话提醒', status: channels.phone.connected ? 'done' : 'pending' }]),
        deliver(lookup('documents', channels.phone.docId, user.id), '模拟外呼记录'),
        next(done ? button('生成正式催款函', 'collection_letter') :
          button(channels.email?.sent ? '确认仅重拨电话（模拟）' : '补齐双轨发送（模拟）', 'collection_dispatch', {
            docId: d.reminderDocId, to: d.email, callee: d.contact + ' ' + rules.mask(d.phone),
            priorCallId: channels.phone.connected ? undefined : channels.phone.id, phoneOnly: !!channels.email?.sent,
          }),
        button('定制谈判大纲', 'negotiation_from_task'))]);
    }
    if (kind === 'collection_letter') {
      at('reminder_sent');
      requireStep(d.channels?.phone?.connected && d.channels?.email?.sent, '请先完成双轨提醒');
      const letter = document('催款函', '正式催款函 · ' + d.debtor, legal.genCollectionLetter(d));
      move('letter_ready', { letterDocId: letter.id });
      return result('正式催款函已生成，请核对文书与收件人。', [deliver(letter, '正式催款函'),
        next(sendButton(letter.id, '发送正式催款函'))]);
    }

    if (['collection_escalate', 'lawyer_letter', 'lawyer_letter_create'].includes(kind)) {
      if (kind === 'lawyer_letter_create') {
        requireStep(!task && real(body.creditor) && real(body.debtor) && amount(body.amount) > 0 &&
          emailOk(body.email) && real(body.account) && (!body.dueDate || legal.validDate(body.dueDate)), '请核对主体、账户、日期、金额与收件人');
        start('lawyer_letter', '律师函 · ' + body.debtor);
        d = { ...d, ...legal.collectionFacts('', [], { total: amount(body.amount), paid: 0, creditor: body.creditor,
          debtor: body.debtor, dueDate: body.dueDate, account: body.account, email: body.email }), confirmedFacts: true };
        reviewAmount(d.unpaid);
      } else {
        at('letter_sent');
        requireStep(d.letterSentAt && d.letterDocId, '未完成正式催款函送达');
      }
      const draft = document('律师函', '律师函 · ' + d.debtor, '【律师审核前仅为草稿】\n' + legal.genLawyerLetter(d));
      const reviewId = ticket('R-011 律师函审核 · ' + draft.id + ' · ' + sha256(draft.content));
      move('lawyer_letter_ready', { lawyerDocId: draft.id, lawyerReviewId: reviewId, lawyerHash: sha256(draft.content) });
      return result('律师函草稿已提交审核。R-011 工单 ' + reviewId + '，审核通过后方可盖章。', [
        deliver(draft, '待审核草稿'), next(button('查看律师审核结果', 'workflow_review'))], { reviewId });
    }
    if (kind === 'workflow_review') {
      requireStep(task && (d.reviewId || d.lawyerReviewId), '无关联审核');
      for (const id of [d.reviewId, d.lawyerReviewId]) {
        if (id && lookup('expert_reviews', id, user.id).status === 'rejected') {
          return result('工单 ' + id + ' 已被驳回，请核对材料后重新起草。');
        }
      }
      if (pending()) return result('R-008 尚未通过，请等待专家复核。');
      if (task.status === 'lawyer_letter_ready') {
        if (!approved(d.lawyerReviewId, user.id)) return result('R-011 尚未通过律师审核。', [next(button('查看律师审核结果', 'workflow_review'))]);
        move('lawyer_letter_reviewed');
      }
      if (task.status === 'lawyer_letter_reviewed') {
        return result('律师函审核已通过，等待人工确认盖章。', [next(button('确认盖章（模拟）', 'doc_seal', { docId: d.lawyerDocId }))]);
      }
      return result('人工复核已通过，可继续原任务。');
    }
    if (kind === 'doc_seal') {
      checkDoc(d.lawyerDocId, '律师函');
      requireStep(approved(d.lawyerReviewId, user.id) && d.lawyerHash === sha256(doc.content), 'R-011 当前律师函未经审核');
      at('lawyer_letter_reviewed');
      const signer = JSON.parse(lookup('expert_reviews', d.lawyerReviewId, user.id).result);
      requireStep(signer.firm && signer.reviewer && signer.license, 'R-011 缺少审核署名');
      consume('seal');
      const content = rules.safeText(doc.content.replace(rules.MANUAL_DRAFT, '').replace('【律师审核前仅为草稿】', '')
        .replaceAll('律所待审核', () => signer.firm).replaceAll('承办律师待审核', () => signer.reviewer)
        .replace('执业证号：待核验', () => '执业证号：' + signer.license).replace('联系电话：待核验', '').trim());
      db.prepare('UPDATE documents SET sealed=1,content=? WHERE id=?').run(content, doc.id);
      evidence('模拟签章 · ' + doc.id, content, '盖章文书');
      move('lawyer_letter_sealed', { sealedDocId: doc.id, sealedAt: now() });
      return result('已模拟盖章，尚未发送。', [deliver({ ...doc, sealed: 1 }, '已盖章律师函'),
        next(sendButton(doc.id, '发送盖章律师函'))]);
    }
    if (kind === 'collection_send') {
      requireStep(d.confirmedFacts && task && doc && !doc.sent_at && emailOk(body.to) && body.to === d.email, '请检查文书、发送记录和已确认收件人');
      if (task.type === 'collection') contacts();
      const buttons = [];
      if (doc.doc_type === '律师函') {
        checkDoc(d.lawyerDocId, '律师函');
        requireStep(doc.sealed && d.sealedDocId === doc.id && approved(d.lawyerReviewId, user.id), 'R-011 请先审核并盖章');
        at('lawyer_letter_sealed');
        move('lawyer_letter_sent', { lawyerSentAt: now() });
        buttons.push(button('转线上立案', 'filing_from_task'));
      } else if (doc.doc_type === '还款协议') {
        checkDoc(d.agreementDocId, '还款协议');
        at('agreement');
        move('agreement', { agreementSentAt: now() });
      } else {
        checkDoc(d.letterDocId, '催款函');
        at('letter_ready');
        requireStep(d.channels?.email?.sent && d.channels?.phone?.connected, '未完成双轨提醒');
        move('letter_sent', { letterSentAt: now(), nextFollowUpAt: d.schedule.escalation });
        buttons.push(button('起草律师函并提交审核', 'collection_escalate'), button('定制谈判大纲', 'negotiation_from_task'));
      }
      db.prepare('UPDATE documents SET sent_to=?,sent_at=? WHERE id=?').run(d.email, now(), doc.id);
      evidence(doc.title + ' · 发送记录', [d.email, now(), sha256(doc.content)].join('\n'));
      return result(doc.doc_type + '已模拟发送至 ' + d.email, buttons.length ? [next(...buttons)] : []);
    }

    if (kind === 'negotiation_from_task') {
      requireStep(task?.type === 'collection' && d.confirmedFacts, '请先核对催款事实');
      const form = buildNegotiationForm(user, conv, '', { ...d, amount: d.unpaid, taskId: task.id, counterpartyName: d.contact });
      return result(form.text, form.cards);
    }
    if (kind === 'negotiation_strategy') {
      const source = task?.type === 'collection' ? task : null;
      if (source) requireStep(d.confirmedFacts, '请先确认催款事实');
      else if (task) at('negotiation_ready');
      const value = amount(body.amount ?? d.unpaid);
      const paid = amount(body.paid ?? d.paid);
      const total = amount(body.total ?? d.total);
      requireStep(value > 0 && paid >= 0 && cents(total) === cents(value) + cents(paid), 'R-005 请核对总额、已付和未付');
      if (body.unpaid != null) requireStep(amount(body.unpaid) === value, 'R-005 尚欠金额不一致');
      if (task) requireStep(value === d.unpaid && total === d.total && paid === d.paid, 'R-005 与任务已确认金额不符');
      const info = {};
      for (const k of ['creditor','debtor','account','email','counterpartyName','phone','counterpartyTitle',
        'scenario','attitude','goal','bottomLine','concession']) info[k] = trim(body[k] ?? d[k]);
      requireStep(real(info.creditor) && real(info.debtor) && real(info.account) && emailOk(info.email), '请核对双方主体、收款账户及邮箱');
      if (source) requireStep(['creditor', 'debtor', 'account'].every(k => info[k] === d[k]), '主体或账户与催款任务不一致');
      requireStep(real(info.goal) && real(info.bottomLine) && real(info.concession), '请确认谈判目标、底线与可让步空间');
      requireStep(Object.values(info).every(v => !/[\r\n]/.test(v)), '大纲字段不得夹带其他发言');
      const data = { ...info, confirmedFacts: true, total, paid, unpaid: value, amount: value,
        contractNo: d.contractNo, dueDate: d.dueDate, overdueDays: d.overdueDays, schedule: d.schedule,
        parentTaskId: source?.id || d.parentTaskId, priorAction: source ? prior(d) : d.priorAction };
      if (!task || source) start('negotiation', '谈判 · ' + info.debtor);
      reviewAmount(value);
      const outline = document('谈判大纲', '谈判大纲 · ' + info.debtor, playbook.negotiationOutline(data));
      move('negotiation_ready', { ...data, outlineDocId: outline.id });
      return result('请核对谈判大纲和被叫信息。', [deliver(outline, '待确认大纲'),
        next(button('确认大纲 · 发起 AI 外呼（模拟）', 'negotiation_call', { outlineDocId: outline.id }))]);
    }
    if (kind === 'negotiation_call') {
      at('negotiation_ready', 'negotiation_done');
      requireStep(d.confirmedFacts && d.outlineDocId && body.outlineDocId === d.outlineDocId, '请确认当前版本大纲');
      if (task.status === 'negotiation_done') requireStep(!d.consensus?.explicit && body.priorCallId === d.lastCall.id, '请核对上次外呼记录');
      consume('call');
      const calls = d.calls || [];
      const call = playbook.simulateCall({ kind: 'negotiation', data: d, retry: calls.length + 1 });
      const current = { ...callRecord(call, d), outlineDocId: d.outlineDocId };
      move('negotiation_called', { confirmedOutlineId: d.outlineDocId, calls: [...calls, current],
        lastCall: current, transcript: call.transcript, minutes: null, minutesCallId: null, consensus: null });
      return result('已模拟外呼，编号 ' + current.id, [deliver(lookup('documents', current.docId, user.id), '本次外呼'),
        next(button('生成本次通话纪要', 'negotiation_analyze', { callId: current.id }))], { callId: current.id });
    }
    function termsForm() {
      return formCard('', '补充并确认双方还款条件', '请根据双方已确认的条件填写。尚欠本金 ' + money(d.unpaid) + '，余款按本金减首期计算。', [
        { name: 'firstPay', label: '首期金额（元）', type: 'number', required: true },
        { name: 'firstDate', label: '首期付款日', type: 'date', required: true },
        { name: 'restDate', label: '余款付款日', type: 'date', required: true },
      ], '确认双方还款条件', 'negotiation_terms', { taskId: task.id, convId: conv.id, callId: d.lastCall.id });
    }
    if (kind === 'negotiation_analyze') {
      at('negotiation_called', 'transcript_pending');
      const callId = d.lastCall.id;
      requireStep(body.callId === callId, '请指定本次外呼记录');
      const transcript = trim(d.transcript) || trim(body.transcript);
      if (!transcript) {
        move('transcript_pending');
        return result('暂无转写，待补材料。', [formCard('', '补充本次外呼转写', callId, [
          { name: 'transcript', type: 'textarea', label: '请逐行标注我方、对方', required: true },
        ], '补充转写并生成纪要', kind, { taskId: task.id, convId: conv.id, callId })], { incomplete: true });
      }
      const { minutes, consensus } = legal.analyzeTranscript(transcript);
      const item = document('沟通纪要', '沟通纪要 · ' + callId, '外呼编号：' + callId + '\n' + minutes);
      if (!d.transcript) evidence('补录转写 · ' + callId, transcript, '通话记录');
      move('negotiation_done', { transcript, minutes, minutesCallId: callId, minutesDocId: item.id, consensus: { ...consensus, callId } });
      return result(consensus.explicit ? '对方已明确承诺还款，请核对具体条件。' : '本次未达成明确共识，暂不生成协议。',
        [deliver(item, '本次外呼纪要'), consensus.explicit ? termsForm() :
          next(button('确认大纲 · 再次外呼（模拟）', 'negotiation_call', { outlineDocId: d.outlineDocId, priorCallId: callId }))]);
    }
    if (kind === 'negotiation_terms' || kind === 'negotiation_agreement') {
      at('negotiation_done', 'terms_confirmed');
      const callId = d.lastCall.id;
      requireStep(d.consensus?.explicit && d.consensus.callId === callId && d.minutesCallId === callId, '本次通话未达成还款共识');
      if (kind === 'negotiation_terms') {
        at('negotiation_done');
        requireStep(body.callId === callId, '确认条件与本次纪要不一致');
        const firstPay = amount(body.firstPay), firstDate = trim(body.firstDate), restDate = trim(body.restDate);
        if (body.confirmed !== true || !(firstPay > 0 && firstPay < d.unpaid) || !legal.validDate(firstDate) ||
            !legal.validDate(restDate) || firstDate >= restDate) {
          return result('请补齐并明确确认首期金额和两期日期。', [termsForm()], { incomplete: true });
        }
        const rest = (cents(d.unpaid) - cents(firstPay)) / 100;
        const percent = d.consensus.firstPercent;
        requireStep((d.consensus.firstPay == null || d.consensus.firstPay === firstPay) &&
          (!percent || Math.round(cents(d.unpaid) * Number(percent) / 100) === cents(firstPay)) &&
          d.consensus.amounts.every(n => [d.unpaid, firstPay, rest].includes(n)) &&
          d.consensus.dates.every(date => [firstDate, restDate].includes(date)), '还款条件与对方承诺不一致');
        move('terms_confirmed', { termsConfirmed: true, termsCallId: callId, firstPay, firstDate, restDate });
        return result('已确认首期 ' + money(firstPay) + '，余款 ' + money(rest) + '。', [next(button('生成还款协议', 'negotiation_agreement'))]);
      }
      if (!d.termsConfirmed || d.termsCallId !== callId) return result('请先确认还款条件。', [termsForm()], { incomplete: true });
      const agreement = document('还款协议', '还款协议 · ' + d.debtor, playbook.genAgreement(d));
      move('agreement', { agreementDocId: agreement.id });
      return result('已根据本次纪要和确认条件生成还款协议。', [deliver(agreement, '待双方签署'), next(sendButton(agreement.id, '发送还款协议'))]);
    }

    if (kind === 'filing_from_task') {
      at('lawyer_letter_sent');
      const form = buildFilingForm(user, conv, '', { taskId: task.id, plaintiff: d.creditor, defendant: d.debtor,
        amount: d.unpaid, dueDate: d.dueDate, facts: '被告尚欠原告本金 ' + money(d.unpaid) + '，已发送催款文书。' });
      return result(form.text, form.cards);
    }
    if (kind === 'filing_create') {
      if (task) at('lawyer_letter_sent', 'filing_incomplete');
      else start('filing', '线上立案');
      const f = { amount: amount(body.amount) || 0 };
      for (const k of ['plaintiff', 'defendant', 'cause', 'court', 'facts', 'dueDate', 'materials', 'authority']) f[k] = trim(body[k]);
      if (task.type !== 'filing') {
        requireStep(d.lawyerSentAt && d.unpaid === f.amount && d.creditor === f.plaintiff && d.debtor === f.defendant &&
          (!d.dueDate || d.dueDate === f.dueDate), 'R-005 立案主体、日期或标的与确认信息不符');
      }
      const missing = missingFiling(f);
      const filingId = d.filingId || uid('fil_');
      if (!missing.length) {
        f.interest = legal.collectionFacts('', [], { total: f.amount, paid: 0, dueDate: f.dueDate }).interest;
      }
      const status = missing.length ? '待补材料' : '预审通过';
      db.prepare('INSERT INTO filings (id,user_id,task_id,conv_id,court,cause,plaintiff,defendant,amount,status,data,created_at,updated_at) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET court=excluded.court,cause=excluded.cause,' +
        'plaintiff=excluded.plaintiff,defendant=excluded.defendant,amount=excluded.amount,status=excluded.status,data=excluded.data,updated_at=excluded.updated_at')
        .run(filingId, user.id, task.id, conv.id, f.court, f.cause, f.plaintiff, f.defendant, f.amount, status, JSON.stringify(f), now(), now());
      if (missing.length) {
        move('filing_incomplete', { filingId, amount: f.amount, missing });
        const form = buildFilingForm(user, conv, '', { ...f, taskId: task.id });
        return result('预审未通过，请补充：' + missing.join('、'), form.cards, { filingId, missing });
      }
      reviewAmount(f.amount);
      consume('complaint');
      const claim = document('起诉状', '民事起诉状 · ' + f.defendant, legal.genComplaint(f));
      const list = document('证据目录', '证据目录 · ' + f.defendant, legal.genEvidenceList(f));
      move('filing_materials_ready', { filingId, amount: f.amount, claimId: claim.id, listId: list.id, missing: [] });
      return result('材料预审通过。请核对文书、管辖与授权。', [deliver(claim, '起诉状'), deliver(list, '证据目录'),
        next(button('确认提交立案申请（模拟）', 'filing_submit', { filingId }))], { filingId });
    }
    if (kind === 'filing_submit') {
      requireStep(filing && filing.id === d.filingId, '请指定本任务的立案申请');
      const missing = missingFiling(JSON.parse(filing.data));
      requireStep(!missing.length && filing.status === '预审通过', '预审未通过或已提交，缺项：' + missing.join('、'));
      at('filing_materials_ready');
      for (const [id, type] of [[d.claimId, '起诉状'], [d.listId, '证据目录']]) {
        const item = lookup('documents', id, user.id);
        requireStep(item?.task_id === task.id && item.doc_type === type && item.content.trim(), '缺少文书：' + type);
      }
      const receipt = uid('RMFT');
      db.prepare('UPDATE filings SET status=?,receipt_no=?,updated_at=? WHERE id=?').run('已提交', receipt, now(), filing.id);
      const receiptDoc = document('立案回执', '模拟立案回执 · ' + receipt,
        ['模拟提交回执 ' + receipt, filing.court, filing.plaintiff, filing.defendant, filing.cause, money(filing.amount), now()].join('\n'));
      evidence('模拟立案回执', receiptDoc.content, '立案回执');
      move('filed', { receiptNo: receipt });
      return result('已模拟提交立案申请，回执编号 ' + receipt, [deliver(receiptDoc, '模拟提交回执')], { filingId: filing.id });
    }
    throw new WorkflowError('未知流程动作');
  }
  return {
    supports: kind => /^(collection_|negotiation_|filing_|lawyer_letter|doc_seal$|workflow_review$)/.test(kind),
    context(...args) {
      try { return context(...args); }
      catch (e) {
        if (e instanceof WorkflowError) return { error: e.message };
        throw e;
      }
    },
    execute,
  };
};
