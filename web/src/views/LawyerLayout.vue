<script setup>
import { onMounted, reactive, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';
import { fmtTime } from '../utils/md';

const user = useUserStore();
const ui = useUiStore();
const tab = ref('leads');
const leads = ref([]);
const loading = ref(true);
const saving = ref(false);
const profile = reactive({ name: '', firm: '', licenseNo: '', years: 0, region: '北京', specialties: [], bio: '', price: 199 });
const regions = ['北京', '上海', '深圳', '杭州', '成都'];
const specs = ['合同纠纷', '债权债务', '劳动争议', '婚姻家事', '公司法务', '交通事故', '知识产权', '房产纠纷'];
const ST = { pending_pay: '待支付', confirmed: '待跟进', done: '已完成', cancelled: '已取消' };

async function load() {
  if (!user.user) return;
  loading.value = true;
  try {
    const [l, p] = await Promise.all([api.get('/lawyer/leads'), api.get('/lawyer/profile')]);
    leads.value = l.leads || [];
    Object.assign(profile, p || {});
  } catch (e) { ui.toast(e.message, 'err'); } finally { loading.value = false; }
}
onMounted(async () => {
  if (!user.user) { const ok = await user.requireLogin(); if (ok) { await user.refresh(); load(); } return; }
  load();
});
function toggleSpec(s) {
  const i = profile.specialties.indexOf(s);
  if (i >= 0) profile.specialties.splice(i, 1); else profile.specialties.push(s);
}
async function save() {
  saving.value = true;
  try { await api.put('/lawyer/profile', { ...profile }); ui.toast('律师资料已保存', 'ok'); } catch (e) { ui.toast(e.message, 'err'); } finally { saving.value = false; }
}
</script>

<template>
  <PageLayout title="律师端" subtitle="线索中心、聊天记录与律师个人资料（演示）">
    <template #actions>
      <div class="seg">
        <button :class="{ on: tab === 'leads' }" @click="tab = 'leads'">线索中心</button>
        <button :class="{ on: tab === 'profile' }" @click="tab = 'profile'">我的资料</button>
      </div>
    </template>

    <div v-if="!user.user" class="panel"><div class="empty">登录后继续使用<br /><button class="btn primary" style="margin-top: 12px" @click="user.requireLogin().then((ok) => ok && (user.refresh(), load()))">登录</button></div></div>
    <template v-else>
      <template v-if="tab === 'leads'">
        <div class="stats-grid">
          <div class="stat"><div class="n">{{ leads.length }}</div><div class="l">线索总数</div></div>
          <div class="stat"><div class="n">{{ leads.filter((l) => l.status === 'confirmed').length }}</div><div class="l">待跟进线索</div></div>
          <div class="stat"><div class="n">98%</div><div class="l">执业证照核验率</div></div>
          <div class="stat"><div class="n">1 个工作日</div><div class="l">专家审核 SLA</div></div>
        </div>
        <div class="panel" style="overflow: hidden">
          <div class="panel-pad" style="border-bottom: 1px solid #f2f6f5; font-weight: 600">最新线索</div>
          <div v-if="loading" class="empty">加载中…</div>
          <div v-else-if="!leads.length" class="empty">暂无线索。用户在前台预约律师后，线索会出现在这里。</div>
          <table v-else class="data">
            <thead><tr><th>用户</th><th>咨询问题</th><th>预约律师</th><th>时长</th><th>状态</th><th>时间</th></tr></thead>
            <tbody>
              <tr v-for="l in leads" :key="l.id">
                <td>{{ l.userPhone || '—' }}</td>
                <td style="max-width: 360px">{{ l.question }}</td>
                <td>{{ l.lawyerName || '—' }}</td>
                <td>{{ l.minutes }} 分钟</td>
                <td><span class="tag" :class="l.status === 'confirmed' ? 'ok' : ''">{{ ST[l.status] || l.status }}</span></td>
                <td>{{ fmtTime(l.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <template v-else>
        <div class="panel panel-pad" style="max-width: 760px">
          <div class="grid2">
            <div class="form-row"><label>姓名</label><input v-model="profile.name" placeholder="律师姓名" /></div>
            <div class="form-row"><label>执业律所</label><input v-model="profile.firm" placeholder="如：北京某某律师事务所" /></div>
            <div class="form-row"><label>执业证号</label><input v-model="profile.licenseNo" placeholder="17 位执业证号" /></div>
            <div class="form-row"><label>执业年限</label><input v-model.number="profile.years" type="number" min="0" /></div>
            <div class="form-row"><label>所在地区</label><select v-model="profile.region"><option v-for="r in regions" :key="r">{{ r }}</option></select></div>
            <div class="form-row"><label>咨询价格（元 / 30 分钟）</label><input v-model.number="profile.price" type="number" min="0" /></div>
          </div>
          <div class="form-row">
            <label>专业特长</label>
            <div class="ms-row">
              <span v-for="s in specs" :key="s" class="ms-chip" :class="{ on: profile.specialties.includes(s) }" @click="toggleSpec(s)">{{ s }}</span>
            </div>
          </div>
          <div class="form-row"><label>个人简介</label><textarea v-model="profile.bio" placeholder="介绍执业经历、擅长领域与服务特色"></textarea></div>
          <button class="btn grad" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存律师资料' }}</button>
        </div>
      </template>
    </template>
  </PageLayout>
</template>
