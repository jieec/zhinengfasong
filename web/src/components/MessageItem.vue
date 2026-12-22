<script setup>
import { reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useChatStore } from '../stores/chat';
import { useUiStore } from '../stores/ui';
import { renderMd } from '../utils/md';
import { uploadAttachment, api } from '../api/http';
import Icon from './Icon.vue';

const props = defineProps({ message: { type: Object, required: true } });
const chat = useChatStore();
const ui = useUiStore();
const router = useRouter();
const forms = reactive({});
const showTrace = ref(false);

function trace() { return (props.message.meta && props.message.meta.trace) || []; }
function uncertain(card) {
  const v = forms[card.id].values;
  const unknown = x => !x || ['暂不提供', '待补充'].includes(x);
  return card.action === 'collection_confirm'
    ? unknown(v.debtCause) || unknown(v.paymentAgreement) || v.paymentAgreement === '约定不明确'
    : unknown(v.negotiationAttitude) || v.negotiationAttitude === '未接触';
}
function invalidId(card) {
  return card.intake?.idWarning || forms[card.id].materials.some(m => m.idWarning);
}
function chain() {
  const out = [];
  trace().forEach((s) => {
    if (!out.length || out[out.length - 1].agent !== s.agent) out.push({ agent: s.agent, name: s.name || s.agent, code: s.code || '' });
  });
  return out;
}

watch(() => props.message.meta && props.message.meta.cards, (cards) => {
  (cards || []).forEach((c) => {
    if (c.type === 'form' && !forms[c.id]) {
      const values = {};
      (c.fields || []).forEach((f) => { values[f.name] = f.type === 'multiselect' ? [...(f.value || [])] : (f.value ?? ''); });
      forms[c.id] = { values, submitting: false, uploading: false, checks: {},
        review: !!c.intake?.review, materials: [...(c.intake?.materials || [])] };
    }
  });
}, { immediate: true, deep: true });

const cards = () => (props.message.meta && props.message.meta.cards) || [];
const extraActions = (c) => (c.actions || []).filter((b) => b.action !== 'preview_doc' && b.action !== 'download_doc');
// 只读取服务端提供的档位和推荐语，不在前端重新决策。
const recommended = () => props.message.content?.match(/推荐 ([ABC])，/)?.[1];
const html = () => renderMd(props.message.content || '');

