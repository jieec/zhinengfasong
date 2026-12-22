<script setup>
import { onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { api } from '../api/http';
import { renderMd, fmtTime } from '../utils/md';

const route = useRoute();
const share = ref(null);
const error = ref('');
onMounted(async () => {
  try {
    const r = await api.get('/shares/' + route.params.id);
    share.value = r.share;
  } catch (e) { error.value = e.message || '分享不存在'; }
});
</script>

<template>
  <div style="min-height: 100vh; background: linear-gradient(180deg, #f2fbf9, #fff 240px); padding: 40px 20px">
    <div style="max-width: 820px; margin: 0 auto">
      <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 18px">
        <img src="/brand/favicon.svg" style="width: 30px; height: 30px; border-radius: 8px" alt="智数" />
        <div><div style="font-weight: 700; color: #16211f">智数 AI 律师 · 对话分享</div><div style="font-size: 12px; color: #8a97a5">只读快照</div></div>
      </div>
      <div v-if="error" class="panel"><div class="empty">{{ error }}</div></div>
      <div v-else-if="!share" class="panel"><div class="empty">加载中…</div></div>
      <template v-else>
        <h1 style="font-size: 22px; font-weight: 800; margin: 0 0 16px">{{ share.title }}</h1>
        <div v-for="(m, i) in (share.payload.messages || [])" :key="i" class="panel panel-pad" style="margin-bottom: 12px">
          <div style="font-size: 12px; color: #8a97a5; margin-bottom: 6px">{{ m.role === 'user' ? '用户' : '智数 AI 律师' }} · {{ fmtTime(m.createdAt) }}</div>
          <div v-if="m.role === 'user'" style="white-space: pre-wrap; font-size: 14px">{{ m.content }}</div>
          <div v-else class="md" v-html="renderMd(m.content)"></div>
        </div>
        <div v-if="share.expiresAt" style="text-align: center; font-size: 12px; color: #9aa7b4; margin-top: 8px">本分享有效至 {{ fmtTime(share.expiresAt) }}</div>
        <div style="text-align: center; font-size: 12px; color: #9aa7b4; margin-top: 24px">内容由 AI 生成，仅供参考，不构成正式法律意见 · 智数 AI 律师</div>
      </template>
    </div>
  </div>
</template>
