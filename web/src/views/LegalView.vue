<script setup>
import { onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import PageLayout from '../components/PageLayout.vue';
import { api } from '../api/http';

const route = useRoute();
const page = ref({ title: '协议', content: '' });
async function load() {
  try { page.value = await api.get('/legal/' + (route.params.kind || 'terms')); }
  catch (_) { page.value = { title: '协议', content: '页面暂不可用' }; }
}
onMounted(load);
watch(() => route.params.kind, load);
</script>

<template>
  <PageLayout :title="page.title" subtitle="请仔细阅读后使用本服务">
    <div class="panel panel-pad" style="white-space: pre-wrap; line-height: 1.9; font-size: 14px">{{ page.content }}</div>
    <div style="margin-top: 12px; display: flex; gap: 12px; font-size: 13px">
      <router-link to="/legal/terms">用户协议</router-link>
      <router-link to="/legal/privacy">隐私政策</router-link>
      <router-link to="/legal/service">服务协议</router-link>
    </div>
  </PageLayout>
</template>