function toggleMs(card, field, opt) {
  const arr = forms[card.id].values[field.name];
  const i = arr.indexOf(opt);
  if (i >= 0) arr.splice(i, 1); else arr.push(opt);
}
function visibleFields(card) {
  const state = forms[card.id];
  return card.fields.filter(f => (!card.intake || !!f.business !== state.review) &&
    (!f.conditional || uncertain(card)) && (!f.showWhen || state.values[f.showWhen.name] === f.showWhen.value));
}
async function attach(card, e) {
  const state = forms[card.id];
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  state.uploading = true;
  try {
    for (const file of files) {
      const { total, paid, unpaid, amount, dueDate } = state.values;
      const { id, name, facts, idWarning, provisional } = await uploadAttachment(file, true, {
        total, paid, unpaid: unpaid ?? amount, dueDate,
      });
      state.provisional = provisional;
      state.materials.push({ id, name, facts, idWarning });
      state.excludeInvalidId = false;
      for (const field of card.fields) {
        const key = field.name;
        if (facts[key] != null && state.values[key] === '') state.values[key] = facts[key];
      }
    }
  } catch (err) { ui.toast(err.message || '上传失败', 'err'); }
  finally { state.uploading = false; }
}
function differences(card, field) {
  const state = forms[card.id];
  return state.materials.filter(m => m.facts[field.name] != null &&
    String(state.values[field.name]) !== String(m.facts[field.name]));
}
function acknowledge(card, id, key, event) {
  const state = forms[card.id];
  state.checks[id] ||= {};
  state.checks[id][key] = event.target.checked ? String(state.values[key]) : undefined;
}
function reviewFacts(card, skip = false) {
  const state = forms[card.id];
  if (skip) for (const f of card.fields.filter(f => f.business)) state.values[f.name] = f.type === 'radio' ? '暂不提供' : '';
  if (state.values.debtCause === '其他' && !state.values.debtCauseOther.trim()) {
    return ui.toast('请补充其他成因，或选择暂不提供', 'err');
  }
  state.review = true;
}
function hints(card) {
  const v = forms[card.id].values;
  const tips = [];
  if (v.debtorType === '个人') tips.push('请填写欠款人真实姓名。');
  if (v.debtorType === '企业·公司') tips.push('请使用企业登记全称。');
  if (v.paymentAgreement === '有明确约定' && !v.dueDate) tips.push('请补充具体付款日期，暂时无法核实可留空。');
  if (v.paymentAgreement === '没有书面约定') tips.push('利息起算需另行确认。');
  const suggestions = card.fields.filter(f => f.type === 'radio' && v[f.name] && v[f.name] !== '暂不提供')
    .map(f => f.label + ' · ' + v[f.name]);
  if (card.action === 'negotiation_strategy' && suggestions.length) {
    tips.push('方案参考（请另行确认下方参数） ' + suggestions.join('，'));
  }
  return tips.join('');
}
async function submitForm(card) {
  const st = forms[card.id];
  if (st.submitting || st.uploading) return;
  for (const f of card.fields || []) {
    if (differences(card, f).some(m => st.checks[m.id]?.[f.name] !== String(st.values[f.name]))) {
      ui.toast('请核对材料差异 · ' + f.label, 'err');
      return;
    }
    if (f.required && (st.values[f.name] === '' || st.values[f.name] == null)) { ui.toast(`请填写「${f.label}」`, 'err'); return; }
  }
  st.submitting = true;
  try {
    const payload = { ...st.values, taskId: card.taskId || '', convId: card.convId || (chat.current && chat.current.id) || '' };
    if (card.intake) {
      if (invalidId(card) && !st.excludeInvalidId) return ui.toast('请先核对异常证件号', 'err');
      payload.excludeInvalidId = st.excludeInvalidId === true;
      payload.fileIds = st.materials.map(m => m.id);
      payload.materialChecks = st.checks;
    }
    if (card.action === 'negotiation_strategy' || card.action === 'filing_create' || card.action === 'lawyer_letter_create') payload.formId = card.id;
    if (card.action === 'consult_clarify') payload.question = card.question;
    if (card.callId) payload.callId = card.callId;
    if (card.action === 'negotiation_terms' && /^确认/.test(card.submitLabel)) payload.confirmed = true;
    await chat.runAction(card.action, payload);
  } catch (e) { ui.toast(e.message, 'err'); } finally { st.submitting = false; }
}
async function onButton(b) {
  if (b.action === 'preview_doc') return ui.openDoc(b.docId);
  if (b.action === 'download_doc') return ui.downloadDoc(b.docId, b.title || '');
  if (b.action === 'goto_consult') return router.push('/consult-lawyer');
  if (b.action === 'goto_member') return router.push('/member');
  if (b.action === 'goto_tools') return router.push('/tools');
  const { label, action, ...rest } = b;
  try {
    await chat.runAction(action, {
      docId: '', taskId: '', filingId: '', to: '', question: '',
      ...rest,
      confirmed: /^确认/.test(label) && ['negotiation_call', 'doc_seal', 'filing_submit', 'collection_document_confirm'].includes(action),
      convId: chat.current && chat.current.id,
    });
  } catch (e) { ui.toast(e.message, 'err'); }
}
async function copy() {
  try { await navigator.clipboard.writeText(props.message.content || ''); ui.toast('已复制', 'ok'); } catch (_) { ui.toast('复制失败', 'err'); }
}
async function retry() {
  const idx = chat.messages.findIndex((m) => m.id === props.message.id);
  const prev = [...chat.messages.slice(0, idx)].reverse().find((m) => m.role === 'user');
  if (!prev) return ui.toast('没有可重试的问题', 'err');
  await chat.sendMessage(prev.content);
}
async function share() {
  if (!chat.current) return;
  try {
    const r = await api.post('/shares', { conversationId: chat.current.id, expiresInDays: 7 });
    const url = location.origin + r.url;
    try { await navigator.clipboard.writeText(url); } catch (_) {}
    ui.toast('分享链接已复制，7 天后过期', 'ok');
  } catch (e) { ui.toast(e.message, 'err'); }
}
</script>

