'use strict';
const rules = require('./rules');

// 旧别名 deepseek-v4-flash 仍可通过环境变量指定，默认使用 deepseek-flash。
const FLASH = 'deepseek-flash';
const PRO = 'deepseek-v4-pro';

function hasKey(key) {
  return !!key && !/^(?:你的\s*(?:api[_ -]?)?key|你的密钥|请填写.*|(?:sk-)?\*+|sk-\.{3,}|<.*>|\$\{.*\}|your[-_ ]?.*key.*|(?:sk-)?(?:x+|test|dummy|placeholder|example|replace[-_]?me|invalid)(?:[-_]key)?)$/i.test(key.trim());
}

function createGateway(env = process.env) {
  const base = (env.LLM_API_BASE || env.OPENAI_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '');
  const key = (env.LLM_API_KEY || env.DEEPSEEK_API_KEY || ((env.LLM_API_BASE || env.OPENAI_BASE_URL) && env.OPENAI_API_KEY) || '').trim();
  const models = {
    small: env.LLM_MODEL_SMALL || env.LLM_MODEL || FLASH,
    main: env.LLM_MODEL_MAIN || env.LLM_MODEL || FLASH,
    reasoning: env.LLM_MODEL_REASONING || PRO,
  };
  // 兼容通义的开关名称，不允许自定义 JSON 覆盖档位、采样参数或输出上限。
  let useEnableThinking = false;
  let mainThinking = true;
  try {
    const param = JSON.parse(env.LLM_THINKING_PARAM || '{}');
    useEnableThinking = typeof param?.enable_thinking === 'boolean';
    mainThinking = useEnableThinking ? param.enable_thinking : param?.thinking?.type !== 'disabled';
  } catch { /* 默认使用 DeepSeek 的 thinking.type */ }

  async function completeFull(messages, { tier = 'main', deepThink, maxTokens, timeout } = {}) {
    if (!hasKey(key)) return null;
    if (tier === 'main' && deepThink === true) tier = 'reasoning';
    const small = tier === 'small';
    const thinking = tier === 'reasoning' || (!small && (deepThink ?? mainThinking) === true);
    const limit = small ? 1024 : tier === 'reasoning' ? 8192 : 4096;
    const body = {
      model: models[tier],
      messages: rules.maskPayload(messages),
      max_tokens: Number.isInteger(maxTokens) && maxTokens > 0 ? Math.min(limit, maxTokens) : limit,
      stream: false,
    };
    if (useEnableThinking) body.enable_thinking = thinking;
    else body.thinking = { type: thinking ? 'enabled' : 'disabled' };
    if (small) {
      body.temperature = 0;
      body.response_format = { type: 'json_object' };
    }

    try {
      const response = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(small ? Math.min(timeout || 8000, 8000) : tier === 'reasoning' ? Math.max(timeout || 0, 120000) : timeout || 45000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const data = await response.json();
      const choice = data?.choices?.[0];
      const msg = choice?.message;
      if (choice?.finish_reason === 'length' || typeof msg?.content !== 'string' || !msg.content.trim()) return null;
      const reasoning = msg.reasoning_content ?? msg.reasoning;
      return {
        content: msg.content,
        reasoning: thinking && typeof reasoning === 'string' ? reasoning : '',
        model: body.model,
        usage: data.usage || null,
      };
    } catch { return null; }
  }

  return {
    base, smallModel: models.small, mainModel: models.main, reasoningModel: models.reasoning,
    enabled: () => hasKey(key), completeFull,
    async complete(messages, options) {
      return (await completeFull(messages, options))?.content ?? null;
    },
  };
}

module.exports = { createGateway };
