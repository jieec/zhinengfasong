'use strict';
const rules = require('./rules');

// 旧别名 deepseek-v4-flash 仍可通过环境变量指定，默认使用 deepseek-flash。
const FLASH = 'deepseek-flash';
const PRO = 'deepseek-v4-pro';

// 默认使用 2026-12 仍可新开通的型号。可用环境变量改成接入点 ID 或其他在售型号。
const ROLE_DEFAULTS = {
  intent: { provider: 'doubao', model: 'doubao-seed-2-1-pro-260915', env: 'DOUBAO_MODEL_PRO', tier: 'main' },
  contract: { provider: 'doubao', model: 'doubao-seed-2-1-pro-260915', env: 'DOUBAO_MODEL_PRO', tier: 'main' },
  review: { provider: 'doubao', model: 'doubao-seed-2-1-lite-260915', env: 'DOUBAO_MODEL_LITE', tier: 'small' },
  collection: { provider: 'kimi', model: 'kimi-k3.1-pro', env: 'KIMI_MODEL', tier: 'main' },
  consult: { provider: 'kimi', model: 'kimi-k3.1-pro', env: 'KIMI_MODEL', tier: 'main' },
  letter: { provider: 'kimi', model: 'kimi-k3.1-pro', env: 'KIMI_MODEL', tier: 'main' },
  negotiation: { provider: 'kimi', model: 'kimi-k3.1-pro', env: 'KIMI_MODEL', tier: 'main' },
  negocollect: { provider: 'kimi', model: 'kimi-k3.1-pro', env: 'KIMI_MODEL', tier: 'main' },
  filing: { provider: 'kimi', model: 'kimi-k3.1-pro', env: 'KIMI_MODEL', tier: 'main' },
  labor: { provider: 'qwen', model: 'qwen3.7-plus', env: 'QWEN_MODEL_PLUS', tier: 'main' },
  filing_collect: { provider: 'qwen', model: 'qwen3.7-plus', env: 'QWEN_MODEL_PLUS', tier: 'main' },
  ocr: { provider: 'qwen', model: 'qwen3.5-ocr', env: 'QWEN_MODEL_OCR', tier: 'main' },
  vision: { provider: 'qwen', model: 'qwen3.7-plus', env: 'QWEN_MODEL_VL', tier: 'main' },
};

const AGENT_ROLE = {
  router: 'intent',
  review: 'review',
  consult: 'consult',
  collection: 'collection',
  negocollect: 'negocollect',
  negotiation: 'negotiation',
  letter: 'letter',
  contract: 'contract',
  filing: 'filing',
  labor: 'labor',
  document: 'letter',
  evidence: 'labor',
  research: 'consult',
  compliance: 'review',
  handoff: 'review',
};

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function hasKey(key) {
  return !!key && !/^(?:你的\s*(?:api[_ -]?)?key|你的密钥|请填写.*|(?:sk-)?\*+|sk-\.{3,}|<.*>|\$\{.*\}|your[-_ ]?.*key.*|(?:sk-)?(?:x+|test|dummy|placeholder|example|replace[-_]?me|invalid)(?:[-_]key)?)$/i.test(key.trim());
}

function trimBase(url) {
  return String(url || '').replace(/\/+$/, '');
}

function isArkBase(url) {
  return /(?:volces\.com|bytepluses\.com)/i.test(String(url || ''));
}

// 方舟直推 Kimi 要用带日期的 Model ID；月之暗面官方接口仍用 kimi-k3.1-pro。
const ARK_KIMI_MODEL = 'kimi-k3-1-pro-261024';

