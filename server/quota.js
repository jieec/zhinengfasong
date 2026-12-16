'use strict';
/**
 * 套餐权益次数（对标吾律 VIP 套餐：盖章律师函 / 合同审查 / 电话谈判 / 起诉状）
 * - 免费版按月限额；付费版按年限额（pro 对齐吾律：盖章律师函 10 份/年、合同审查 100 次、电话谈判 50 通、起诉状 100 份）
 * - usage_quota 表按 (user_id, kind, period) 计数
 */
module.exports = function createQuota({ db, now, uid }) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS usage_quota (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    kind TEXT,
    period TEXT,
    used INTEGER DEFAULT 0,
    updated_at TEXT,
    UNIQUE(user_id, kind, period)
  );
  `);

  const QUOTA = {
    free: { period: 'month', seal: 2, contract: 5, call: 5, complaint: 2 },
    pro: { period: 'year', seal: 10, contract: 100, call: 50, complaint: 100 },
    enterprise_basic: { period: 'year', seal: 25, contract: 150, call: 100, complaint: 200 },
    enterprise_pro: { period: 'year', seal: 50, contract: 300, call: 200, complaint: 400 },
    enterprise_max: { period: 'year', seal: 100, contract: 600, call: 500, complaint: 1000 },
  };
  const LABEL = { seal: '盖章律师函', contract: '合同审查', call: '电话谈判 / 外呼', complaint: '起诉状 / 立案' };
  const KINDS = ['seal', 'contract', 'call', 'complaint'];

  function planOf(user) {
    const code = user && user.plan_code;
    if (code && QUOTA[code]) {
      const exp = user.plan_expire || '';
      if (!exp || exp >= new Date().toISOString().slice(0, 10)) return code;
    }
    return 'free';
  }
  function periodOf(plan) {
    const d = new Date();
    const p = QUOTA[plan].period;
    return p === 'year' ? String(d.getFullYear()) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  function usedOf(userId, kind, period) {
    const r = db.prepare('SELECT used FROM usage_quota WHERE user_id = ? AND kind = ? AND period = ?').get(userId, kind, period);
    return r ? r.used : 0;
  }
  function peek(user, kind) {
    const plan = planOf(user);
    const period = periodOf(plan);
    const limit = QUOTA[plan][kind];
    const used = usedOf(user.id, kind, period);
    return { kind, label: LABEL[kind], plan, periodType: QUOTA[plan].period, period, used, limit, remaining: Math.max(0, limit - used), exceeded: used >= limit };
  }
  function summary(user) {
    return {
      plan: planOf(user),
      items: KINDS.map((k) => peek(user, k)),
    };
  }
  /** 扣减一次额度；返回 { ok, ...peek } 或 { ok:false, error } */
  function consume(user, kind) {
    const p = peek(user, kind);
    if (!QUOTA[planOf(user)] || p.limit == null) return { ok: true, kind, unlimited: true };
    if (p.used >= p.limit) {
      const unit = p.periodType === 'year' ? '本年' : '本月';
      return {
        ok: false, kind, label: p.label, used: p.used, limit: p.limit,
        error: `${unit}「${p.label}」权益次数已用完（${p.used}/${p.limit}）。请升级套餐或购买次数包后继续使用。`,
      };
    }
    db.prepare(
      'INSERT INTO usage_quota (id, user_id, kind, period, used, updated_at) VALUES (?,?,?,?,1,?) ON CONFLICT(user_id, kind, period) DO UPDATE SET used = used + 1, updated_at = excluded.updated_at'
    ).run(uid('uq_'), user.id, kind, p.period, now());
    const fresh = peek(user, kind);
    return Object.assign({ ok: true }, fresh);
  }
  function quotaNote(r) {
    if (!r || r.limit == null) return '';
    const unit = r.periodType === 'year' ? '本年' : '本月';
    return `${unit}${r.label}额度：${r.used}/${r.limit}（剩余 ${Math.max(0, r.limit - r.used)} 次）`;
  }

  return { QUOTA, LABEL, KINDS, planOf, peek, summary, consume, quotaNote };
};
