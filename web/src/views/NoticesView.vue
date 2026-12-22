<script setup>
import { onMounted, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import { api } from '../api/http';
import { useUiStore } from '../stores/ui';
import { useUserStore } from '../stores/user';
import { fmtTime } from '../utils/md';

const ui = useUiStore();
const user = useUserStore();
const notices = ref([]);
async function load() {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; }
  try { const r = await api.get('/notices'); notices.value = r.notices || []; }
  catch (e) { ui.toast(e.message, 'err'); }
}
async function mark(n) {
  try { await api.post('/notices/' + n.id + '/read'); n.read = true; } catch (e) { ui.toast(e.message, 'err'); }
}
onMounted(load);
</script>

<template>
  <PageLayout title="站内通知" subtitle="专家审核、分享与反馈回执会出现在这里">
    <div class="panel">
      <div v-if="!notices.length" class="empty">暂无通知</div>
      <div v-for="n in notices" :key="n.id" class="list-row">
        <div class="grow">
          <div class="name">{{ n.title }} <span v-if="!n.read" class="tag warn">未读</span></div>
          <div style="font-size: 12.5px; color: #7a8896">{{ n.body }} · {{ fmtTime(n.createdAt) }}</div>
        </div>
        <button v-if="!n.read" class="btn ghost sm" @click="mark(n)">标为已读</button>
      </div>
    </div>
  </PageLayout>
</template>