function createGateway(env = process.env) {
  const base = trimBase(env.LLM_API_BASE || env.OPENAI_BASE_URL || 'https://api.deepseek.com');
  const key = (env.LLM_API_KEY || env.DEEPSEEK_API_KEY || ((env.LLM_API_BASE || env.OPENAI_BASE_URL) && env.OPENAI_API_KEY) || '').trim();
  const models = {
    small: env.LLM_MODEL_SMALL || env.LLM_MODEL || FLASH,
    main: env.LLM_MODEL_MAIN || env.LLM_MODEL || FLASH,
    reasoning: env.LLM_MODEL_REASONING || PRO,
  };
  const doubaoBase = trimBase(env.DOUBAO_API_BASE || 'https://ark.cn-beijing.volces.com/api/v3');
  const doubaoKey = String(env.DOUBAO_API_KEY || env.ARK_API_KEY || '').trim();
  const explicitKimiKey = String(env.KIMI_API_KEY || env.MOONSHOT_API_KEY || '').trim();
  const kimiKey = hasKey(explicitKimiKey) ? explicitKimiKey : doubaoKey;
  const kimiKeyLooksArk = /^ark-/i.test(kimiKey);
  const kimiBase = trimBase(
    env.KIMI_API_BASE || env.MOONSHOT_API_BASE
    || ((kimiKeyLooksArk || (!hasKey(explicitKimiKey) && hasKey(doubaoKey))) ? doubaoBase : 'https://api.moonshot.cn/v1')
  );
  const kimiOnArk = isArkBase(kimiBase) || kimiKeyLooksArk;
  const providers = {
    deepseek: { base, key, style: 'deepseek' },
    doubao: {
      base: doubaoBase,
      key: doubaoKey,
      style: 'doubao',
    },
    qwen: {
      base: trimBase(env.QWEN_API_BASE || env.DASHSCOPE_API_BASE || 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
      key: String(env.QWEN_API_KEY || env.DASHSCOPE_API_KEY || '').trim(),
      style: 'qwen',
    },
    kimi: {
      base: kimiBase,
      key: kimiKey,
      style: kimiOnArk ? 'doubao' : 'kimi',
    },
  };
  const multi = ['doubao', 'qwen', 'kimi'].some((name) => hasKey(providers[name].key));

  let useEnableThinking = false;
  let mainThinking = true;
  try {
    const param = JSON.parse(env.LLM_THINKING_PARAM || '{}');
    useEnableThinking = typeof param?.enable_thinking === 'boolean';
    mainThinking = useEnableThinking ? param.enable_thinking : param?.thinking?.type !== 'disabled';
  } catch { /* 默认使用 DeepSeek 的 thinking.type */ }

  function roleOf(role, agentId) {
    if (role && ROLE_DEFAULTS[role]) return role;
    if (agentId && AGENT_ROLE[agentId]) return AGENT_ROLE[agentId];
    return '';
  }

  function resolve(options = {}) {
    let tier = options.tier || 'main';
    if (tier === 'main' && options.deepThink === true) tier = 'reasoning';
    const role = roleOf(options.role, options.agentId);
    if (!multi || !role) {
      return {
        tier, role: role || '', provider: 'deepseek', style: useEnableThinking ? 'qwen' : 'deepseek',
        base, key, model: models[tier] || models.main,
      };
    }
    const spec = ROLE_DEFAULTS[role];
    const wanted = providers[spec.provider];
    const model = env[spec.env] || (spec.provider === 'kimi' && kimiOnArk ? ARK_KIMI_MODEL : spec.model);
    if (hasKey(wanted.key)) {
      return { tier: spec.tier === 'small' ? 'small' : tier, role, provider: spec.provider, style: wanted.style, base: wanted.base, key: wanted.key, model };
    }
    if (hasKey(key)) {
      return { tier, role, provider: 'deepseek', style: useEnableThinking ? 'qwen' : 'deepseek', base, key, model: models[tier] || models.main };
    }
    const backupName = ['doubao', 'qwen', 'kimi'].find((name) => hasKey(providers[name].key));
    const backup = providers[backupName];
    const backupModel = backupName === 'doubao' ? (env.DOUBAO_MODEL_PRO || ROLE_DEFAULTS.contract.model)
      : backupName === 'qwen' ? (env.QWEN_MODEL_PLUS || ROLE_DEFAULTS.labor.model)
        : (env.KIMI_MODEL || (kimiOnArk ? ARK_KIMI_MODEL : ROLE_DEFAULTS.letter.model));
    return {
      tier: spec.tier === 'small' ? 'small' : tier, role, provider: backupName, style: backup.style,
      base: backup.base, key: backup.key, model: backupModel,
    };
  }

  function maskMessages(messages) {
    return (messages || []).map((message) => {
      if (!message || typeof message !== 'object') return message;
      if (typeof message.content === 'string') return { ...message, content: rules.mask(message.content) };
      if (!Array.isArray(message.content)) return message;
      return {
        ...message,
        content: message.content.map((part) => {
          if (!part || typeof part !== 'object') return part;
          if (part.type === 'text' && typeof part.text === 'string') return { ...part, text: rules.mask(part.text) };
          return part;
        }),
      };
    });
  }

  function buildBody(route, messages, options, thinking) {
    const small = route.tier === 'small' || route.role === 'review' || route.role === 'intent';
    const limit = small ? 1024 : route.tier === 'reasoning' || options.deepThink === true ? 8192 : 4096;
    const body = {
      model: route.model,
      messages: maskMessages(messages),
      max_tokens: Number.isInteger(options.maxTokens) && options.maxTokens > 0 ? Math.min(limit, options.maxTokens) : limit,
      stream: false,
    };
    if (route.style === 'qwen') body.enable_thinking = thinking;
    else if (route.style === 'deepseek' || route.style === 'doubao') body.thinking = { type: thinking ? 'enabled' : 'disabled' };
    if (small) {
      body.temperature = 0;
      body.response_format = { type: 'json_object' };
    }
    return body;
  }

  async function postChat(route, body, timeoutMs) {
    const response = await fetch(route.base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + route.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = await response.json();
    const choice = data?.choices?.[0];
    const msg = choice?.message;
    const content = typeof msg?.content === 'string' ? msg.content : Array.isArray(msg?.content)
      ? msg.content.map((part) => part?.text || '').join('')
      : '';
    if (choice?.finish_reason === 'length' || !content.trim()) return null;
    const reasoning = msg.reasoning_content ?? msg.reasoning;
    return { content, reasoning: typeof reasoning === 'string' ? reasoning : '', model: body.model, usage: data.usage || null, provider: route.provider };
  }

  async function completeFull(messages, options = {}) {
    const route = resolve(options);
    if (!hasKey(route.key)) return null;
    const small = route.tier === 'small' || route.role === 'review' || route.role === 'intent';
    const thinking = !small && (route.tier === 'reasoning' || (options.deepThink ?? mainThinking) === true);
    const timeoutMs = small
      ? Math.min(options.timeout || 8000, 8000)
      : route.tier === 'reasoning' || options.deepThink === true
        ? Math.max(options.timeout || 0, 120000)
        : options.timeout || 45000;
    try {
      const result = await postChat(route, buildBody(route, messages, options, thinking), timeoutMs);
      if (!result) return null;
      return { ...result, reasoning: thinking ? result.reasoning : '' };
    } catch { return null; }
  }

  function imageMime(name, mime) {
    if (mime && mime.startsWith('image/')) return mime;
    const ext = String(name || '').toLowerCase();
    if (ext.endsWith('.png')) return 'image/png';
    if (ext.endsWith('.webp')) return 'image/webp';
    if (ext.endsWith('.bmp')) return 'image/bmp';
    return 'image/jpeg';
  }

  async function readImage(buffer, { name = '', mime = '', role = 'ocr' } = {}) {
    if (!multi || !Buffer.isBuffer(buffer) || !buffer.length) return '';
    const route = resolve({ role: role === 'vision' ? 'vision' : 'ocr', tier: 'main' });
    if (!hasKey(route.key) || route.provider !== 'qwen') return '';
    const prompt = role === 'vision'
      ? '用中文说明这张图片的类型、可见文字要点和印章情况。看不清的内容不要编造。'
      : '只输出图片中的文字，按阅读顺序排列。不要解释，不要补充图片里没有的内容。';
    const dataUrl = 'data:' + imageMime(name, mime) + ';base64,' + buffer.toString('base64');
    const body = {
      model: route.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: prompt },
        ],
      }],
      max_tokens: role === 'vision' ? 1024 : 4096,
      stream: false,
    };
    try {
      const result = await postChat(route, body, 60000);
      return result ? rules.mask(result.content).slice(0, 200000) : '';
    } catch { return ''; }
  }

  async function readUpload(name, buffer, mime = '') {
    const ext = String(name || '').toLowerCase().slice(String(name || '').lastIndexOf('.'));
    if (!IMAGE_EXT.has(ext) && !String(mime).startsWith('image/')) return '';
    const text = await readImage(buffer, { name, mime, role: 'ocr' });
    if (text.trim()) return text;
    return readImage(buffer, { name, mime, role: 'vision' });
  }

  function modelFor(options = {}) {
    return resolve(options).model;
  }

  function describe() {
    if (!multi) {
      return hasKey(key)
        ? `已配置 ${base} · 小模型=${models.small} · 主模型=${models.main} · 推理模型=${models.reasoning}`
        : '未配置 API Key，使用内置规则引擎兜底（配置后自动启用多 Agent 协作与深度思考）';
    }
    const ready = ['doubao', 'qwen', 'kimi', 'deepseek'].filter((name) => hasKey(providers[name].key));
    return '已配置多模型接口 · ' + ready.join('、')
      + ' · 合同/意图=' + (env.DOUBAO_MODEL_PRO || ROLE_DEFAULTS.contract.model)
      + ' · 校验=' + (env.DOUBAO_MODEL_LITE || ROLE_DEFAULTS.review.model)
      + ' · 文书=' + (env.KIMI_MODEL || (kimiOnArk ? ARK_KIMI_MODEL : ROLE_DEFAULTS.letter.model))
      + ' · 立案劳动=' + (env.QWEN_MODEL_PLUS || ROLE_DEFAULTS.labor.model)
      + ' · OCR=' + (env.QWEN_MODEL_OCR || ROLE_DEFAULTS.ocr.model);
  }

  return {
    base, smallModel: models.small, mainModel: models.main, reasoningModel: models.reasoning,
    enabled: () => hasKey(key) || multi,
    multi: () => multi,
    modelFor, describe, readImage, readUpload, completeFull,
    async complete(messages, options) {
      return (await completeFull(messages, options))?.content ?? null;
    },
  };
}

module.exports = { createGateway, ROLE_DEFAULTS, AGENT_ROLE };
