<script setup>
import { ref, nextTick, watch } from 'vue';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';
import { api, uploadAttachment } from '../api/http';
import Icon from './Icon.vue';

const props = defineProps({ placeholder: { type: String, default: '说说遇到的法律问题，或上传相关材料…' }, compact: { type: Boolean, default: false } });
const chat = useChatStore();
const user = useUserStore();
const ui = useUiStore();
const ta = ref(null);
const fileInput = ref(null);
const uploading = ref(false);
const kbOpen = ref(false);
const kbItems = ref([]);
const optimizing = ref(false);

watch(() => chat.draft, () => nextTick(autosize));

function autosize() {
  const el = ta.value; if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.min(160, Math.max(52, el.scrollHeight)) + 'px';
}
async function send() {
  if (chat.streaming) return;
  if (!user.user) { await user.requireLogin(); if (!user.user) return; }
  const text = chat.draft.trim();
  if (!text && !chat.pendingFiles.length && !chat.pendingKb.length) return;
  chat.draft = '';
  await chat.sendMessage(text);
  await nextTick(autosize);
}
function onKey(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
}
function pickFile() {
  if (!user.user) { user.requireLogin(); return; }
  fileInput.value && fileInput.value.click();
}
async function onFiles(e) {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  for (const f of files) {
    uploading.value = true;
    try {
      const file = await uploadAttachment(f);
      chat.pendingFiles.push(file);
      ui.toast(`${f.name} 上传成功`, 'ok');
    } catch (err) { ui.toast(err.message || '上传失败', 'err'); } finally { uploading.value = false; }
  }
}
function removePending(id) { chat.pendingFiles = chat.pendingFiles.filter((f) => f.id !== id); }
async function openKb() {
  if (!user.user) { user.requireLogin(); return; }
  kbOpen.value = !kbOpen.value;
  if (!kbOpen.value) return;
  try { const r = await api.get('/knowledge/files'); kbItems.value = r.items || []; }
  catch (e) { ui.toast(e.message, 'err'); kbItems.value = []; }
}
function pickKb(item) {
  if (!chat.pendingKb.some((k) => k.id === item.id)) chat.pendingKb.push({ id: item.id, name: item.name });
  kbOpen.value = false;
}
async function optimize() {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; }
  const text = chat.draft.trim();
  if (!text) return ui.toast('请先输入问题', 'err');
  optimizing.value = true;
  try { const r = await api.post('/tools/optimize', { text }); chat.draft = r.text || text; }
  catch (e) { ui.toast(e.message, 'err'); } finally { optimizing.value = false; }
}
</script>

<template>
  <div class="composer">
    <div v-if="chat.pendingFiles.length || chat.pendingKb.length" class="pending-row">
      <span v-for="f in chat.pendingFiles" :key="f.id" class="attach-chip">
        <Icon name="file" :size="12" /> {{ f.name }}
        <button @click="removePending(f.id)"><Icon name="close" :size="11" /></button>
      </span>
      <span v-for="k in chat.pendingKb" :key="k.id" class="attach-chip">
        <Icon name="book" :size="12" /> {{ k.name }}
        <button @click="chat.pendingKb = chat.pendingKb.filter((x) => x.id !== k.id)"><Icon name="close" :size="11" /></button>
      </span>
    </div>
    <textarea aria-label="输入法律问题" ref="ta" v-model="chat.draft" :placeholder="placeholder" rows="1" @input="autosize" @keydown="onKey" />
    <div class="composer-foot">
      <div class="composer-tools">
        <button class="round-btn" title="上传文件（支持 Word / Excel / PDF / 图片 / 文本）" :disabled="uploading" @click="pickFile">
          <Icon name="clip" :size="19" />
        </button>
        <button class="round-btn" title="引用知识库" @click="openKb"><Icon name="book" :size="16" /></button>
        <button class="think-toggle" :class="{ on: chat.deepThink }" title="深度思考：法律咨询与复杂条款启用推理模型（响应会稍慢）" @click="chat.deepThink = !chat.deepThink">
          <Icon name="sparkle" :size="17" />深度思考
        </button>
        <button class="think-toggle" :disabled="optimizing" title="把问题整理成更完整的提问" @click="optimize">{{ optimizing ? '优化中' : '优化提问' }}</button>
        <input ref="fileInput" type="file" multiple accept=".docx,.doc,.txt,.md,.pdf,.xlsx,.png,.jpg,.jpeg,.webp" style="display: none" @change="onFiles" />
        <div v-if="kbOpen" class="kb-pop">
          <div v-if="!kbItems.length" class="kb-empty">知识库暂无文件</div>
          <button v-for="k in kbItems" :key="k.id" class="kb-item" @click="pickKb(k)">{{ k.name }}</button>
        </div>
      </div>
      <div class="composer-tools">
        <button v-if="chat.streaming" class="round-btn stop" title="停止生成" @click="chat.stopStream()"><Icon name="stop" :size="16" /></button>
        <button v-else class="round-btn send" title="发送" :disabled="!chat.draft.trim() && !chat.pendingFiles.length && !chat.pendingKb.length" @click="send">
          <Icon name="up" :size="21" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pending-row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.composer-tools { position: relative; }
.kb-pop { position: absolute; left: 0; bottom: 42px; width: 240px; max-height: 220px; overflow: auto; background: #fff; border: 1px solid #e2ecea; border-radius: 10px; box-shadow: 0 10px 24px rgba(15,60,55,.12); padding: 6px; z-index: 20; }
.kb-item { display: block; width: 100%; text-align: left; padding: 7px 8px; border-radius: 7px; font-size: 12.5px; }
.kb-item:hover { background: #f2fbf9; }
.kb-empty { padding: 10px; font-size: 12px; color: #8a97a5; }
</style>
