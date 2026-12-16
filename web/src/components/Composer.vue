<script setup>
import { ref, nextTick, watch } from 'vue';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';
import { api } from '../api/http';
import Icon from './Icon.vue';

const props = defineProps({ placeholder: { type: String, default: '输入法律问题，AI责任险全程守护' }, compact: { type: Boolean, default: false } });
const chat = useChatStore();
const user = useUserStore();
const ui = useUiStore();
const ta = ref(null);
const fileInput = ref(null);
const uploading = ref(false);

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
    if (f.size > 20 * 1024 * 1024) { ui.toast(`${f.name} 超过 20MB 限制`, 'err'); continue; }
    uploading.value = true;
    try {
      const b64 = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
        fr.onerror = reject; fr.readAsDataURL(f);
      });
      const { file } = await api.post('/files', { name: f.name, mime: f.type || '', dataBase64: b64 });
      chat.pendingFiles.push(file);
      ui.toast(`${f.name} 上传成功`, 'ok');
    } catch (err) { ui.toast(err.message || '上传失败', 'err'); } finally { uploading.value = false; }
  }
}
function removePending(id) { chat.pendingFiles = chat.pendingFiles.filter((f) => f.id !== id); }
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
    <textarea ref="ta" v-model="chat.draft" :placeholder="placeholder" rows="1" @input="autosize" @keydown="onKey" />
    <div class="composer-foot">
      <div class="composer-tools">
        <button class="round-btn" title="上传文件（支持 .docx / .txt / .md / .pdf）" :disabled="uploading" @click="pickFile">
          <Icon name="plus" :size="18" />
        </button>
        <button class="think-toggle" :class="{ on: chat.deepThink }" title="深度思考：法律咨询与复杂条款启用推理模型（响应会稍慢）" @click="chat.deepThink = !chat.deepThink">
          <span class="tt-dot"></span>深度思考
        </button>
        <input ref="fileInput" type="file" multiple accept=".docx,.doc,.txt,.md,.pdf,.png,.jpg,.jpeg" style="display: none" @change="onFiles" />
      </div>
      <div class="composer-tools">
        <button v-if="chat.streaming" class="round-btn stop" title="停止生成" @click="chat.stopStream()"><Icon name="stop" :size="16" /></button>
        <button v-else class="round-btn send" title="发送" :disabled="!chat.draft.trim() && !chat.pendingFiles.length && !chat.pendingKb.length" @click="send">
          <Icon name="arrow" :size="17" />
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pending-row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
</style>
