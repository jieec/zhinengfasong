<script setup>
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import TopNav from '../components/TopNav.vue';
import { api } from '../api/http';

const route = useRoute();
const router = useRouter();
const lawyer = ref(null);
const error = ref('');
onMounted(async () => {
  try { const r = await api.get('/lawyers/' + route.params.id); lawyer.value = r.lawyer; }
  catch (e) { error.value = e.message || '律师不存在'; }
});
</script>

<template>
  <div class="shell">
    <div class="main-wrap">
      <TopNav />
      <div class="page"><div class="page-inner">
        <router-link to="/consult-lawyer" style="font-size: 12.5px; color: #7a8896">← 返回律师列表</router-link>
        <div v-if="error" class="panel" style="margin-top: 16px"><div class="empty">{{ error }}</div></div>
        <div v-else-if="!lawyer" class="panel" style="margin-top: 16px"><div class="empty">加载中…</div></div>
        <div v-else class="panel panel-pad" style="margin-top: 16px">
          <div style="display: flex; gap: 14px; align-items: center">
            <div class="lawyer-avatar">{{ lawyer.name.slice(0, 1) }}</div>
            <div>
              <h1 style="margin: 0; font-size: 22px">{{ lawyer.name }} <span v-if="lawyer.verified" class="tag ok">执业证已核验</span></h1>
              <div style="color: #7a8896; margin-top: 4px">{{ lawyer.firm }} · {{ lawyer.region }} · 执业 {{ lawyer.years }} 年</div>
            </div>
          </div>
          <div class="tags" style="margin: 14px 0"><span v-for="s in lawyer.specialties" :key="s" class="tag ok">{{ s }}</span></div>
          <p style="line-height: 1.8">{{ lawyer.bio }}</p>
          <div style="margin-top: 12px">咨询费用：¥{{ lawyer.price }} / 30 分钟</div>
          <button class="btn primary" style="margin-top: 16px" @click="router.push('/consult-lawyer')">返回并预约</button>
        </div>
      </div></div>
    </div>
  </div>
</template>
