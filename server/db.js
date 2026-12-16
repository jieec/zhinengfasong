'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  phone TEXT UNIQUE NOT NULL,
  name TEXT DEFAULT '',
  profession TEXT DEFAULT '',
  city TEXT DEFAULT '',
  age_range TEXT DEFAULT '',
  needs TEXT DEFAULT '',
  plan_code TEXT DEFAULT 'free',
  plan_expire TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT DEFAULT '新对话',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conv_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  meta TEXT DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT DEFAULT '',
  size INTEGER DEFAULT 0,
  text TEXT DEFAULT '',
  path TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS kb_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  parent_id TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  file_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  conv_id TEXT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT DEFAULT 'open',
  data TEXT DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  task_id TEXT,
  conv_id TEXT,
  doc_type TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  sealed INTEGER DEFAULT 0,
  sent_to TEXT DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS filings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  task_id TEXT,
  conv_id TEXT,
  court TEXT,
  cause TEXT,
  plaintiff TEXT,
  defendant TEXT,
  amount REAL DEFAULT 0,
  status TEXT DEFAULT 'draft',
  receipt_no TEXT,
  data TEXT DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  task_id TEXT,
  name TEXT NOT NULL,
  kind TEXT DEFAULT '文书',
  source TEXT DEFAULT '',
  hash TEXT DEFAULT '',
  content TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lawyers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  firm TEXT,
  license_no TEXT,
  years INTEGER DEFAULT 5,
  region TEXT,
  specialties TEXT DEFAULT '[]',
  bio TEXT,
  price INTEGER DEFAULT 199,
  verified INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS consultations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  lawyer_id TEXT NOT NULL,
  phone TEXT,
  question TEXT,
  region TEXT,
  need_type TEXT,
  minutes INTEGER DEFAULT 30,
  status TEXT DEFAULT 'pending_pay',
  order_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  price INTEGER NOT NULL,
  period TEXT NOT NULL,
  audience TEXT DEFAULT 'personal',
  features TEXT DEFAULT '[]',
  badge TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  plan_id TEXT,
  subject TEXT,
  amount INTEGER NOT NULL,
  channel TEXT DEFAULT 'wechat',
  status TEXT DEFAULT 'pending',
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS expert_reviews (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  question TEXT,
  status TEXT DEFAULT 'pending',
  result TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT,
  key TEXT NOT NULL,
  calls INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  conv_id TEXT,
  title TEXT,
  payload TEXT,
  created_at TEXT NOT NULL
);
`);

const now = () => new Date().toISOString();
const uid = (prefix = '') => prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 16);

function seed() {
  const planCount = db.prepare('SELECT COUNT(*) AS c FROM plans').get().c;
  if (!planCount) {
    const ins = db.prepare('INSERT INTO plans (id, code, name, price, period, audience, features, badge) VALUES (?,?,?,?,?,?,?,?)');
    const plans = [
      ['free', '个人体验版', 0, '月', 'personal', ['每日 10 次 AI 对话', '合同审查 1 份/月', '知识库 100MB', '文书生成 3 份/月', 'AI 责任险保障提示'], ''],
      ['pro', '个人专业版', 99, '月', 'personal', ['AI 对话不限次（合理使用）', '盖章律师函 10 份/年', '合同审查 100 次/年', '电话谈判 50 通/年', '起诉状 100 份/年', '人工专家审核 2 次/月', '知识库 2GB', '文书生成不限'], '推荐'],
      ['enterprise_basic', '企业基础版', 5999, '年', 'enterprise', ['法律咨询 / 股权咨询 / 劳动用工 20 案', '合同起草 10 份', '合同审核 20 份', '债权管理 10 案', '法律函件 5 份', '规章制度 1 份', '团队 5 人'], ''],
      ['enterprise_pro', '企业专业版', 9999, '年', 'enterprise', ['法律咨询 / 股权咨询 / 劳动用工 50 案', '合同起草 30 份', '合同审核 50 份', '债权管理 20 案', '法律函件 10 份', '规章制度 5 份', '服务报告 1 份', '团队 10 人'], ''],
      ['enterprise_max', '企业至尊版', 18999, '年', 'enterprise', ['法律咨询 / 股权咨询 / 劳动用工 150 案', '合同起草 90 份', '合同审核 150 份', '债权管理 50 案', '法律函件 25 份', '规章制度 10 份', '服务报告 2 份', '团队 20 人'], ''],
    ];
    for (const p of plans) ins.run(uid('plan_'), p[0], p[1], p[2], p[3], p[4], JSON.stringify(p[5]), p[6]);
  }
  const lawyerCount = db.prepare('SELECT COUNT(*) AS c FROM lawyers').get().c;
  if (!lawyerCount) {
    const ins = db.prepare('INSERT INTO lawyers (id,name,firm,license_no,years,region,specialties,bio,price,verified) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const lawyers = [
      ['周明远', '北京京诚律师事务所', '11101201510234567', 11, '北京', ['合同纠纷', '债权债务', '公司法务'], '专注商事合同与债权清收 11 年，代理多起百万级买卖合同纠纷，擅长谈判与财产保全。', 299],
      ['林婉清', '上海申衡律师事务所', '13101201811234568', 8, '上海', ['劳动争议', '合同纠纷', '公司法务'], '长期服务中小企业，处理裁员补偿、劳动仲裁与用工合规，注重方案可落地。', 199],
      ['陈志强', '广东华商律师事务所', '14403201610234569', 10, '深圳', ['债权债务', '合同纠纷', '交通事故'], '深耕珠三角商事诉讼与执行，擅长货款催收、财产线索排查与执行和解。', 259],
      ['苏念慈', '浙江天册律师事务所', '13301201910234570', 7, '杭州', ['婚姻家事', '合同纠纷', '房产纠纷'], '办理离婚财产分割、抚养权与继承案件百余起，沟通耐心细致。', 199],
      ['赵文博', '四川泰和泰律师事务所', '15101201410234571', 12, '成都', ['劳动争议', '交通事故', '公司法务'], '为多家制造企业提供劳动用工与工伤处理服务，熟悉川渝地区裁审口径。', 229],
      ['何静怡', '北京中伦文德律师事务所', '11101202011234572', 6, '北京', ['知识产权', '公司法务', '合同纠纷'], '服务科技与内容企业，擅长商标侵权、合同审查与合规体系建设。', 269],
    ];
    for (const l of lawyers) {
      const id = uid('law_');
      ins.run(id, l[0], l[1], l[2], l[3], l[4], JSON.stringify(l[5]), l[6], l[7], 1);
    }
  }
}
seed();

module.exports = { db, DATA_DIR, UPLOAD_DIR, now, uid };
