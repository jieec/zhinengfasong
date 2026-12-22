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
const intake = require('./intake');
const dialog = require('./dialog');
const { trim, real, emailOk, cents, amount } = intake;
const money = n => legal.fmtMoney(n) + ' 元';
function requireStep(ok, message) {
  if (!ok) throw new WorkflowError(message);
}
class WorkflowError extends Error {}
function filingIssues(f) {
  const checks = {
    plaintiff: [real(f.plaintiff), '原告'], defendant: [real(f.defendant), '被告'], cause: [real(f.cause), '案由'],
    amount: [amount(f.amount) > 0, '有效标的额'], court: [real(f.court) && /法院$/.test(f.court), '管辖法院'],
    facts: [real(f.facts), '事实与理由'], dueDate: [legal.validDate(f.dueDate), '应付款日期'],
    materials: [f.materials === '已核对', '主体、证据及签章材料'], authority: [f.authority === '已核对', '管辖及代理授权'],
  };
  return Object.fromEntries(Object.entries(checks).filter(([, [ok]]) => !ok).map(([k, [, label]]) => [k, label]));
}

module.exports = function workflow(deps) {
  const { db, now, uid, sha256, quota, createTask, createDoc, addEvidence, actionMessage,
    docCard, actionsCard, stepsCard, noteCard, formCard, collectionForm, collectionSteps, buildLawyerLetterForm, buildFilingForm, buildNegotiationForm, callTranscriptDoc } = deps;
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
  function collectionReport(d, taskId) {
    const metrics = { '合同总额': money(d.total), '已付金额': money(d.paid), '尚欠本金': money(d.unpaid),
      '约定付款日期': d.dueDate || '待确认' };
    if (d.dueDate && d.overdueDays) Object.assign(metrics, {
      '逾期利息': money(d.interest), '违约金': money(d.penalty), '合计应付款项': money(d.totalDue),
      '减免金额': money(d.interestDetail.waiver), '减免后应付': money(d.interestDetail.waiverTotal),
    });
    const text = Object.entries(metrics).map(([k, v]) => k + '：' + v).join('\n');
    return { metrics, text, taskId, intent: 'collection', reportOnly: true };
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
    // 只从本用户当前任务回填。显式清空字段要原样返回供纠正。
    const input = { ...body };
    let retryCard;
    if (strategy || kind === 'collection_confirm' || kind === 'lawyer_letter_create') {
      const conv = { id: body.convId || task?.conv_id || '' };
      const defaults = kind === 'collection_confirm' ? collectionForm(conv, task?.id, data)
        : strategy ? buildNegotiationForm(user, conv, '', { ...data, amount: data.unpaid,
          counterpartyName: data.contact || data.counterpartyName, taskId: task?.id }).cards[0]
        : buildLawyerLetterForm(user, conv, '').cards[0];
      if (!strategy && input.contact == null && input.counterpartyName) input.contact = input.counterpartyName;
      for (const field of defaults.fields) {
        if (input[field.name] == null && field.value != null) input[field.name] = field.value;
      }
      const issues = intake.errors(input, kind, data);
      if (defaults.intake) {
        const ids = [...new Set([...(data.materials || []).map(m => m.id), ...(Array.isArray(body.fileIds) ? body.fileIds : [])])];
        requireStep(ids.every(id => typeof id === 'string' && id), '请核对材料编号');
        defaults.intake.materials = ids.map(id => intake.material(lookup('files', id, user.id)));
        intake.checkMaterials(defaults, input, issues);
        input.materials = defaults.intake.materials;
        const original = strategy && !task && body.formId
          ? db.prepare("SELECT meta FROM messages WHERE conv_id=? AND role='assistant' AND json_extract(meta,'$.cards[0].id')=? LIMIT 1").get(conv.id, body.formId) : null;
        const originalForm = original && JSON.parse(original.meta).cards[0];
        input.original = originalForm ? Object.fromEntries(originalForm.fields.map(f => [f.name === 'amount' ? 'unpaid' : f.name, f.value])) : data;
        input.idExcluded = !!(originalForm?.intake?.idWarning || data.idWarning || input.materials.some(m => m.idWarning));
        if (input.idExcluded && body.excludeInvalidId !== true) {
          defaults.intake.idWarning = true;
          issues.debtor ||= 'R-001 请核对异常证件号并确认暂不使用';
        }
        input.scenarioChoice = intake.scenario(kind, input, defaults);
      }
      if (Object.keys(issues).length) retryCard = intake.restore(defaults, input, issues);
    }
    if (kind === 'negotiation_call' && task?.status === 'negotiation_ready') {
      const issues = rules.negotiationFieldIssues(data);
      if (Object.keys(issues).length) {
        const form = buildNegotiationForm(user, { id: task.conv_id }, '', { ...data, taskId: task.id });
        retryCard = intake.restore(form.cards[0], data, issues);
      }
    }
    const value = kind === 'collection_confirm' ? (cents(input.total) - cents(input.paid)) / 100 :
      kind === 'filing_create' ? amount(body.amount) : filing?.amount ?? (task ? data.unpaid ?? data.amount : input.amount);
    const report = kind === 'collection_remind' && Object.hasOwn(dialog.choices, body.plan) && task?.status === 'facts_confirmed' && data.confirmedFacts &&
      !data.scenarioChoice && data.paymentAgreement !== '没有书面约定' && (!data.reviewId || approved(data.reviewId, user.id)) ? collectionReport(data, task.id) : null;
    return { task, doc, filing, data, amount: value, input, retryCard, report,
      expertApproved: data.reviewAmount === value && approved(data.reviewId, user.id),
      phone: strategy ? input.phone : data.phone,
      counterpartyName: strategy ? input.counterpartyName : data.counterpartyName,
      unmaskedDocument: doc && ['collection_send', 'collection_dispatch'].includes(kind) && rules.mask(doc.content) !== doc.content };
  }

  // 只根据已落库的阶段与当前版本给出下一步。表单未完成时不同时开放操作。
  function options(task, d) {
    if (!task) return [];
    const button = (label, action, extra = {}) => ({ label, action, taskId: task.id, ...extra });
    const send = (label, docId) => button(label, 'collection_send', { docId, to: d.email });
    const negotiate = () => button('定制谈判大纲', 'negotiation_from_task');
    if (d.reviewId && !approved(d.reviewId, task.user_id)) {
      return [button('查看人工复核结果', 'workflow_review')];
    }
    if (d.checklist) return [button(d.checklist.round === 1 ? '确认基本信息' : '确认再次核对并生成' + d.checklist.type,
      'collection_document_confirm', { version: d.checklist.version })];
    switch (d.flow.stage) {
      case 'facts_confirmed': return [...Object.entries(dialog.choices).map(([plan,label]) =>
        button(plan + ' ' + label.split(' · ')[0], 'collection_remind', { plan })), negotiate()];
      case 'reminder_ready': {
        const { phone, email } = d.channels || {};
        const docId = d.reminderDocId, callee = d.contact + ' ' + rules.mask(d.phone);
        const retry = { docId, to: d.email, priorCallId: phone && !phone.connected ? phone.id : undefined,
          priorEmailId: email && !email.sent ? email.id : undefined };
        if (phone?.connected) return [button('补发提醒邮件（模拟）', 'collection_dispatch', retry)];
        if (email?.sent) return [button('仅重拨电话（模拟）', 'collection_dispatch', { ...retry, callee, phoneOnly: true })];
        if (phone && !email) return [button('补齐邮件并重拨电话（模拟）', 'collection_dispatch', { ...retry, callee })];
        if (email || phone) return [button('重试未完成的双轨提醒（模拟）', 'collection_dispatch', { ...retry, callee })];
        return [button('邮件 + 电话双轨发送（模拟）', 'collection_dispatch', { ...retry, callee }),
          button('仅电话提醒（模拟）', 'collection_call', { docId, callee })];
      }
      case 'reminder_sent': return [button('核对正式催款函信息', 'collection_letter'), negotiate()];
      case 'letter_ready': return [send('发送正式催款函', d.letterDocId)];
      case 'letter_sent': return [button('核对律师函信息', 'collection_escalate'), negotiate()];
      case 'lawyer_letter_ready': return [button('查看律师审核结果', 'workflow_review')];
      case 'lawyer_letter_reviewed': return [button('确认盖章（模拟）', 'doc_seal', { docId: d.lawyerDocId })];
      case 'lawyer_letter_sealed': return [send('发送盖章律师函', d.lawyerDocId)];
      case 'lawyer_letter_sent': return [button('转线上立案', 'filing_from_task')];
      case 'filing_materials_ready': return [button('确认提交立案申请（模拟）', 'filing_submit', { filingId: d.filingId })];
      case 'negotiation_ready': return [button('确认大纲 · 发起 AI 外呼（模拟）', 'negotiation_call', { outlineDocId: d.outlineDocId })];
      case 'negotiation_called': return [button('生成本次通话纪要', 'negotiation_analyze', { callId: d.lastCall.id })];
      case 'negotiation_done': return d.consensus?.explicit ? [] : [
        button('确认大纲 · 再次外呼（模拟）', 'negotiation_call', { outlineDocId: d.outlineDocId, priorCallId: d.lastCall.id })];
      case 'terms_confirmed': return [button('生成还款协议', 'negotiation_agreement')];
      case 'agreement': return d.agreementSentAt ? [] : [send('发送还款协议', d.agreementDocId)];
      default: return [];
    }
  }

  function present(task, d, cards) {
    const forms = cards.filter(c => c.type === 'form');
    const buttons = forms.length ? [] : options(task, d);
    return [...forms, ...(buttons.length ? [actionsCard('下一步', buttons)] : []),
      ...cards.filter(c => c.type === 'note' || c.type === 'steps'),
      ...cards.filter(c => c.type === 'deliverable')];
  }

  // 同步事务覆盖额度、文书、证据、历史及首次响应。模型调用不进入事务。
  function execute(kind, user, body, ctx) {
    // R-004 以执行对象和版本标识高风险动作，忽略时间戳等非业务字段。
    const ids = {
      collection_remind: [], collection_send: [body.docId, body.to], collection_dispatch: [body.docId, body.to, body.priorCallId, body.priorEmailId],
      collection_call: [ctx.data.reminderDocId], doc_seal: [body.docId],
      negotiation_call: [body.outlineDocId, body.priorCallId], filing_submit: [body.filingId],
    };
    const fields = ids[kind] ? [ctx.task?.id, ...ids[kind]] : Object.keys(body).sort().map(k => [k, body[k]]);
    const key = sha256(JSON.stringify([user.id, kind, fields]));
    db.exec('BEGIN IMMEDIATE');
    try {
      const cached = !readOnly.has(kind) && db.prepare('SELECT result FROM workflow_results WHERE key=?').get(key);
      if (cached) {
        const out = JSON.parse(cached.result);
        const meta = out.message.meta;
        const latest = lookup('tasks', meta.taskId, user.id);
        const allowed = options(latest, JSON.parse(latest.data));
        // 复用原结果，不再展示已经过期的操作或补正表单。
        meta.cards = meta.cards.filter(c => {
          if (c.type === 'actions') return JSON.stringify(c.buttons) === JSON.stringify(allowed);
          if (c.type === 'form') return (c.action === 'negotiation_terms' && latest.status === 'negotiation_done') ||
            (c.action === 'filing_create' && latest.status === 'filing_incomplete');
          return true;
        });
        db.exec('COMMIT');
        return out;
      }
      const out = perform(kind, user, ctx.input, ctx);
      if (!readOnly.has(kind) && !out.message.meta.incomplete) {
        db.prepare('INSERT INTO workflow_results VALUES (?,?,?)').run(key, JSON.stringify(out), now());
      }
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      if (e instanceof WorkflowError && kind === 'filing_create' && e.quota) {
        const form = buildFilingForm(user, { id: body.convId }, '', { taskId: body.taskId });
        return actionMessage(user, body, e.message, [intake.restore(form.cards[0], body, {})], { draft: true, incomplete: true });
      }
      if (e instanceof WorkflowError && e.quota && ctx.task) {
        const current = lookup('tasks', ctx.task.id, user.id);
        return actionMessage(user, body, e.message, present(current, JSON.parse(current.data), []),
          { taskId: current.id, incomplete: true, draft: true });
      }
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
      if (!result.ok) throw Object.assign(new WorkflowError(result.error), { quota: true });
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
    const deliver = (item, summary) => docCard(item, { summary, actions: [
      { label: '预览', action: 'preview_doc', docId: item.id },
      { label: '下载 Word', action: 'download_doc', docId: item.id },
    ] });
    function result(text, cards = [], extra = {}) {
      const progress = !extra.draft && dialog.progress(kind, d);
      if (progress) cards.unshift(stepsCard(progress.title, progress.steps));
      const manualReview = pending();
      if (manualReview) {
        text = rules.MANUAL_DRAFT + ' R-008 工单 ' + d.reviewId + '\n\n' + text;
      }
      return actionMessage(user, body, text, present(task, d, cards), { taskId: task?.id, manualReview, ...extra });
    }
    function retry(card, reason) {
      const errors = [...new Set(card.fields.map(f => f.error).filter(Boolean))];
      return result(reason || '请更正标注的字段。' + errors.join('；'), [card], { incomplete: true, draft: true });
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
      if (ctx.retryCard) return retry(ctx.retryCard);
      const total = amount(body.total), paid = amount(body.paid);
      const unpaid = (cents(total) - cents(paid)) / 100;
      const creditor = trim(body.creditor), debtor = trim(body.debtor), account = trim(body.account);
      const dueDate = trim(body.dueDate);
      const phone = trim(body.phone), contact = trim(body.contact || body.counterpartyName), email = trim(body.email);
      const facts = legal.collectionFacts('', [], { creditor, debtor, account, email, total, paid, dueDate, contractNo: trim(body.contractNo),
        ...intake.answers(kind, body) });
      facts.address = trim(body.address);
      facts.idExcluded = body.idExcluded;
      facts.scenarioChoice = body.scenarioChoice;
      facts.materials = body.materials;
      facts.files = body.materials.map(m => m.name);
      const bd = playbook.interestBreakdown(facts.scenarioChoice ? { ...facts, overdueDays: 0 } : facts);
      if (facts.scenarioChoice) facts.overdueDays = 0;
      reviewAmount(unpaid);
      move('facts_confirmed', { ...facts, amount: unpaid, demo: false, counterpartyName: contact, contact, phone, confirmedFacts: true, interestDetail: bd,
        origins: { ...d.origins, parties: 'confirmed', amounts: 'confirmed', dueDate: dueDate ? 'confirmed' : 'pending', contacts: 'confirmed' },
        interest: bd.interest, penalty: bd.penalty, totalDue: bd.totalDue });
      return result(dialog.confirmedList(d, body.original) + '\n\n' + intake.advice(d) + '\n\n' + dialog.plans(d));
    }
    if (kind === 'collection_remind') {
      at('facts_confirmed');
      requireStep(typeof body.plan === 'string' && Object.hasOwn(dialog.choices, body.plan), '请先选择 A、B 或 C 方案');
      contacts();
      const schedule = playbook.schedule();
      const reminder = document('首轮催款提醒', '首轮友好提醒 · ' + d.debtor,
        playbook.reminderScript({ ...d, schedule }, d.interestDetail));
      move('reminder_ready', { plan: body.plan, reminderDocId: reminder.id, schedule });
      // 只采纳已通过 3C 校验的短提示，数字、清单和推进问题统一由模板呈现。
      const prose = (ctx.reportText || '').split(/\\n|。/).find(line =>
        /^(建议|请注意|请保留|请核对)/.test(line) && !/[0-9元万年月日？?]|利息|违约金|减免|保险|责任险/.test(line) && line.length < 100);
      const summary = dialog.report('核算摘要', d, '尚欠本金 ' + money(d.unpaid),
        [legal.causeText(d), intake.advice(d), '已确认表单' + (d.materials?.length ? '及核对材料' : '')].filter(Boolean).join(' · '),
        (prose ? prose + '。' : '') + '未确认费用不计入本金。D+3 跟进 ' + schedule.reminder + '，D+7 评估升级 ' + schedule.escalation + '。',
        '核对首轮提醒后，您想采用哪种发送方式？');
      return result('已选 ' + d.plan + ' 档，首轮提醒已准备。', [
        noteCard(summary), stepsCard('阶梯式催款进度', collectionSteps(task.status)), deliver(reminder)]);
    }
    if (kind === 'collection_dispatch' || kind === 'collection_call') {
      at('reminder_ready');
      contacts();
      requireStep(!body.callKind || body.callKind === 'reminder', '仅支持首轮提醒');
      const dual = kind === 'collection_dispatch';
      checkDoc(d.reminderDocId, '首轮催款提醒');
      const channels = { ...d.channels };
      if (dual) requireStep(body.to === d.email, '收件人与确认信息不一致');
      if (channels.phone && !channels.phone.connected) {
        requireStep(dual && body.priorCallId === channels.phone.id, '请根据最近的未接通记录确认重拨');
      }
      if (channels.email && !channels.email.sent) {
        requireStep(dual && body.priorEmailId === channels.email.id, '请根据最近的邮件失败记录确认补发');
      }
      // 在外层幂等事务内分别回滚失败通道的额度、文书和证据，成功通道保留。
      function attempt(run, failed) {
        db.exec('SAVEPOINT channel');
        try {
          const outcome = run();
          db.exec('RELEASE channel');
          return outcome;
        } catch (err) {
          db.exec('ROLLBACK TO channel; RELEASE channel');
          return { ...failed, id: uid('attempt_'), at: now(),
            error: err instanceof WorkflowError ? err.message : '本地模拟执行失败，请重试' };
        }
      }
      if (!channels.phone?.connected) {
        channels.phone = attempt(() => {
          consume('call');
          const call = playbook.simulateCall({ facts: d, attitude: body.attitude, retry: (channels.attempts?.length || 0) + 1 });
          return callRecord(call, d);
        }, { connected: false });
        channels.attempts = [...(channels.attempts || []), channels.phone];
      }
      if (dual && !channels.email?.sent) {
        channels.email = attempt(() => {
          const at = now();
          db.prepare('UPDATE documents SET sent_to=?,sent_at=? WHERE id=?').run(d.email, at, doc.id);
          evidence('首轮提醒邮件', d.email + '\n' + doc.content);
          return { sent: true, at, to: d.email, docId: doc.id };
        }, { sent: false, to: d.email, docId: doc.id });
        channels.emailAttempts = [...(channels.emailAttempts || []), channels.email];
      }
      const { email, phone } = channels;
      const done = email?.sent && phone.connected;
      move(done ? 'reminder_sent' : 'reminder_ready', { channels, nextFollowUpAt: done ? d.schedule.reminder : null });
      const cards = [stepsCard('双轨跟进', [
        { label: email?.sent ? '邮件已发送' : '邮件未发送' + (email?.error ? '，' + email.error : ''), status: email?.sent ? 'done' : 'pending' },
        { label: phone.connected ? '电话已接通' : '电话未完成，' + (phone.error || phone.result), status: phone.connected ? 'done' : 'pending' },
      ])];
      if (phone.docId && !ctx.data.channels?.phone?.connected) {
        cards.push(deliver(lookup('documents', phone.docId, user.id), '模拟外呼记录'));
      }
      return result(done ? '双轨提醒已完成。' : '双轨提醒尚未完成，请继续未完成的操作。', cards);
    }
    // 待核对清单是当前阶段下的子状态。每次确认只消费一次服务端签发的版本。
    if (['collection_letter','collection_escalate','lawyer_letter','lawyer_letter_create','collection_document_confirm'].includes(kind)) {
      if (kind === 'lawyer_letter_create') {
        requireStep(!task, '独立律师函请从起草表单进入');
        if (ctx.retryCard) return retry(ctx.retryCard);
        start('lawyer_letter', '律师函 · ' + body.debtor);
        d = { ...d, ...legal.collectionFacts('', [], { total: amount(body.amount), paid: 0, creditor: body.creditor,
          debtor: body.debtor, dueDate: body.dueDate, account: body.account, email: body.email }),
          address: trim(body.address), principalOnly: true, confirmedFacts: true };
        reviewAmount(d.unpaid);
      }
      const confirming = kind === 'collection_document_confirm';
      const pending = d.checklist;
      if (confirming) requireStep(pending && body.confirmed === true && body.version === pending.version, '请确认当前版本清单');
      const type = confirming ? pending.type : kind === 'collection_letter' ? '正式催款函' : '律师函';
      if (type === '正式催款函') {
        at('reminder_sent');
        requireStep(d.channels?.phone?.connected && d.channels?.email?.sent, '请先完成双轨提醒');
      } else if (task?.type === 'lawyer_letter') at('open');
      else {
        at('letter_sent');
        requireStep(d.letterSentAt && d.letterDocId, '未完成正式催款函送达');
      }
      requireStep(d.confirmedFacts && real(d.creditor) && real(d.debtor) && amount(d.unpaid) > 0 &&
        amount(d.paid) >= 0 && cents(d.total) === cents(d.paid) + cents(d.unpaid), 'R-005 请先确认主体和金额口径');
      const text = dialog.checklist(d, type);
      const hash = sha256(JSON.stringify([task.id, task.status, text, d.account, d.email, d.address, d.creditor, d.debtor]));
      if (confirming) requireStep(hash === pending.hash, '清单已变化，请重新核对');
      if (!confirming || pending.round === 1) {
        const round = confirming ? 2 : 1;
        const checklist = { type, hash, version: uid('check_'), round, text, firstAt: confirming ? now() : null };
        move(task.status, { checklist });
        return result(text + (round === 1 ? '\n\n请确认这份基本信息是否无误？' : '\n\n请再次核对同一清单，确认生成' + type + '吗？'));
      }
      const checked = { ...pending, secondAt: now() };
      const patch = { checklist: null, verifiedLists: [...(d.verifiedLists || []), checked] };
      if (type === '正式催款函') {
        const letter = document('催款函', '正式催款函 · ' + d.debtor, legal.genCollectionLetter(d));
        move('letter_ready', { ...patch, letterDocId: letter.id });
        return result('请核对文书与收件人。', [deliver(letter)]);
      }
      const draft = document('律师函', '律师函 · ' + d.debtor, '【律师审核前仅为草稿】\n' + legal.genLawyerLetter(d));
      const reviewId = ticket('R-011 律师函审核 · ' + draft.id + ' · ' + sha256(draft.content));
      move('lawyer_letter_ready', { ...patch, lawyerDocId: draft.id, lawyerReviewId: reviewId, lawyerHash: sha256(draft.content) });
      return result('律师函草稿已提交审核。R-011 工单 ' + reviewId + '，审核通过后方可盖章。', [
        deliver(draft, '待审核草稿')], { reviewId });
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
        if (!approved(d.lawyerReviewId, user.id)) return result('R-011 尚未通过律师审核。');
        move('lawyer_letter_reviewed');
      }
      if (task.status === 'lawyer_letter_reviewed') {
        return result('律师函审核已通过，等待人工确认盖章。');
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
      return result('已模拟盖章，尚未发送。', [deliver({ ...doc, sealed: 1 })]);
    }
    if (kind === 'collection_send') {
      requireStep(d.confirmedFacts && task && doc && !doc.sent_at && emailOk(body.to) && body.to === d.email, '请检查文书、发送记录和已确认收件人');
      if (task.type === 'collection') contacts();
      if (doc.doc_type === '律师函') {
        checkDoc(d.lawyerDocId, '律师函');
        requireStep(doc.sealed && d.sealedDocId === doc.id && approved(d.lawyerReviewId, user.id), 'R-011 请先审核并盖章');
        at('lawyer_letter_sealed');
        move('lawyer_letter_sent', { lawyerSentAt: now() });
      } else if (doc.doc_type === '还款协议') {
        checkDoc(d.agreementDocId, '还款协议');
        at('agreement');
        move('agreement', { agreementSentAt: now() });
      } else {
        checkDoc(d.letterDocId, '催款函');
        at('letter_ready');
        requireStep(d.channels?.email?.sent && d.channels?.phone?.connected, '未完成双轨提醒');
        move('letter_sent', { letterSentAt: now(), nextFollowUpAt: d.schedule.escalation });
      }
      db.prepare('UPDATE documents SET sent_to=?,sent_at=? WHERE id=?').run(d.email, now(), doc.id);
      evidence(doc.title + ' · 发送记录', [d.email, now(), sha256(doc.content)].join('\n'));
      return result(doc.doc_type + '已模拟发送至 ' + d.email);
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
      if (ctx.retryCard) return retry(ctx.retryCard);
      const value = amount(body.amount ?? d.unpaid);
      const paid = amount(body.paid ?? d.paid);
      const total = amount(body.total ?? d.total);
      const info = {};
      for (const k of ['creditor','debtor','account','email','counterpartyName','phone','counterpartyTitle',
        'scenario','attitude','goal','bottomLine','concession']) info[k] = trim(body[k] ?? d[k]);
      const dueDate = trim(body.dueDate);
      const { overdueDays } = legal.collectionFacts('', [], { total, paid, dueDate, paymentAgreement: d.paymentAgreement });
      const data = { ...info, scenarioChoice: body.scenarioChoice, idExcluded: body.idExcluded, ...intake.answers(kind, body), materials: body.materials, files: body.materials.map(m => m.name),
        debtCause: d.debtCause, debtCauseOther: d.debtCauseOther, paymentAgreement: d.paymentAgreement, debtorType: d.debtorType,
        confirmedFacts: true, total, paid, unpaid: value, amount: value,
        contractNo: d.contractNo, dueDate, overdueDays: d.scenarioChoice && source ? 0 : overdueDays, schedule: d.schedule,
        parentTaskId: source?.id || d.parentTaskId, priorAction: source ? prior(d) : d.priorAction };
      if (!task || source) start('negotiation', '谈判 · ' + info.debtor);
      reviewAmount(value);
      const outline = document('谈判大纲', '谈判大纲 · ' + info.debtor, playbook.negotiationOutline(data));
      move('negotiation_ready', { ...data, outlineDocId: outline.id });
      const report = dialog.report('谈判大纲', d, '尚欠 ' + money(d.unpaid) + '，目标 ' + d.goal,
        'R-010 联系人及电话已校验，依据确认表单。已采取措施 ' + (d.priorAction || '暂无执行记录'),
        '底线 ' + d.bottomLine + '，可让步范围 ' + d.concession + '。' + intake.negotiationAdvice(d),
        '是否确认这一版大纲和被叫信息并模拟外呼？');
      return result(dialog.confirmedList(d, body.original), [noteCard(report), deliver(outline)]);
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
      return result('已模拟外呼，请核对通话记录。', [deliver(lookup('documents', current.docId, user.id))], { callId: current.id });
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
      return result(consensus.explicit ? '请核对双方还款条件。' : '请核对沟通结果。',
        [...(consensus.explicit ? [termsForm()] : []), noteCard(dialog.report('通话纪要', d, consensus.explicit ? '对方明确承诺还款' : '未取得明确承诺',
          '本次外呼 ' + callId + ' 的分角色转写与已确认事实', '我方建议不构成对方承诺，协议条件须另行确认。',
          consensus.explicit ? '是否核对并确认还款条件？' : '是否核对大纲后再次沟通？')), deliver(item)]);
    }
    if (kind === 'negotiation_terms' || kind === 'negotiation_agreement') {
      at('negotiation_done', 'terms_confirmed');
      const callId = d.lastCall.id;
      requireStep(d.consensus?.explicit && d.consensus.callId === callId && d.minutesCallId === callId, '本次通话未达成还款共识');
      if (kind === 'negotiation_terms') {
        at('negotiation_done');
        requireStep(body.callId === callId, '确认条件与本次纪要不一致');
        const firstPay = amount(body.firstPay), firstDate = trim(body.firstDate), restDate = trim(body.restDate);
        const issues = {};
        const rest = (cents(d.unpaid) - cents(firstPay)) / 100;
        const percent = d.consensus.firstPercent;
        if (!(firstPay > 0 && firstPay < d.unpaid)) issues.firstPay = '应大于零并小于尚欠本金';
        else if ((d.consensus.firstPay != null && d.consensus.firstPay !== firstPay) ||
          (percent && Math.round(cents(d.unpaid) * Number(percent) / 100) !== cents(firstPay)) ||
          d.consensus.amounts.some(n => ![d.unpaid, firstPay, rest].includes(n))) issues.firstPay = '与对方承诺不一致';
        if (!legal.validDate(firstDate)) issues.firstDate = '请填写有效日期';
        if (!legal.validDate(restDate) || (!issues.firstDate && firstDate >= restDate)) issues.restDate = '请输入首期之后的有效日期';
        if (d.consensus.dates.some(date => ![firstDate, restDate].includes(date))) {
          for (const key of ['firstDate', 'restDate']) {
            if (!d.consensus.dates.includes(body[key])) issues[key] = '与通话日期约定不一致';
          }
        }
        if (body.confirmed !== true || Object.keys(issues).length) {
          return retry(intake.restore(termsForm(), body, issues), '请核对并确认双方还款条件。');
        }
        move('terms_confirmed', { termsConfirmed: true, termsCallId: callId, firstPay, firstDate, restDate });
        return result('还款条件已确认。', [noteCard('首期 ' + money(firstPay) + '（' + firstDate + '），余款 ' + money(rest) + '（' + restDate + '）')]);
      }
      if (!d.termsConfirmed || d.termsCallId !== callId) return result('请先确认还款条件。', [termsForm()], { incomplete: true });
      const agreement = document('还款协议', '还款协议 · ' + d.debtor, playbook.genAgreement(d));
      move('agreement', { agreementDocId: agreement.id });
      return result('已根据本次纪要和确认条件生成还款协议。', [deliver(agreement, '待双方签署')]);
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
      const issues = filingIssues(f);
      if (task.type !== 'filing') {
        requireStep(d.lawyerSentAt, '请先完成律师函送达');
        for (const [k, v] of Object.entries({ plaintiff: d.creditor, defendant: d.debtor, amount: d.unpaid, dueDate: d.dueDate })) {
          if (v && f[k] !== v) issues[k] = 'R-005 与原任务不符，请核对' + ({ plaintiff: '原告', defendant: '被告', amount: '标的额', dueDate: '日期' })[k];
        }
      }
      const missing = Object.values(issues);
      const filingId = d.filingId || uid('fil_');
      if (!missing.length) {
        if (task.type !== 'filing') {
          f.paymentAgreement = d.paymentAgreement;
          f.facts = [legal.causeText(d), f.facts].filter(Boolean).join('。');
        }
        if (f.paymentAgreement !== '没有书面约定' && !d.scenarioChoice) f.interest = legal.collectionFacts('', [], { total: f.amount, paid: 0, dueDate: f.dueDate }).interest;
      }
      if (d.scenarioChoice) f.principalOnly = true;
      const status = missing.length ? '待补材料' : '预审通过';
      db.prepare('INSERT INTO filings (id,user_id,task_id,conv_id,court,cause,plaintiff,defendant,amount,status,data,created_at,updated_at) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET court=excluded.court,cause=excluded.cause,' +
        'plaintiff=excluded.plaintiff,defendant=excluded.defendant,amount=excluded.amount,status=excluded.status,data=excluded.data,updated_at=excluded.updated_at')
        .run(filingId, user.id, task.id, conv.id, f.court, f.cause, f.plaintiff, f.defendant, f.amount, status, JSON.stringify(f), now(), now());
      if (missing.length) {
        move('filing_incomplete', { filingId, amount: f.amount, missing });
        const form = buildFilingForm(user, conv, '', { ...f, taskId: task.id });
        intake.restore(form.cards[0], body, issues);
        return result('预审未通过，请补充：' + missing.join('、'), form.cards, { filingId, missing });
      }
      reviewAmount(f.amount);
      consume('complaint');
      const claim = document('起诉状', '民事起诉状 · ' + f.defendant, legal.genComplaint(f));
      const list = document('证据目录', '证据目录 · ' + f.defendant, legal.genEvidenceList(f));
      move('filing_materials_ready', { filingId, amount: f.amount, claimId: claim.id, listId: list.id, missing: [] });
      return result('请核对文书、管辖与授权。', [noteCard('材料预审通过'), deliver(claim), deliver(list)], { filingId });
    }
    if (kind === 'filing_submit') {
      requireStep(filing && filing.id === d.filingId, '请指定本任务的立案申请');
      const missing = Object.values(filingIssues(JSON.parse(filing.data)));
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
    supports: kind => /^(collection_|negotiation_|filing_|lawyer_letter|doc_seal$|workflow_review$)/.test(kind)
      && !['collection_plan', 'filing_checklist'].includes(kind),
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
