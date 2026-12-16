<script setup>
import { onMounted, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';

const user = useUserStore();
const ui = useUiStore();
const profile = ref(null);
const rules = ref([]);
const levels = ref([]);
const signing = ref(false);

async function load() {
  if (!user.user) { user.requireLogin(); return; }
  try {
    const [p, r, l] = await Promise.all([api.get('/growth/profile'), api.get('/growth/rules'), api.get('/growth/levels')]);
    profile.value = p; rules.value = r.rules || []; levels.value = l.levels || [];
  } catch (e) { ui.toast(e.message, 'err'); }
}
onMounted(load);

async function signin() {
  if (signing.value) return;
  signing.value = true;
  try {
    const r = await api.post('/growth/signin');
    ui.toast(`签到成功，获得 ${r.gained} 律豆`, 'ok');
    await load();
  } catch (e) { ui.toast(e.message, 'err'); } finally { signing.value = false; }
}
function copyInvite() {
  if (!profile.value) return;
  navigator.clipboard && navigator.clipboard.writeText(profile.value.inviteCode).then(() => ui.toast('邀请码已复制', 'ok')).catch(() => {});
}
</script>

<template>
  <PageLayout title="成长中心" subtitle="签到、做任务赚律豆，提升等级解锁更多 AI 法律能力">
    <template #actions>
      <router-link to="/redeem" class="btn outline"><Icon name="gift" :size="14" /> 兑换码</router-link>
    </template>

    <div v-if="!user.user" class="panel">
      <div class="empty">登录后即可签到、做任务赚律豆<br /><button class="btn primary" style="margin-top: 14px" @click="user.requireLogin().then(load)">登录</button></div>
    </div>
    <template v-else-if="profile">
      <div class="growth-hero">
        <div>
          <div style="font-size: 12.5px; color: #5b6b7a">我的律豆</div>
          <div class="beans">{{ profile.beans }}</div>
          <div style="font-size: 12.5px; color: #5b6b7a; margin-top: 4px">当前等级：Lv.{{ profile.level }} {{ profile.levelName }}</div>
        </div>
        <div style="flex: 1; max-width: 420px; padding: 0 26px">
          <div style="display: flex; justify-content: space-between; font-size: 12px; color: #5b6b7a">
            <span>Lv.{{ profile.level }} {{ profile.levelName }}</span>
            <span v-if="profile.nextLevel">Lv.{{ profile.nextLevel }} {{ profile.nextLevelName }}（{{ profile.nextMin }} 律豆）</span>
            <span v-else>已满级</span>
          </div>
          <div class="progress"><i :style="{ width: profile.progress + '%' }"></i></div>
          <div style="font-size: 11.5px; color: #8a97a5; margin-top: 6px">当前权益：{{ (profile.perks || []).join(' · ') }}</div>
        </div>
        <button class="btn grad lg" :disabled="profile.signinToday || signing" @click="signin">
          {{ profile.signinToday ? '今日已签到' : (signing ? '签到中…' : '每日签到 +10 律豆') }}
        </button>
      </div>

      <div style="display: grid; grid-template-columns: 1.3fr 1fr; gap: 16px">
        <div class="panel panel-pad">
          <div style="font-weight: 700; margin-bottom: 10px">成长任务</div>
          <div v-for="r in rules" :key="r.key" class="switch-row">
            <div><div class="t">{{ r.title }}</div><div class="s">{{ r.desc }}</div></div>
            <span class="tag ok" v-if="r.beans">+{{ r.beans }} 律豆</span>
          </div>
        </div>
        <div>
          <div class="panel panel-pad" style="margin-bottom: 14px">
            <div style="font-weight: 700; margin-bottom: 8px">邀请好友</div>
            <div style="display: flex; align-items: center; gap: 8px">
              <div style="flex: 1; height: 36px; border: 1px dashed #9fe6df; border-radius: 9px; display: flex; align-items: center; justify-content: center; font-family: monospace; font-size: 14px; color: #0a8c83; background: #f4fcfb">{{ profile.inviteCode }}</div>
              <button class="btn outline" @click="copyInvite">复制</button>
            </div>
            <div style="font-size: 12px; color: #8a97a5; margin-top: 8px">已邀请 {{ profile.inviteCount }} 人，每成功邀请 1 位好友注册并完成首次对话，获得 50 律豆。</div>
          </div>
          <div class="panel panel-pad">
            <div style="font-weight: 700; margin-bottom: 8px">等级权益</div>
            <div v-for="l in levels" :key="l.level" class="switch-row">
              <div><div class="t">Lv.{{ l.level }} {{ l.name }}</div><div class="s">{{ l.perks.join(' · ') }}</div></div>
              <span class="tag" :class="profile.level >= l.level ? 'ok' : ''">{{ l.min }} 律豆</span>
            </div>
          </div>
        </div>
      </div>
    </template>
    <div v-else class="panel"><div class="empty">加载中…</div></div>
  </PageLayout>
</template>
