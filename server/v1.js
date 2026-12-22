'use strict';
const rules = require('./rules');
/**
 * 吾律式 API v1 层
 * - 统一信封 { code, message, data }
 * - cookie sessionID + Authorization Bearer 双鉴权
 * - /api/v1/conversations/:cid/:mid/stream 为 GET SSE（可重放）
 */
module.exports = function createV1(ctx) {
  const {
    db, legal, buildDocx, extractDocxText, extractUploadText, zipStore, now, uid, sha256, parseJson, publicUser,
    createTask, createDoc, addEvidence, addMessage, convMessages, ensureConversation,
    LLM, buildCollectionResponse, buildContractResponse, buildLawyerLetterForm, buildFilingForm,
    buildNegotiationForm, buildLaborForm, buildConsultResponse, UPLOAD_DIR, DATA_DIR,
    readJson, json, readBody, agents, quota, toolkit,
  } = ctx;
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const parseUpload = extractUploadText || (async (name, buf) => {
    const ext = path.extname(String(name || '')).toLowerCase();
    if (ext === '.docx') return extractDocxText(buf);
    return '';
  });

  /* ---------- extra tables ---------- */
  db.exec(`
  CREATE TABLE IF NOT EXISTS user_prefs (
    user_id TEXT PRIMARY KEY,
    data TEXT DEFAULT '{}',
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS growth (
    user_id TEXT PRIMARY KEY,
    beans INTEGER DEFAULT 0,
    last_signin TEXT DEFAULT '',
    invite_code TEXT DEFAULT '',
    invited_count INTEGER DEFAULT 0,
    created_at TEXT
  );
  CREATE TABLE IF NOT EXISTS redemptions (
    code TEXT PRIMARY KEY,
    kind TEXT DEFAULT 'plan',
    value TEXT DEFAULT '',
    used_by TEXT,
    used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS redemption_uses (
    code TEXT NOT NULL,
    user_id TEXT NOT NULL,
    used_at TEXT,
    PRIMARY KEY (code, user_id)
  );
  CREATE TABLE IF NOT EXISTS lawyer_profiles (
    user_id TEXT PRIMARY KEY,
    data TEXT DEFAULT '{}',
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT, body TEXT,
    read INTEGER DEFAULT 0, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, content TEXT, contact TEXT,
    created_at TEXT NOT NULL
  );
  `);
  try { db.exec('ALTER TABLE shares ADD COLUMN expires_at TEXT DEFAULT \'\''); } catch (_) {}
  try { db.exec('ALTER TABLE shares ADD COLUMN revoked INTEGER DEFAULT 0'); } catch (_) {}
  const seedCode = db.prepare('SELECT COUNT(*) AS c FROM redemptions').get().c;
  if (!seedCode) {
    const ins = db.prepare('INSERT INTO redemptions (code, kind, value) VALUES (?,?,?)');
    ins.run('ZHISHU-PRO-2026', 'plan', 'pro');
    ins.run('ZHISHU-TEAM-2026', 'plan', 'enterprise_basic');
    ins.run('ZHISHU-BEANS-500', 'beans', '500');
  }

  /* ---------- envelope ---------- */
  function ok(res, data) {
    const body = JSON.stringify({ code: 0, message: 'ok', data: data === undefined ? null : data });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(body);
  }
  function fail(res, code, message, status) {
    const body = JSON.stringify({ code, message: message || '操作失败', detail: '' });
    const httpStatus = status || (code === 400 ? 400 : code === 404 ? 404 : code === 2002 ? 401 : 200);
    res.writeHead(httpStatus, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }
  const AUTH_ERR = () => ({ code: 2002, message: '未登陆用户无权限进行此操作' });

  /* ---------- auth ---------- */
  function parseCookies(req) {
    const out = {};
    const raw = req.headers.cookie || '';
    raw.split(';').forEach((p) => {
      const i = p.indexOf('=');
      if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
    });
    return out;
  }
  function tokenOf(req) {
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) return h.slice(7).trim();
    const c = parseCookies(req);
    return c.sessionID || c.zs_token || '';
  }
  function userOf(req) {
    const token = tokenOf(req);
    if (!token) return null;
    if (token.startsWith('zsk_')) {
      const row = db.prepare('SELECT * FROM api_keys WHERE key = ?').get(token);
      if (!row) return null;
      try { db.prepare('UPDATE api_keys SET calls = calls + 1 WHERE id = ?').run(row.id); } catch (_) {}
      return db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id) || null;
    }
    const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
    if (!s) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id) || null;
  }
  function addNotice(userId, title, body) {
    try { db.prepare('INSERT INTO notices (id, user_id, title, body, read, created_at) VALUES (?,?,?,?,?,?)').run(uid('ntc_'), userId, title, body, 0, now()); } catch (_) {}
  }
  function setSessionCookie(res, token) {
    res.setHeader('Set-Cookie', `sessionID=${token}; Path=/; Max-Age=${90 * 86400}; HttpOnly; SameSite=Lax`);
  }
  function userOut(u) {
    const base = publicUser(u);
    const g = ensureGrowth(u.id);
    return Object.assign(base, { beans: g.beans, inviteCode: g.invite_code, avatar: '', bio: '' });
  }

  /* ---------- growth ---------- */
  function ensureGrowth(userId) {
    let g = db.prepare('SELECT * FROM growth WHERE user_id = ?').get(userId);
    if (!g) {
      const code = (uid('').slice(0, 6)).toUpperCase();
      db.prepare('INSERT INTO growth (user_id, beans, last_signin, invite_code, invited_count, created_at) VALUES (?,?,?,?,?,?)').run(userId, 0, '', code, 0, now());
      g = db.prepare('SELECT * FROM growth WHERE user_id = ?').get(userId);
    }
    return g;
  }
  const GROWTH_LEVELS = [
    { level: 1, name: '初识吾律', min: 0, perks: ['每日 10 次 AI 对话', '基础法律咨询'] },
    { level: 2, name: '法律入门', min: 200, perks: ['每日 30 次 AI 对话', '合同审查 1 份/月'] },
    { level: 3, name: '合规达人', min: 600, perks: ['AI 对话不限次', '文书生成 5 份/月', '专属客服'] },
    { level: 4, name: '法务专家', min: 1500, perks: ['全部 AI 能力', '人工专家审核 1 次/月'] },
  ];
  function growthLevel(beans) {
    let cur = GROWTH_LEVELS[0];
    for (const l of GROWTH_LEVELS) if (beans >= l.min) cur = l;
    const next = GROWTH_LEVELS.find((l) => l.min > beans) || null;
    return { cur, next, progress: next ? Math.min(100, Math.round(((beans - cur.min) / (next.min - cur.min)) * 100)) : 100 };
  }

  /* ---------- stream store ---------- */
  const streams = new Map();
  function saveStream(messageId, events) {
    streams.set(messageId, events);
    if (streams.size > 300) { const first = streams.keys().next().value; streams.delete(first); }
  }
  function eventsFromMessage(m) {
    const meta = m.meta || {};
    const events = [];
    if (meta.trace && meta.trace.length) events.push({ event: 'trace', data: { trace: meta.trace } });
    if (meta.thinking) events.push({ event: 'thinking', data: { text: '' } });
    const text = String(m.content || '');
    const chunks = text.match(/[\s\S]{1,8}/g) || [];
    for (const c of chunks) events.push({ event: 'delta', data: { text: c } });
    for (const card of meta.cards || []) events.push({ event: 'card', data: { card } });
    events.push({ event: 'done', data: { messageId: m.id, conversationId: m.convId, title: '' } });
    return events;
  }

  /* ---------- static data ---------- */
  const BANNERS = [
    { id: 'bn_guide', title: '一篇说清楚，智数能帮你干什么？', subtitle: '新手指引 · 专业法律服务，解决你的法律难题', cta: '点击查看', link: '/growth/rules' },
    { id: 'bn_contract', title: '合同审查 · 10 分钟出报告', subtitle: '识别风险条款，返回修订版 Word 文件', cta: '立即体验', prompt: '请帮我审查合同' },
    { id: 'bn_collect', title: '欠款追缴 · 从催款函到线上立案', subtitle: '催款函 / 律师函 / 立案材料一站式交付', cta: '立即体验', prompt: '对方公司拖欠我司货款 25000 元，合同总额 70000 已付 45000，请帮我催款' },
  ];
  const CAP_SET_A = [
    { icon: 'contract', title: '智能合同审查', prompt: '请帮站在甲方的立场下，审查下这份合同，提炼出核心风险点，并返回修订版word文件。', desc: '请帮站在甲方的立场下，审查下这份合同，提炼出核心风险点，并返回修订版word文件。' },
    { icon: 'filing', title: 'AI全流程线上立案', prompt: '对方拖欠我司货款一直不付，请帮我在人民法院在线服务网上线上立案。', desc: '对方拖欠我司货款一直不付，请帮我在人民法院在线服务网上线上立案。' },
    { icon: 'letter', title: '盖章版律师函', prompt: '对方公司侵犯我司商标权，请起草一份律师函。', desc: '对方公司的微信公众号名称，侵犯我司商标权，请起草一份律师函。' },
    { icon: 'phone', title: '电话沟通谈判', prompt: '公司裁员，员工不同意补偿方案，并威胁要仲裁，请定制谈判策略，并和对方电话沟通。', desc: '公司裁员，员工不同意补偿方案，并威胁要仲裁，请定制谈判策略，并和对方电话沟通。' },
  ];
  const CAP_SET_B = [
    { icon: 'letter', title: '发送催款函件', prompt: '请以我司法务的身份，给对方公司邮箱发送一个催款函，并电话通知对方尽快付清货款。', desc: '请以我司法务的身份，给对方公司邮箱发送一个催款函，并电话通知对方尽快付清货款。' },
    { icon: 'letter', title: '催款律师函', prompt: '帮我出一个律师函，借钱给了一个朋友，当时有借条，到期好几年了，他一直不还钱。', desc: '帮我出一个律师函，借钱给了一个朋友，当时有借条，到期好几年了，他一直不还钱。' },
    { icon: 'filing', title: '起诉财产保全', prompt: '刘某某拖欠我工程款不付，现在已经找不到人了，我想起诉他。', desc: '刘某某拖欠我工程款不付，现在已经找不到人了，你有什么建议没？我想起诉他。' },
    { icon: 'search', title: '失信被执行查询', prompt: '帮我查一下对方公司是不是失信被执行人，以及有没有涉诉信息。', desc: '帮我查一下对方公司是不是失信被执行人，以及有没有涉诉信息。' },
  ];
  const SCENES = [
    { key: 'debt', label: '欠款追缴', prompts: ['对方公司拖欠我司货款 25000 元，合同总额 70000 已付 45000，请帮我催款', '朋友借钱到期不还，有借条，帮我出一份律师函', '客户拖欠货款一直不付，帮我准备起诉材料并线上立案'] },
    { key: 'labor', label: '劳动用工', prompts: ['公司要裁员，我工作 3 年，月薪 15000，能拿多少补偿金？', '公司拖欠三个月工资，我想申请劳动仲裁', '试用期被辞退有补偿吗？'] },
    { key: 'contract', label: '合同文书', prompts: ['请帮我审查合同', '帮我起草一份采购合同', '合同里违约金约定过高怎么办？'] },
    { key: 'consult', label: '法律咨询', prompts: ['房东擅自进入出租屋怎么维权？', '交通事故对方全责不赔偿怎么办？', '网购商品商家拒绝退款怎么处理？'] },
    { key: 'family', label: '婚姻家事', prompts: ['离婚时对方转移财产怎么办？', '孩子抚养权怎么判？', '彩礼在什么情况下可以要求返还？'] },
  ];

  /* ---------- knowledge helpers ---------- */
  function kbTree(userId) {
    const rows = db.prepare("SELECT * FROM kb_items WHERE user_id = ? AND kind = 'folder' ORDER BY created_at ASC").all(userId);
    const map = new Map(rows.map((r) => [r.id, { id: r.id, name: r.name, parentId: r.parent_id || '', children: [] }]));
    const roots = [];
    for (const n of map.values()) {
      if (n.parentId && map.has(n.parentId)) map.get(n.parentId).children.push(n); else roots.push(n);
    }
    return roots;
  }
  function kbItems(userId, parentId) {
    const rows = parentId
      ? db.prepare('SELECT k.*, f.size AS file_size, f.mime AS mime FROM kb_items k LEFT JOIN files f ON f.id = k.file_id WHERE k.user_id = ? AND k.parent_id = ? ORDER BY k.kind DESC, k.created_at DESC').all(userId, parentId)
      : db.prepare('SELECT k.*, f.size AS file_size, f.mime AS mime FROM kb_items k LEFT JOIN files f ON f.id = k.file_id WHERE k.user_id = ? AND (k.parent_id IS NULL OR k.parent_id = \'\') ORDER BY k.kind DESC, k.created_at DESC').all(userId);
    return rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, parentId: r.parent_id || '', fileId: r.file_id || '', size: r.file_size || 0, mime: r.mime || '', createdAt: r.created_at }));
  }

  /* ---------- router ---------- */
  async function handle(req, res, { pathname, method, url }) {
    try {
      /* ===== public ===== */
      if (pathname === '/api/v1/users/captcha' && method === 'POST') {
        const b = await readJson(req);
        const phone = String(b.phone || '').trim();
        if (!/^1\d{10}$/.test(phone)) return fail(res, 400, '参数不合法');
        return ok(res, { sent: true, demo_code: '123456', message: '验证码已发送（演示环境固定为 123456）' });
      }
      if (pathname === '/api/v1/users/login' && method === 'POST') {
        const b = await readJson(req);
        const phone = String(b.phone || '').trim();
        const code = String(b.code || b.captcha || '').trim();
        if (!/^1\d{10}$/.test(phone) || !code) return fail(res, 400, '参数不合法');
        if (code !== '123456') return fail(res, 4001, '验证码错误（演示环境请输入 123456）');
        let user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
        if (!user) {
          const id = uid('usr_');
          db.prepare('INSERT INTO users (id, phone, name, created_at) VALUES (?,?,?,?)').run(id, phone, '用户' + phone.slice(-4), now());
          user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
        }
        const token = crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?,?,?)').run(token, user.id, now());
        setSessionCookie(res, token);
        ensureGrowth(user.id);
        return ok(res, { token, user: userOut(user) });
      }
      if (pathname === '/api/v1/users/login_token' && method === 'POST') {
        const b = await readJson(req);
        const token = String(b.token || '').trim();
        const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
        if (!s) return fail(res, 2002, '未登陆用户无权限进行此操作');
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
        setSessionCookie(res, token);
        return ok(res, { token, user: userOut(user) });
      }
      if (pathname === '/api/v1/plans' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM plans ORDER BY price ASC').all().map((p) => ({ id: p.id, code: p.code, name: p.name, price: p.price, period: p.period, audience: p.audience, features: parseJson(p.features, []).filter(item => !/责任险|保险/.test(item)), badge: p.badge }));
        return ok(res, { plans: rows });
      }
      if (pathname === '/api/v1/lawyers' && method === 'GET') {
        const region = url.searchParams.get('region') || '';
        const specialty = url.searchParams.get('specialty') || '';
        const years = url.searchParams.get('years') || '';
        let rows = db.prepare('SELECT * FROM lawyers ORDER BY years DESC').all().map((l) => ({ ...l, specialties: parseJson(l.specialties, []), verified: !!l.verified }));
        if (region && region !== '全部地区' && region !== '不限') rows = rows.filter((l) => l.region === region);
        if (specialty && specialty !== '全部领域' && specialty !== '不限') rows = rows.filter((l) => l.specialties.includes(specialty));
        if (years && years !== '不限') rows = rows.filter((l) => years === '5 年以下' ? l.years < 5 : years === '5–10 年' ? l.years >= 5 && l.years <= 10 : l.years > 10);
        return ok(res, { lawyers: rows });
      }
      const lawyerM = pathname.match(/^\/api\/v1\/lawyers\/([\w]+)$/);
      if (lawyerM && method === 'GET') {
        const l = db.prepare('SELECT * FROM lawyers WHERE id = ?').get(lawyerM[1]);
        if (!l) return fail(res, 404, '律师不存在');
        return ok(res, { lawyer: { ...l, specialties: parseJson(l.specialties, []), verified: !!l.verified } });
      }
      const shareM = pathname.match(/^\/api\/v1\/shares\/([\w]+)$/);
      if (shareM && method === 'GET') {
        const s = db.prepare('SELECT * FROM shares WHERE id = ?').get(shareM[1]);
        if (!s) return fail(res, 404, '分享不存在');
        if (s.revoked) return fail(res, 404, '分享已撤销');
        if (s.expires_at && s.expires_at < now()) return fail(res, 404, '分享已过期');
        return ok(res, { share: { id: s.id, title: rules.mask(s.title), payload: rules.maskPayload(parseJson(s.payload, {})), createdAt: s.created_at, expiresAt: s.expires_at || '' } });
      }
      if (pathname === '/api/v1/carousel_banners/home' && method === 'GET') return ok(res, { banners: BANNERS });
      if (pathname.startsWith('/api/v1/legal/') && method === 'GET') {
        const kind = pathname.slice('/api/v1/legal/'.length);
        const pages = {
          terms: { title: '用户协议', content: '欢迎使用智数 AI 律师。本服务提供法律信息整理、文书草稿与流程辅助，不构成律师执业意见。金额、日期与状态由规则计算。高风险动作须人工确认。您应保证提交材料来源合法，不得利用本服务从事违法活动。' },
          privacy: { title: '隐私政策', content: '我们仅在提供服务所必需的范围内处理您的账号、对话、上传文件与操作记录。演示环境数据保存在本地。未经授权，不会将您的对话用于模型训练。您可导出或申请注销账号。' },
          service: { title: '服务协议', content: 'AI 生成内容仅供参考，不构成正式法律意见。标的额达到 50 万元将标记人工复核。发送、盖章、提交、支付须您确认后才会执行。支付、短信、法院立案在当前环境为模拟流程。' },
        };
        if (!pages[kind]) return fail(res, 404, '页面不存在');
        return ok(res, pages[kind]);
      }
      if (pathname.startsWith('/api/v1/carousel_banners/') && method === 'POST') return ok(res, { ok: true });
      if (pathname === '/api/v1/growth/rules' && method === 'GET') return ok(res, { rules: GROWTH_RULES });
      if (pathname === '/api/v1/growth/levels' && method === 'GET') return ok(res, { levels: GROWTH_LEVELS });
      if (pathname === '/api/v1/agents' && method === 'GET') return ok(res, { agents: agents.list() });
      if (pathname === '/api/v1/quota' && method === 'GET') {
        const u0 = userOf(req);
        if (!u0) { const e = AUTH_ERR(); return fail(res, e.code, e.message, 401); }
        return ok(res, { quota: quota.summary(u0) });
      }

      /* ===== auth required ===== */
      const user = userOf(req);
      if (!user) {
        const e = AUTH_ERR();
        return fail(res, e.code, e.message, 401);
      }

      if (pathname === '/api/v1/users/info' && method === 'GET') return ok(res, { user: userOut(user) });
      if (pathname === '/api/v1/users/info' && method === 'PUT') {
        const b = await readJson(req);
        db.prepare('UPDATE users SET name = COALESCE(?, name), profession = COALESCE(?, profession), city = COALESCE(?, city), age_range = COALESCE(?, age_range), needs = COALESCE(?, needs) WHERE id = ?')
          .run(b.name ?? null, b.profession ?? null, b.city ?? null, b.ageRange ?? null, b.needs ?? null, user.id);
        return ok(res, { user: userOut(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) });
      }
      if (pathname === '/api/v1/users/logout' && method === 'POST') {
        db.prepare('DELETE FROM sessions WHERE token = ?').run(tokenOf(req));
        res.setHeader('Set-Cookie', 'sessionID=; Path=/; Max-Age=0');
        return ok(res, { ok: true });
      }
      if (pathname === '/api/v1/users/reply_preferences' && method === 'GET') {
        const row = db.prepare('SELECT data FROM user_prefs WHERE user_id = ?').get(user.id);
        return ok(res, Object.assign({ style: 'professional', length: 'detailed', citeLaws: true, useCases: true, askClarify: true }, parseJson(row && row.data, {})));
      }
      if (pathname === '/api/v1/users/reply_preferences' && method === 'PUT') {
        const b = await readJson(req);
        const cur = parseJson((db.prepare('SELECT data FROM user_prefs WHERE user_id = ?').get(user.id) || {}).data, {});
        const merged = Object.assign(cur, b || {});
        db.prepare('INSERT INTO user_prefs (user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').run(user.id, JSON.stringify(merged), now());
        return ok(res, merged);
      }
      if (pathname === '/api/v1/users/invitees' && method === 'GET') {
        const g = ensureGrowth(user.id);
        return ok(res, { inviteCode: g.invite_code, count: g.invited_count, invitees: [] });
      }

      /* ===== growth ===== */
      if (pathname === '/api/v1/growth/profile' && method === 'GET') {
        const g = ensureGrowth(user.id);
        const lv = growthLevel(g.beans);
        const today = new Date().toISOString().slice(0, 10);
        return ok(res, { beans: g.beans, level: lv.cur.level, levelName: lv.cur.name, nextLevel: lv.next ? lv.next.level : null, nextLevelName: lv.next ? lv.next.name : null, progress: lv.progress, nextMin: lv.next ? lv.next.min : null, signinToday: g.last_signin === today, inviteCode: g.invite_code, inviteCount: g.invited_count, perks: lv.cur.perks });
      }
      if (pathname === '/api/v1/growth/signin' && method === 'POST') {
        const g = ensureGrowth(user.id);
        const today = new Date().toISOString().slice(0, 10);
        if (g.last_signin === today) return fail(res, 4009, '今日已签到');
        db.prepare('UPDATE growth SET beans = beans + 10, last_signin = ? WHERE user_id = ?').run(today, user.id);
        return ok(res, { beans: g.beans + 10, gained: 10 });
      }

      /* ===== conversations ===== */
      if (pathname === '/api/v1/conversations' && method === 'GET') {
        const kw = (url.searchParams.get('keyword') || '').trim();
        let rows = db.prepare('SELECT id, title, created_at, updated_at FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200').all(user.id);
        if (kw) rows = rows.filter((c) => (c.title || '').includes(kw));
        return ok(res, { conversations: rows.map((c) => ({ id: c.id, title: c.title, createdAt: c.created_at, updatedAt: c.updated_at })) });
      }
      if (pathname === '/api/v1/conversations' && method === 'POST') {
        const b = await readJson(req);
        const conv = ensureConversation(user.id, null, b.title || '新对话');
        return ok(res, { conversation: { id: conv.id, title: conv.title, createdAt: conv.created_at, updatedAt: conv.updated_at } });
      }
      const convM = pathname.match(/^\/api\/v1\/conversations\/([\w]+)$/);
      if (convM && method === 'GET') {
        const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convM[1], user.id);
        if (!c) return fail(res, 404, '会话不存在');
        const msgs = convMessages(c.id).map((m) => ({ id: m.id, role: m.role, content: m.content, meta: m.meta || {}, createdAt: m.createdAt }));
        return ok(res, { conversation: { id: c.id, title: c.title, createdAt: c.created_at, updatedAt: c.updated_at }, messages: msgs });
      }
      if (convM && method === 'PATCH') {
        const b = await readJson(req);
        db.prepare('UPDATE conversations SET title = COALESCE(?, title), updated_at = ? WHERE id = ? AND user_id = ?').run(b.title ? String(b.title).slice(0, 60) : null, now(), convM[1], user.id);
        return ok(res, { ok: true });
      }
      if (convM && method === 'DELETE') {
        const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convM[1], user.id);
        if (c) {
          db.prepare('DELETE FROM messages WHERE conv_id = ?').run(c.id);
          db.prepare('DELETE FROM conversations WHERE id = ?').run(c.id);
        }
        return ok(res, { ok: true });
      }

      /* POST message → returns ids, then GET stream */
      const msgM = pathname.match(/^\/api\/v1\/conversations\/([\w]+)\/messages$/);
      if (msgM && method === 'POST') {
        const b = await readJson(req);
        const content = String(b.content || '').trim();
        const fileIds = Array.isArray(b.fileIds) ? b.fileIds : [];
        const kbIds = Array.isArray(b.kbIds) ? b.kbIds : [];
        if (!content && !fileIds.length && !kbIds.length) return fail(res, 400, '请输入问题或上传材料');
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(msgM[1], user.id);
        if (!conv) return fail(res, 404, '会话不存在');
        const files = [];
        for (const id of fileIds) { const f = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, user.id); if (f) files.push(f); }
        if (conv.title === '新对话') {
          const t = (content || (files[0] && files[0].name) || '新对话').replace(/\s+/g, ' ').trim().slice(0, 24) || '新对话';
          db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(t, conv.id);
          conv.title = t;
        }
        const userMsg = addMessage(conv.id, 'user', content || '已上传材料', { fileNames: files.map((f) => f.name) });
        let resp;
        try {
          resp = await agents.runMessage({ user, conv, content, files, options: b.options || {}, kbIds });
        } catch (err) {
          resp = { intent: 'consult', text: '抱歉，处理过程中出现异常：' + (err && err.message ? err.message : '未知错误') + '。请稍后重试。', cards: [], trace: [] };
        }
        const trace = resp.trace || [];
        const meta = { intent: resp.intent, manualReview: !!resp.manualReview, cards: resp.cards || [], taskId: resp.taskId || null, filingId: resp.filingId || null, trace, thinking: '' };
        const saved = addMessage(conv.id, 'assistant', resp.text, meta);
        agents.saveRun({ userId: user.id, convId: conv.id, msgId: saved.id, intent: resp.intent, via: (trace[0] && trace[0].via) || 'rule', trace });
        const events = [];
        if (trace.length) events.push({ event: 'trace', data: { trace } });
        if (resp.thinking) events.push({ event: 'thinking', data: { text: '' } });
        const chunks = resp.text.match(/[\s\S]{1,6}/g) || [];
        for (const c of chunks) events.push({ event: 'delta', data: { text: c } });
        for (const card of resp.cards || []) events.push({ event: 'card', data: { card } });
        events.push({ event: 'done', data: { messageId: saved.id, conversationId: conv.id, title: conv.title } });
        saveStream(saved.id, events);
        const fresh = db.prepare('SELECT title, updated_at FROM conversations WHERE id = ?').get(conv.id);
        return ok(res, {
          conversation: { id: conv.id, title: fresh.title, updatedAt: fresh.updated_at },
          user_message: { id: userMsg.id, role: 'user', content: userMsg.content, meta: userMsg.meta, createdAt: userMsg.createdAt },
          assistant_message: { id: saved.id, role: 'assistant', content: saved.content, meta: saved.meta, createdAt: saved.createdAt },
          intent: resp.intent,
        });
      }

      /* GET stream */
      const streamM = pathname.match(/^\/api\/v1\/conversations\/([\w]+)\/([\w]+)\/stream$/);
      if (streamM && (method === 'GET' || method === 'POST')) {
        const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(streamM[1], user.id);
        if (!conv) return fail(res, 404, '会话不存在');
        let events = streams.get(streamM[2]);
        if (!events) {
          const m = db.prepare('SELECT * FROM messages WHERE id = ? AND conv_id = ?').get(streamM[2], conv.id);
          if (!m) return fail(res, 404, '消息不存在');
          events = eventsFromMessage({ id: m.id, convId: m.conv_id, content: m.content, meta: parseJson(m.meta, {}) });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        let closed = false;
        req.on('close', () => { closed = true; });
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        for (const ev of events) {
          if (closed) break;
          res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
          await sleep(ev.event === 'delta' ? 8 : 30);
        }
        return res.end();
      }

      /* ===== actions ===== */
      const actM = pathname.match(/^\/api\/v1\/actions\/([\w]+)$/);
      if (actM && method === 'POST') {
        const b = await readJson(req);
        try {
          const out = await agents.runAction(actM[1], user, b);
          if (out && out.error) return fail(res, 400, out.error);
          if (out && out.message) {
            const m = out.message;
            const events = [];
            if (out.trace && out.trace.length) events.push({ event: 'trace', data: { trace: out.trace } });
            const chunks = String(m.content || '').match(/[\s\S]{1,6}/g) || [];
            for (const c of chunks) events.push({ event: 'delta', data: { text: c } });
            for (const card of (m.meta && m.meta.cards) || []) events.push({ event: 'card', data: { card } });
            events.push({ event: 'done', data: { messageId: m.id } });
            saveStream(m.id, events);
            if (out.message.meta && out.message.meta.trace) agents.saveRun({ userId: user.id, convId: b.convId || '', msgId: m.id, intent: m.meta.intent || '', via: 'rule', trace: out.message.meta.trace });
          }
          return ok(res, out);
        } catch (err) {
          return fail(res, 500, err && err.message ? err.message : '操作失败');
        }
      }

      /* ===== files ===== */
      if (pathname === '/api/v1/files' && method === 'POST') {
        const b = await readJson(req);
        const name = String(b.name || '未命名文件').slice(0, 120);
        const mime = String(b.mime || '');
        const buf = Buffer.from(String(b.dataBase64 || ''), 'base64');
        if (!buf.length) return fail(res, 400, '文件内容为空');
        if (buf.length > 20 * 1024 * 1024) return fail(res, 400, '单个文件不能超过 20MB（演示环境限制）');
        const id = uid('file_');
        const ext = path.extname(name).toLowerCase().slice(0, 10);
        const fp = path.join(UPLOAD_DIR, id + ext);
        fs.writeFileSync(fp, buf);
        const text = await parseUpload(name, buf, mime, LLM);
        db.prepare('INSERT INTO files (id, user_id, name, mime, size, text, path, created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, user.id, name, mime, buf.length, text, fp, now());
        return ok(res, { file: { id, name, size: buf.length, mime, hasText: text.length > 0, textPreview: text.slice(0, 200),
          ...(b.intake === true ? require('./intake').preview({ id, name, text }, b.baseline || {}) : {}) } });
      }
      const fileM = pathname.match(/^\/api\/v1\/files\/([\w]+)$/);
      if (fileM && method === 'GET') {
        const f = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(fileM[1], user.id);
        if (!f) return fail(res, 404, '文件不存在');
        return ok(res, { file: { id: f.id, name: f.name, size: f.size, mime: f.mime, text: f.text, createdAt: f.created_at } });
      }

      /* ===== knowledge ===== */
      if (pathname === '/api/v1/knowledge/tree' && method === 'GET') return ok(res, { folders: kbTree(user.id) });
      if (pathname === '/api/v1/knowledge/files' && method === 'GET') {
        const rows = db.prepare("SELECT id, name FROM kb_items WHERE user_id = ? AND kind = 'file' ORDER BY created_at DESC LIMIT 200").all(user.id);
        return ok(res, { items: rows });
      }
      if (pathname === '/api/v1/knowledge/search' && method === 'GET') {
        const q = String(url.searchParams.get('q') || '').trim();
        const hits = agents.kbSearch(user.id, q, 20);
        return ok(res, { hits });
      }
      if (pathname === '/api/v1/knowledge/items' && method === 'GET') {
        const parentId = url.searchParams.get('parentId') || '';
        return ok(res, { items: kbItems(user.id, parentId) });
      }
      if (pathname === '/api/v1/knowledge/folders' && method === 'POST') {
        const b = await readJson(req);
        const id = uid('kb_');
        db.prepare('INSERT INTO kb_items (id, user_id, parent_id, kind, name, created_at) VALUES (?,?,?,?,?,?)').run(id, user.id, b.parentId || null, 'folder', String(b.name || '新建文件夹').slice(0, 60), now());
        return ok(res, { item: { id, kind: 'folder', name: b.name, parentId: b.parentId || '' } });
      }
      if (pathname === '/api/v1/knowledge/uploads' && method === 'POST') {
        const b = await readJson(req);
        let fileId = b.fileId || '';
        if (!fileId) {
          const name = String(b.name || '知识库文件').slice(0, 120);
          const buf = Buffer.from(String(b.dataBase64 || ''), 'base64');
          if (!buf.length) return fail(res, 400, '文件内容为空');
          const id = uid('file_');
          const ext = path.extname(name).toLowerCase().slice(0, 10);
          const fp = path.join(UPLOAD_DIR, id + ext);
          fs.writeFileSync(fp, buf);
          const text = await parseUpload(name, buf, b.mime || '', LLM);
          db.prepare('INSERT INTO files (id, user_id, name, mime, size, text, path, created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, user.id, name, b.mime || '', buf.length, text, fp, now());
          fileId = id;
        }
        const f = db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(fileId, user.id);
        if (!f) return fail(res, 404, '文件不存在');
        const id = uid('kb_');
        db.prepare('INSERT INTO kb_items (id, user_id, parent_id, kind, name, file_id, created_at) VALUES (?,?,?,?,?,?,?)').run(id, user.id, b.parentId || null, 'file', f.name, f.id, now());
        return ok(res, { item: { id, kind: 'file', name: f.name, parentId: b.parentId || '', fileId: f.id, size: f.size } });
      }
      const kbM = pathname.match(/^\/api\/v1\/knowledge\/items\/([\w]+)$/);
      if (kbM && (method === 'PATCH' || method === 'POST' || method === 'PUT')) {
        const b = await readJson(req);
        db.prepare('UPDATE kb_items SET name = COALESCE(?, name) WHERE id = ? AND user_id = ?').run(b.name ? String(b.name).slice(0, 80) : null, kbM[1], user.id);
        return ok(res, { ok: true });
      }
      if (kbM && method === 'DELETE') {
        db.prepare('DELETE FROM kb_items WHERE id = ? AND user_id = ?').run(kbM[1], user.id);
        return ok(res, { ok: true });
      }
      const kbMoveM = pathname.match(/^\/api\/v1\/knowledge\/items\/([\w]+)\/move$/);
      if (kbMoveM && method === 'POST') {
        const b = await readJson(req);
        db.prepare('UPDATE kb_items SET parent_id = ? WHERE id = ? AND user_id = ?').run(b.parentId || null, kbMoveM[1], user.id);
        return ok(res, { ok: true });
      }
      const kbContentM = pathname.match(/^\/api\/v1\/knowledge\/items\/([\w]+)\/content$/);
      if (kbContentM && method === 'GET') {
        const k = db.prepare('SELECT * FROM kb_items WHERE id = ? AND user_id = ?').get(kbContentM[1], user.id);
        if (!k) return fail(res, 404, '条目不存在');
        const f = k.file_id ? db.prepare('SELECT * FROM files WHERE id = ?').get(k.file_id) : null;
        return ok(res, { id: k.id, name: k.name, content: f ? f.text || '' : '', size: f ? f.size : 0 });
      }

      /* ===== documents / tasks / filings / evidence ===== */
      if (pathname === '/api/v1/documents' && method === 'GET') {
        const rows = db.prepare('SELECT id, doc_type, title, sealed, sent_to, sent_at, created_at FROM documents WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').all(user.id);
        return ok(res, { documents: rows.map((d) => ({ id: d.id, docType: d.doc_type, title: d.title, sealed: !!d.sealed, sentTo: d.sent_to || '', sentAt: d.sent_at || '', createdAt: d.created_at })) });
      }
      const docM = pathname.match(/^\/api\/v1\/documents\/([\w]+)(\/download)?$/);
      if (docM && method === 'GET') {
        const d = db.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').get(docM[1], user.id);
        if (!d) return fail(res, 404, '文书不存在');
        if (docM[2]) {
          const buf = buildDocx(rules.mask(d.title), rules.safeText(d.content));
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(d.title)}.docx`,
            'Content-Length': buf.length,
          });
          return res.end(buf);
        }
        return ok(res, { document: { id: d.id, docType: d.doc_type, title: d.title, content: d.content, sealed: !!d.sealed, sentTo: d.sent_to || '', sentAt: d.sent_at || '', createdAt: d.created_at } });
      }
      if (pathname === '/api/v1/tasks' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').all(user.id);
        return ok(res, { tasks: rows.map((t) => ({ id: t.id, type: t.type, title: t.title, status: t.status, data: parseJson(t.data, {}), createdAt: t.created_at })) });
      }
      if (pathname === '/api/v1/filings' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM filings WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id);
        return ok(res, { filings: rows.map((f) => ({ id: f.id, cause: f.cause, plaintiff: f.plaintiff, defendant: f.defendant, court: f.court, amount: f.amount, status: f.status, receiptNo: f.receipt_no || '', createdAt: f.created_at })) });
      }
      if (pathname === '/api/v1/evidence' && method === 'GET') {
        const rows = db.prepare('SELECT id, name, kind, source, hash, created_at FROM evidence WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').all(user.id);
        return ok(res, { evidence: rows.map((e) => ({ id: e.id, name: e.name, kind: e.kind, source: e.source, hash: e.hash, createdAt: e.created_at })) });
      }
      if (pathname === '/api/v1/expert-reviews' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM expert_reviews WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id);
        return ok(res, { reviews: rows });
      }

      /* ===== plans / orders ===== */
      if (pathname === '/api/v1/orders' && method === 'POST') {
        const b = await readJson(req);
        const plan = db.prepare('SELECT * FROM plans WHERE id = ? OR code = ?').get(b.planId || b.planCode || '', b.planCode || '');
        if (!plan) return fail(res, 404, '套餐不存在');
        const id = uid('ord_');
        db.prepare('INSERT INTO orders (id, user_id, plan_id, subject, amount, channel, status, created_at) VALUES (?,?,?,?,?,?,?,?)').run(id, user.id, plan.id, `购买${plan.name}（${plan.period}）`, plan.price, b.channel || 'wechat', 'pending', now());
        const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
        return ok(res, { order: { id: o.id, subject: o.subject, amount: o.amount, status: o.status, channel: o.channel, createdAt: o.created_at }, plan: { id: plan.id, code: plan.code, name: plan.name } });
      }
      if (pathname === '/api/v1/orders' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id);
        return ok(res, { orders: rows.map((o) => ({ id: o.id, subject: o.subject, amount: o.amount, status: o.status, channel: o.channel, createdAt: o.created_at, paidAt: o.paid_at })) });
      }
      const payM = pathname.match(/^\/api\/v1\/orders\/([\w]+)\/pay$/);
      if (payM && method === 'POST') {
        const issue = rules.confirmationIssue('pay', (await readJson(req))?.confirmed);
        if (issue) return fail(res, 400, issue);
        const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(payM[1], user.id);
        if (!o) return fail(res, 404, '订单不存在');
        if (o.status === 'paid') return ok(res, { order: { id: o.id, status: 'paid' }, user: userOut(user), already: true });
        db.prepare('UPDATE orders SET status = ?, paid_at = ? WHERE id = ?').run('paid', now(), o.id);
        const plan = o.plan_id ? db.prepare('SELECT * FROM plans WHERE id = ?').get(o.plan_id) : null;
        if (plan) {
          const exp = new Date(); exp.setMonth(exp.getMonth() + (plan.period === '年' ? 12 : 1));
          db.prepare('UPDATE users SET plan_code = ?, plan_expire = ? WHERE id = ?').run(plan.code, exp.toISOString().slice(0, 10), user.id);
        }
        return ok(res, { order: { id: o.id, status: 'paid' }, user: userOut(db.prepare('SELECT * FROM users WHERE id = ?').get(user.id)) });
      }

      /* ===== consultations ===== */
      if (pathname === '/api/v1/consultations' && method === 'POST') {
        const b = await readJson(req);
        const lawyer = db.prepare('SELECT * FROM lawyers WHERE id = ?').get(b.lawyerId);
        if (!lawyer) return fail(res, 404, '律师不存在');
        const question = String(b.question || '').trim();
        if (question.length < 10) return fail(res, 400, '请至少填写 10 个字的咨询问题');
        if (!/^1\d{10}$/.test(String(b.phone || ''))) return fail(res, 400, '请填写正确的 11 位联系电话');
        const cid = uid('cons_');
        const oid = uid('ord_');
        const minutes = Number(b.minutes || 30);
        const amount = Math.round(Number(lawyer.price || 0) * Math.max(1, minutes / 30) * 100) / 100;
        db.prepare('INSERT INTO orders (id, user_id, plan_id, subject, amount, channel, status, created_at) VALUES (?,?,?,?,?,?,?,?)').run(oid, user.id, null, `律师电话咨询 · ${lawyer.name}（${minutes}分钟）`, amount, b.channel || 'wechat', 'pending', now());
        db.prepare('INSERT INTO consultations (id, user_id, lawyer_id, phone, question, region, need_type, minutes, status, order_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(cid, user.id, lawyer.id, b.phone, question, b.region || '', b.needType || '', minutes, 'pending_pay', oid, now());
        const c = db.prepare('SELECT * FROM consultations WHERE id = ?').get(cid);
        const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(oid);
        return ok(res, { consultation: { id: c.id, status: c.status, minutes: c.minutes, question: c.question, phone: c.phone, orderId: oid }, order: { id: o.id, amount: o.amount, subject: o.subject, status: o.status }, lawyer: { id: lawyer.id, name: lawyer.name, firm: lawyer.firm, price: lawyer.price } });
      }
      if (pathname === '/api/v1/consultations' && method === 'GET') {
        const rows = db.prepare('SELECT c.*, l.name AS lawyer_name, l.firm AS lawyer_firm, l.price AS lawyer_price, l.region AS lawyer_region, l.specialties AS lawyer_specialties, o.amount AS order_amount FROM consultations c LEFT JOIN lawyers l ON l.id = c.lawyer_id LEFT JOIN orders o ON o.id = c.order_id WHERE c.user_id = ? ORDER BY c.created_at DESC').all(user.id);
        return ok(res, { consultations: rows.map((c) => ({ id: c.id, lawyerId: c.lawyer_id, lawyerName: c.lawyer_name, lawyerFirm: c.lawyer_firm, lawyerRegion: c.lawyer_region, lawyerSpecialties: parseJson(c.lawyer_specialties, []), question: c.question, phone: c.phone, region: c.region, needType: c.need_type, minutes: c.minutes, status: c.status, orderId: c.order_id, orderAmount: c.order_amount, createdAt: c.created_at })) });
      }
      const consPayM = pathname.match(/^\/api\/v1\/consultations\/([\w]+)\/pay$/);
      if (consPayM && method === 'POST') {
        const issue = rules.confirmationIssue('pay', (await readJson(req))?.confirmed);
        if (issue) return fail(res, 400, issue);
        const c = db.prepare('SELECT * FROM consultations WHERE id = ? AND user_id = ?').get(consPayM[1], user.id);
        if (!c) return fail(res, 404, '预约不存在');
        if (c.order_id) db.prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND status != 'paid'").run(now(), c.order_id);
        db.prepare("UPDATE consultations SET status = 'confirmed' WHERE id = ?").run(c.id);
        return ok(res, { consultation: { id: c.id, status: 'confirmed' } });
      }

      /* ===== lawyer portal ===== */
      if (pathname === '/api/v1/lawyer/leads' && method === 'GET') {
        const rows = db.prepare('SELECT c.*, u.phone AS user_phone, u.name AS user_name, l.name AS lawyer_name, l.firm AS lawyer_firm, o.amount AS order_amount FROM consultations c LEFT JOIN users u ON u.id = c.user_id LEFT JOIN lawyers l ON l.id = c.lawyer_id LEFT JOIN orders o ON o.id = c.order_id ORDER BY c.created_at DESC LIMIT 100').all();
        return ok(res, { leads: rows.map((l) => ({ id: l.id, userPhone: l.user_phone, userName: l.user_name, question: l.question, lawyerName: l.lawyer_name, lawyerFirm: l.lawyer_firm, minutes: l.minutes, status: l.status, amount: l.order_amount, createdAt: l.created_at })) });
      }
      if (pathname === '/api/v1/lawyer/profile' && method === 'GET') {
        const row = db.prepare('SELECT data FROM lawyer_profiles WHERE user_id = ?').get(user.id);
        const def = { name: user.name || '律师', firm: '', licenseNo: '', years: 0, region: '', specialties: [], bio: '', price: 199, joined: true };
        return ok(res, Object.assign(def, parseJson(row && row.data, {})));
      }
      if (pathname === '/api/v1/lawyer/profile' && method === 'PUT') {
        const b = await readJson(req);
        const cur = parseJson((db.prepare('SELECT data FROM lawyer_profiles WHERE user_id = ?').get(user.id) || {}).data, {});
        const merged = Object.assign(cur, b || {});
        db.prepare('INSERT INTO lawyer_profiles (user_id, data, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').run(user.id, JSON.stringify(merged), now());
        return ok(res, merged);
      }

      /* ===== redeem / share / apikeys / stats ===== */
      if (pathname === '/api/v1/redemption_codes/receive' && method === 'POST') {
        const b = await readJson(req);
        const code = String(b.code || '').trim();
        const r = db.prepare('SELECT * FROM redemptions WHERE code = ?').get(code);
        if (!r) return fail(res, 404, '兑换码无效');
        const used = db.prepare('SELECT 1 AS x FROM redemption_uses WHERE code = ? AND user_id = ?').get(code, user.id);
        if (used) return fail(res, 4009, '您已使用过该兑换码');
        db.prepare('INSERT INTO redemption_uses (code, user_id, used_at) VALUES (?,?,?)').run(code, user.id, now());
        if (r.kind === 'plan') {
          const plan = db.prepare('SELECT * FROM plans WHERE code = ?').get(r.value);
          if (plan) {
            const exp = new Date(); exp.setMonth(exp.getMonth() + (plan.period === '年' ? 12 : 1));
            db.prepare('UPDATE users SET plan_code = ?, plan_expire = ? WHERE id = ?').run(plan.code, exp.toISOString().slice(0, 10), user.id);
            return ok(res, { kind: 'plan', plan: plan.name, message: `已兑换 ${plan.name}（${plan.period}）` });
          }
        }
        if (r.kind === 'beans') {
          ensureGrowth(user.id);
          db.prepare('UPDATE growth SET beans = beans + ? WHERE user_id = ?').run(Number(r.value) || 0, user.id);
          return ok(res, { kind: 'beans', amount: Number(r.value) || 0, message: `已到账 ${r.value} 律豆` });
        }
        return ok(res, { kind: r.kind, message: '兑换成功' });
      }
      if (pathname === '/api/v1/shares' && method === 'POST') {
        const b = await readJson(req);
        const convId = b.conversationId || b.convId;
        const c = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(convId, user.id);
        if (!c) return fail(res, 404, '会话不存在');
        const id = uid('sh_');
        const msgs = convMessages(c.id).filter((m) => m.id !== b.excludeId);
        const days = Math.min(90, Math.max(1, Number(b.expiresInDays || 7)));
        const exp = new Date(Date.now() + days * 86400000).toISOString();
        db.prepare('INSERT INTO shares (id, user_id, conv_id, title, payload, created_at, expires_at, revoked) VALUES (?,?,?,?,?,?,?,?)').run(id, user.id, c.id, rules.mask(c.title), JSON.stringify({ messages: rules.maskPayload(msgs) }), now(), exp, 0);
        addNotice(user.id, '对话已分享', `分享链接 /share/${id} 将于 ${exp.slice(0, 10)} 过期。`);
        return ok(res, { id, url: `/share/${id}`, expiresAt: exp });
      }
      if (pathname === '/api/v1/shares' && method === 'GET') {
        const rows = db.prepare('SELECT id, title, created_at, expires_at, revoked FROM shares WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id);
        return ok(res, { shares: rows.map((s) => ({ id: s.id, title: s.title, createdAt: s.created_at, expiresAt: s.expires_at || '', revoked: !!s.revoked, url: '/share/' + s.id })) });
      }
      const shareRevokeM = pathname.match(/^\/api\/v1\/shares\/([\w]+)\/revoke$/);
      if (shareRevokeM && method === 'POST') {
        db.prepare('UPDATE shares SET revoked = 1 WHERE id = ? AND user_id = ?').run(shareRevokeM[1], user.id);
        return ok(res, { ok: true });
      }
      if (pathname === '/api/v1/apikeys' && method === 'GET') {
        const rows = db.prepare('SELECT id, name, key, calls, created_at FROM api_keys WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
        return ok(res, { keys: rows });
      }
      if (pathname === '/api/v1/apikeys' && method === 'POST') {
        const b = await readJson(req);
        const id = uid('key_');
        const key = 'zsk_' + crypto.randomBytes(18).toString('hex');
        db.prepare('INSERT INTO api_keys (id, user_id, name, key, created_at) VALUES (?,?,?,?,?)').run(id, user.id, String(b.name || '默认密钥').slice(0, 40), key, now());
        return ok(res, { key: { id, name: b.name || '默认密钥', key, calls: 0, created_at: now() } });
      }
      const keyM = pathname.match(/^\/api\/v1\/apikeys\/([\w]+)$/);
      if (keyM && method === 'DELETE') { db.prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?').run(keyM[1], user.id); return ok(res, { ok: true }); }
      if (pathname === '/api/v1/admin/stats' && method === 'GET') {
        const c = (t) => db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
        const paid = db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM orders WHERE status = 'paid'").get().s;
        let agentRuns = 0, llmCalls = 0;
        try { agentRuns = c('agent_runs'); llmCalls = c('llm_logs'); } catch (_) {}
        return ok(res, { stats: { users: c('users'), conversations: c('conversations'), messages: c('messages'), documents: c('documents'), filings: c('filings'), evidence: c('evidence'), ordersPaid: paid, agentRuns, llmCalls } });
      }

      if (pathname === '/api/v1/tools/calc' && method === 'POST') {
        const b = await readJson(req);
        const report = (toolkit || require('./toolkit')).calcReport(b.calcKind || b.kind || 'interest', b);
        if (report.error) return fail(res, 400, report.error);
        return ok(res, report);
      }
      if (pathname === '/api/v1/tools/optimize' && method === 'POST') {
        const b = await readJson(req);
        return ok(res, { text: (toolkit || require('./toolkit')).optimizeQuestion(b.text || '') });
      }
      if (pathname === '/api/v1/notices' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM notices WHERE user_id = ? ORDER BY created_at DESC LIMIT 100').all(user.id);
        return ok(res, { notices: rows.map((n) => ({ id: n.id, title: n.title, body: n.body, read: !!n.read, createdAt: n.created_at })), unread: rows.filter((n) => !n.read).length });
      }
      const noticeM = pathname.match(/^\/api\/v1\/notices\/([\w]+)\/read$/);
      if (noticeM && method === 'POST') {
        db.prepare('UPDATE notices SET read = 1 WHERE id = ? AND user_id = ?').run(noticeM[1], user.id);
        return ok(res, { ok: true });
      }
      if (pathname === '/api/v1/feedback' && method === 'POST') {
        const b = await readJson(req);
        const content = String(b.content || '').trim();
        if (content.length < 4) return fail(res, 400, '请填写反馈内容');
        const id = uid('fb_');
        db.prepare('INSERT INTO feedback (id, user_id, content, contact, created_at) VALUES (?,?,?,?,?)').run(id, user.id, content.slice(0, 2000), String(b.contact || '').slice(0, 40), now());
        addNotice(user.id, '反馈已收到', '我们已记录您的意见，感谢帮助改进产品。');
        return ok(res, { id });
      }
      if (pathname === '/api/v1/users/export' && method === 'GET') {
        const dump = {
          user: userOut(user),
          conversations: db.prepare('SELECT id, title, created_at, updated_at FROM conversations WHERE user_id = ?').all(user.id),
          documents: db.prepare('SELECT id, doc_type, title, created_at FROM documents WHERE user_id = ?').all(user.id),
          tasks: db.prepare('SELECT id, type, title, status, created_at FROM tasks WHERE user_id = ?').all(user.id),
          evidence: db.prepare('SELECT id, name, kind, hash, created_at FROM evidence WHERE user_id = ?').all(user.id),
          exportedAt: now(),
        };
        return ok(res, dump);
      }
      if (pathname === '/api/v1/users/cancel' && method === 'POST') {
        const issue = rules.confirmationIssue('account_cancel', (await readJson(req))?.confirmed);
        if (issue) return fail(res, 400, issue);
        const convs = db.prepare('SELECT id FROM conversations WHERE user_id = ?').all(user.id);
        for (const c of convs) db.prepare('DELETE FROM messages WHERE conv_id = ?').run(c.id);
        for (const table of ['conversations', 'files', 'kb_items', 'documents', 'tasks', 'filings', 'evidence', 'expert_reviews', 'orders', 'consultations', 'shares', 'api_keys', 'notices', 'feedback', 'sessions']) {
          try { db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(user.id); } catch (_) {}
        }
        try { db.prepare('DELETE FROM user_prefs WHERE user_id = ?').run(user.id); } catch (_) {}
        try { db.prepare('DELETE FROM growth WHERE user_id = ?').run(user.id); } catch (_) {}
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
        res.setHeader('Set-Cookie', 'sessionID=; Path=/; Max-Age=0');
        return ok(res, { ok: true });
      }
      if (pathname === '/api/v1/evidence/catalog' && method === 'POST') {
        const rows = db.prepare('SELECT name, kind, source FROM evidence WHERE user_id = ? ORDER BY created_at ASC LIMIT 200').all(user.id);
        const files = db.prepare('SELECT name, text FROM files WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
        const items = [...rows, ...files.map((f) => ({ name: f.name, kind: (toolkit || require('./toolkit')).evidenceKind(f.name, f.text), source: '用户上传' }))];
        return ok(res, (toolkit || require('./toolkit')).evidenceCatalog(items));
      }
      if (pathname === '/api/v1/evidence/export' && method === 'GET') {
        const rows = db.prepare('SELECT name, kind, source, hash, created_at FROM evidence WHERE user_id = ? ORDER BY created_at ASC').all(user.id);
        const cat = (toolkit || require('./toolkit')).evidenceCatalog(rows);
        const pack = zipStore || require('./docgen').zipStore;
        const buf = pack([
          { name: '证据目录.md', data: cat.markdown },
          { name: '证据清单.json', data: JSON.stringify(rows, null, 2) },
          { name: '说明.txt', data: '本证据包由智数 AI 律师导出，哈希用于核验材料是否被改动。内容由 AI 生成，仅供参考，不构成正式法律意见。' },
        ]);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': "attachment; filename*=UTF-8''evidence-pack.zip",
          'Content-Length': buf.length,
        });
        return res.end(buf);
      }
      if (pathname === '/api/v1/timeline' && method === 'GET') {
        const tasks = db.prepare('SELECT id, type, title, status, created_at FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
        const filings = db.prepare('SELECT id, cause, status, created_at FROM filings WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
        const evidence = db.prepare('SELECT id, name, kind, created_at FROM evidence WHERE user_id = ? ORDER BY created_at DESC LIMIT 50').all(user.id);
        const items = [
          ...tasks.map((t) => ({ at: t.created_at, kind: '任务', title: t.title, status: t.status })),
          ...filings.map((f) => ({ at: f.created_at, kind: '立案', title: f.cause, status: f.status })),
          ...evidence.map((e) => ({ at: e.created_at, kind: '证据', title: e.name, status: e.kind })),
        ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
        return ok(res, { items });
      }

      return fail(res, 404, '接口不存在', 404);
    } catch (err) {
      console.error('[v1]', err);
      if (!res.headersSent) return fail(res, 500, '服务器内部错误');
      try { res.end(); } catch (_) {}
    }
  }

  const GROWTH_RULES = [
    { key: 'signin', title: '每日签到', desc: '每天签到一次，获得 10 律豆', beans: 10 },
    { key: 'invite', title: '邀请好友', desc: '每邀请一位好友注册并完成首次对话，获得 50 律豆', beans: 50 },
    { key: 'task', title: '完成任务', desc: '完成一次合同审查、催款函或线上立案，获得 20 律豆', beans: 20 },
    { key: 'level', title: '成长等级', desc: '律豆累计提升等级，解锁更多 AI 能力与权益', beans: 0 },
  ];

  return { handle };
};