<template>
  <div class="msg" :class="message.role">
    <template v-if="message.role === 'user'">
      <div class="bubble">
        <div>{{ message.content }}</div>
        <div v-if="message.meta && message.meta.fileNames && message.meta.fileNames.length" class="files">
          <span v-for="n in message.meta.fileNames" :key="n" class="attach-chip"><Icon name="file" :size="12" /> {{ n }}</span>
        </div>
      </div>
    </template>
    <template v-else>
      <div class="avatar"><img src="../assets/reader.svg" alt="智数" /></div>
      <div class="body">
        <div class="name">智数 AI 律师</div>
        <div v-if="trace().length" class="agent-trace">
          <span class="at-label">协作链路</span>
          <template v-for="(c, i) in chain()" :key="i">
            <span v-if="i" class="at-arrow">→</span>
            <span class="at-chip" :class="'ag-' + c.agent" :title="c.code || c.agent">{{ c.name }}</span>
          </template>
          <button class="at-toggle" :aria-expanded="showTrace" @click="showTrace = !showTrace">{{ showTrace ? '收起分析摘要' : '分析摘要' }}<Icon name="down" :size="13" /></button>
        </div>
        <div v-if="showTrace" class="agent-steps">
          <div v-for="(s, i) in trace()" :key="i" class="agent-step">
            <span class="as-agent">{{ s.name }}<em v-if="s.code" class="as-code">{{ s.code }}</em></span>
            <span class="as-act">{{ s.action }} · {{ s.tier && s.tier !== 'rule' ? s.tier : '规则' }}
              <template v-if="s.ruleIds?.length"> · 命中 {{ s.ruleIds.join('、') }}</template>
              <template v-if="s.checks?.length"> · 检查 {{ s.checks.join('、') }}</template>
              <template v-if="s.fields?.length"> · 上下文 {{ s.fields.join('、') }}</template>
              <template v-if="s.tier && s.tier !== 'rule' && s.via === 'rule'"> · 规则回退</template>
            </span>
            <span v-if="s.ms != null" class="as-ms">{{ s.ms }}ms</span>
          </div>
        </div>
        <div v-if="message.content" class="md" v-html="html()"></div>
        <div v-else-if="message.streaming" class="typing"><i></i><i></i><i></i></div>
        <div v-if="cards().length" class="cards">
          <template v-for="c in cards()" :key="c.id">
            <!-- 交付物卡片 -->
            <div v-if="c.type === 'deliverable'" class="card">
              <div class="deliverable">
                <button class="doc-ico" :aria-label="'预览' + c.title" @click="ui.openDoc(c.docId)"><Icon name="file" :size="19" /></button>
                <div class="grow">
                  <div class="title">
                    {{ c.title }}
                    <span class="tag ok">{{ c.docType }}</span>
                    <span v-if="c.sealed" class="tag ok">已盖章</span>
                    <span v-if="c.sentTo" class="tag warn">已发送</span>
                  </div>
                  <div v-if="c.summary" class="sub">{{ c.summary }}</div>
                </div>
                <div class="card-actions" style="margin-top: 0">
                  <button class="btn outline sm" @click="ui.openDoc(c.docId)">预览</button>
                  <button class="btn primary sm" @click="ui.downloadDoc(c.docId, c.title)"><Icon name="download" :size="13" /> 下载 Word</button>
                </div>
              </div>
              <div v-if="c.docType === '外呼录音转写'" class="playback">
                <button type="button" disabled aria-label="模拟记录没有可播放音频"><Icon name="play" :size="15" /></button>
                <span class="track" aria-hidden="true"></span>
                <span>模拟通话 · 暂无音频</span>
              </div>
              <div v-if="extraActions(c).length" class="card-actions">
                <button v-for="(b, i) in extraActions(c)" :key="i" class="btn ghost sm" @click="onButton(b)">{{ b.label }}</button>
              </div>
            </div>

            <!-- 表单卡片 -->
            <div v-else-if="c.type === 'form' && forms[c.id]" class="card">
              <div class="card-head"><Icon name="edit" :size="16" style="color: #0a9e95" /> {{ c.title }}</div>
              <div v-if="c.description" class="card-desc">{{ c.description }}</div>
              <template v-if="c.intake">
                <div v-for="alert in c.intake.alerts" :key="alert" class="note" role="alert">
                  <strong>请核对材料</strong> · {{ alert }}
                </div>
                <div class="card-desc">{{ c.intake.hint }}</div>
                <div class="card-actions">
                  <label class="btn outline sm">{{ forms[c.id].uploading ? '上传中…' : c.intake.label }}
                    <input hidden multiple type="file" :disabled="forms[c.id].uploading || forms[c.id].submitting" @change="attach(c, $event)" />
                  </label>
                </div>
                <div v-for="m in forms[c.id].materials" :key="m.id" class="card-desc">
                  {{ m.name }} · {{ Object.keys(m.facts).length ? '已提取，请核对' : '未提取到事实，请手动填写' }}
                </div>
                <div v-if="forms[c.id].provisional" class="note" v-html="renderMd(forms[c.id].provisional)"></div>
                <div v-if="invalidId(c)" class="note" role="alert">
                  <strong>证件号格式异常</strong> · 暂不采用，请核对原件。
                  <label><input type="checkbox" v-model="forms[c.id].excludeInvalidId" />确认排除异常号码</label>
                </div>
                <div v-if="forms[c.id].review" class="card-desc">{{ hints(c) }}</div>
              </template>
              <div class="form-grid">
                <div v-for="f in visibleFields(c)" :key="f.name" class="field" :class="{ full: f.business || f.type === 'textarea' || f.type === 'multiselect' }">
                  <label>{{ f.label }}<i v-if="f.required">*</i></label>
                  <div v-if="f.type === 'radio'" class="ms-row" role="radiogroup" :aria-label="f.label">
                    <button v-for="o in f.options" :key="o" type="button" role="radio" :aria-checked="forms[c.id].values[f.name] === o"
                      class="ms-chip" :class="{ on: forms[c.id].values[f.name] === o }" @click="forms[c.id].values[f.name] = o">{{ o }}</button>
                  </div>
                  <textarea v-else-if="f.type === 'textarea'" v-model="forms[c.id].values[f.name]" :placeholder="f.placeholder || ''"></textarea>
                  <select v-else-if="f.type === 'select'" v-model="forms[c.id].values[f.name]">
                    <option v-for="o in f.options || []" :key="o" :value="o">{{ o }}</option>
                  </select>
                  <div v-else-if="f.type === 'multiselect'" class="ms-row">
                    <span v-for="o in f.options || []" :key="o" class="ms-chip" :class="{ on: forms[c.id].values[f.name].includes(o) }" @click="toggleMs(c, f, o)">{{ o }}</span>
                  </div>
                  <input v-else v-model="forms[c.id].values[f.name]" :type="f.type === 'number' ? 'number' : (f.type === 'date' ? 'date' : 'text')" :placeholder="f.placeholder || ''" />
                  <div v-for="m in differences(c, f)" :key="m.id" class="note" role="alert">
                    <strong>{{ f.label }} 不一致</strong> · 暂按先填值核对，{{ m.name }} 中为 {{ m.facts[f.name] }}，与填写值不同。
                    <button class="btn outline sm" @click="forms[c.id].values[f.name] = m.facts[f.name]">使用材料值</button>
                    <label><input type="checkbox" :checked="forms[c.id].checks[m.id]?.[f.name] === String(forms[c.id].values[f.name])"
                      @change="acknowledge(c, m.id, f.name, $event)" />已核对，以填写值为准</label>
                  </div>
                </div>
              </div>
              <div v-if="c.intake && !forms[c.id].review" class="card-actions">
                <button class="btn grad" :disabled="forms[c.id].uploading" @click="reviewFacts(c)">下一步 · 核对事实</button>
                <button class="btn outline" :disabled="forms[c.id].uploading" @click="reviewFacts(c, true)">跳过并核对事实</button>
              </div>
              <div v-else class="card-actions">
                <button v-if="c.intake" class="btn outline" :disabled="forms[c.id].submitting" @click="forms[c.id].review = false">返回问题</button>
                <button class="btn grad" :disabled="forms[c.id].submitting || forms[c.id].uploading" @click="submitForm(c)">
                  {{ forms[c.id].submitting ? '处理中…' : (c.submitLabel || '提交') }}
                </button>
              </div>
            </div>

            <!-- 动作卡片 -->
            <div v-else-if="c.type === 'actions'" class="card">
              <div class="card-head"><Icon name="sparkle" :size="16" style="color: #0a9e95" /> {{ c.title }}</div>
              <div class="card-actions" :class="{ 'plan-list': c.buttons?.some(b => b.plan) }">
                <button v-for="(b, i) in c.buttons || []" :key="i" class="btn outline" :data-tier="b.plan"
                  :class="{ 'plan-choice': b.plan, preferred: b.plan && b.plan === recommended() }"
                  @click="onButton(b)">{{ b.label }} <Icon name="right" :size="13" /></button>
              </div>
            </div>

            <!-- 步骤卡片 -->
            <div v-else-if="c.type === 'steps'" class="card">
              <div class="card-head"><Icon name="check_circle" :size="16" style="color: #0a9e95" /> {{ c.title }}</div>
              <div class="steps-list" :class="{ broadcast: c.title?.includes('模拟执行记录') }">
                <div v-for="(s, i) in c.steps || []" :key="i" class="step-item" :class="s.status || 'done'">
                  <span class="dot">{{ s.status === 'pending' ? '' : s.status === 'active' ? '●' : '✓' }}</span>{{ s.label }}
                </div>
              </div>
            </div>

            <!-- 提示卡片 -->
            <div v-else-if="c.type === 'note'" class="note"><template v-for="(line, i) in c.text.split('\n')" :key="i"><br v-if="i" /><strong v-if="line.startsWith('**') && line.endsWith('**')">{{ line.slice(2,-2) }}</strong><template v-else>{{ line }}</template></template></div>
          </template>
        </div>
        <div v-if="message.role === 'assistant' && message.content && !message.streaming" class="msg-actions">
          <button @click="copy"><Icon name="copy" :size="13" /> 复制</button>
          <button @click="retry"><Icon name="refresh" :size="13" /> 重试</button>
          <button @click="share"><Icon name="link" :size="13" /> 分享</button>
        </div>
      </div>
    </template>
  </div>
</template>
