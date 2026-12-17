<script setup>
import { reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useChatStore } from '../stores/chat';
import { useUiStore } from '../stores/ui';
import { renderMd } from '../utils/md';
import Icon from './Icon.vue';

const props = defineProps({ message: { type: Object, required: true } });
const chat = useChatStore();
const ui = useUiStore();
const router = useRouter();
const forms = reactive({});
const showTrace = ref(false);
const showThink = ref(false);
function trace() { return (props.message.meta && props.message.meta.trace) || []; }
function thinking() { return (props.message.meta && props.message.meta.thinking) || ''; }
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
      forms[c.id] = { values, submitting: false };
    }
  });
}, { immediate: true, deep: true });

const cards = () => (props.message.meta && props.message.meta.cards) || [];
const extraActions = (c) => (c.actions || []).filter((b) => b.action !== 'preview_doc' && b.action !== 'download_doc');
const html = () => renderMd(props.message.content || '');

function toggleMs(card, field, opt) {
  const arr = forms[card.id].values[field.name];
  const i = arr.indexOf(opt);
  if (i >= 0) arr.splice(i, 1); else arr.push(opt);
}
async function submitForm(card) {
  const st = forms[card.id];
  if (st.submitting) return;
  for (const f of card.fields || []) {
    if (f.required && (st.values[f.name] === '' || st.values[f.name] == null)) { ui.toast(`请填写「${f.label}」`, 'err'); return; }
  }
  st.submitting = true;
  try {
    const payload = { ...st.values, taskId: card.taskId || '', convId: card.convId || (chat.current && chat.current.id) || '' };
    if (card.action === 'negotiation_strategy' || card.action === 'filing_create' || card.action === 'lawyer_letter_create') payload.formId = card.id;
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
  if (b.action === 'expert_review') return chat.runAction('expert_review', { question: b.question || '' });
  const { label, action, ...rest } = b;
  try {
    await chat.runAction(action, {
      docId: '', taskId: '', filingId: '', to: '', question: '',
      ...rest,
      confirmed: /^确认/.test(label) && ['negotiation_call', 'doc_seal', 'filing_submit'].includes(action),
      convId: chat.current && chat.current.id,
    });
  } catch (e) { ui.toast(e.message, 'err'); }
}
async function copy() {
  try { await navigator.clipboard.writeText(props.message.content || ''); ui.toast('已复制', 'ok'); } catch (_) { ui.toast('复制失败', 'err'); }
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
      <div class="avatar"><img src="/brand/mascot.png" alt="智数" /></div>
      <div class="body">
        <div class="name">智数 AI 律师</div>
        <div v-if="trace().length" class="agent-trace">
          <span class="at-label">协作链路</span>
          <template v-for="(c, i) in chain()" :key="i">
            <span v-if="i" class="at-arrow">→</span>
            <span class="at-chip" :class="'ag-' + c.agent" :title="c.code || c.agent">{{ c.name }}</span>
          </template>
          <button class="at-toggle" @click="showTrace = !showTrace">{{ showTrace ? '收起' : '详情' }}</button>
        </div>
        <div v-if="showTrace" class="agent-steps">
          <div v-for="(s, i) in trace()" :key="i" class="agent-step">
            <span class="as-agent">{{ s.name }}<em v-if="s.code" class="as-code">{{ s.code }}</em></span>
            <span class="as-act">{{ s.action }}<template v-if="s.detail"> · {{ s.detail }}</template></span>
            <span v-if="s.ms != null" class="as-ms">{{ s.ms }}ms</span>
          </div>
        </div>
        <div v-if="thinking()" class="think-panel">
          <button class="tp-head" @click="showThink = !showThink">
            <span class="tp-dot"></span>深度思考过程
            <span class="tp-arrow">{{ showThink ? '收起' : '展开' }}</span>
          </button>
          <div v-if="showThink" class="tp-body">{{ thinking() }}</div>
        </div>
        <div v-if="message.content" class="md" v-html="html()"></div>
        <div v-else-if="message.streaming" class="typing"><i></i><i></i><i></i></div>
        <div v-if="cards().length" class="cards">
          <template v-for="c in cards()" :key="c.id">
            <!-- 交付物卡片 -->
            <div v-if="c.type === 'deliverable'" class="card">
              <div class="deliverable">
                <div class="doc-ico"><Icon name="file" :size="19" /></div>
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
                  <button class="btn primary sm" @click="ui.downloadDoc(c.docId, c.title)"><Icon name="download" :size="13" /> Word</button>
                </div>
              </div>
              <div v-if="extraActions(c).length" class="card-actions">
                <button v-for="(b, i) in extraActions(c)" :key="i" class="btn ghost sm" @click="onButton(b)">{{ b.label }}</button>
              </div>
            </div>

            <!-- 表单卡片 -->
            <div v-else-if="c.type === 'form' && forms[c.id]" class="card">
              <div class="card-head"><Icon name="edit" :size="16" style="color: #0a9e95" /> {{ c.title }}</div>
              <div v-if="c.description" class="card-desc">{{ c.description }}</div>
              <div class="form-grid">
                <div v-for="f in c.fields" :key="f.name" class="field" :class="{ full: f.type === 'textarea' || f.type === 'multiselect' }">
                  <label>{{ f.label }}<i v-if="f.required">*</i></label>
                  <textarea v-if="f.type === 'textarea'" v-model="forms[c.id].values[f.name]" :placeholder="f.placeholder || ''"></textarea>
                  <select v-else-if="f.type === 'select'" v-model="forms[c.id].values[f.name]">
                    <option v-for="o in f.options || []" :key="o" :value="o">{{ o }}</option>
                  </select>
                  <div v-else-if="f.type === 'multiselect'" class="ms-row">
                    <span v-for="o in f.options || []" :key="o" class="ms-chip" :class="{ on: forms[c.id].values[f.name].includes(o) }" @click="toggleMs(c, f, o)">{{ o }}</span>
                  </div>
                  <input v-else v-model="forms[c.id].values[f.name]" :type="f.type === 'number' ? 'number' : (f.type === 'date' ? 'date' : 'text')" :placeholder="f.placeholder || ''" />
                </div>
              </div>
              <div class="card-actions">
                <button class="btn grad" :disabled="forms[c.id].submitting" @click="submitForm(c)">
                  {{ forms[c.id].submitting ? '处理中…' : (c.submitLabel || '提交') }}
                </button>
              </div>
            </div>

            <!-- 动作卡片 -->
            <div v-else-if="c.type === 'actions'" class="card">
              <div class="card-head"><Icon name="sparkle" :size="16" style="color: #0a9e95" /> {{ c.title }}</div>
              <div class="card-actions">
                <button v-for="(b, i) in c.buttons || []" :key="i" class="btn outline" @click="onButton(b)">{{ b.label }} <Icon name="right" :size="13" /></button>
              </div>
            </div>

            <!-- 步骤卡片 -->
            <div v-else-if="c.type === 'steps'" class="card">
              <div class="card-head"><Icon name="check_circle" :size="16" style="color: #0a9e95" /> {{ c.title }}</div>
              <div class="steps-list">
                <div v-for="(s, i) in c.steps || []" :key="i" class="step-item" :class="s.status || 'done'">
                  <span class="dot">{{ s.status === 'pending' ? '' : s.status === 'active' ? '●' : '✓' }}</span>{{ s.label }}
                </div>
              </div>
            </div>

            <!-- 提示卡片 -->
            <div v-else-if="c.type === 'note'" class="note">{{ c.text }}</div>
          </template>
        </div>
        <div v-if="message.role === 'assistant' && message.content && !message.streaming" class="msg-actions">
          <button @click="copy"><Icon name="copy" :size="13" /> 复制</button>
        </div>
      </div>
    </template>
  </div>
</template>
