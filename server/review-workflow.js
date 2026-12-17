'use strict';

// 仅供受信任的本地审核人员录入结果，聊天客户端无权批准自己的工单。
// node server/review-workflow.js 工单ID approve|reject 审核人 [律所 执业证号]
function decide(db, id, decision, reviewer, firm, license) {
  const row = db.prepare("SELECT question FROM expert_reviews WHERE id=? AND status='pending'").get(id || '');
  if (!row || !/ · R-0(?:08|11) /.test(row.question)) throw Error('未找到待处理的流程工单');
  if (!['approve', 'reject'].includes(decision) || !reviewer?.trim()) throw Error('请提供审核结论及署名');
  if (decision === 'approve' && row.question.includes(' · R-011 ') && (!firm?.trim() || !license?.trim())) {
    throw Error('律师函审核需要律所及执业证号');
  }
  const taskId = row.question.split(' · ')[0];
  const data = db.prepare('SELECT data FROM tasks WHERE id=?').get(taskId);
  const key = row.question.includes(' · R-008 ') ? 'reviewId' : 'lawyerReviewId';
  if (!data || JSON.parse(data.data)[key] !== id) throw Error('工单与当前任务不匹配');
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const result = JSON.stringify({ reviewer, firm, license, at: new Date().toISOString() });
  db.exec('BEGIN IMMEDIATE');
  try {
    const update = db.prepare("UPDATE expert_reviews SET status=?,result=? WHERE id=? AND status='pending'").run(status, result, id);
    if (!update.changes) throw Error('工单状态已更新');
    if (status === 'approved' && row.question.includes(' · R-008 ')) {
      const prefix = require('./rules').MANUAL_DRAFT + '\n\n';
      db.prepare('UPDATE documents SET content=substr(content,length(?)+1) WHERE task_id=? AND substr(content,1,length(?))=?')
        .run(prefix, taskId, prefix, prefix);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return status;
}
if (require.main === module) {
  try { console.log(decide(require('./db').db, ...process.argv.slice(2))); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
module.exports = decide;
