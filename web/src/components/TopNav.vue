<script setup>
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useUserStore } from '../stores/user';
import { useChatStore } from '../stores/chat';
import Icon from './Icon.vue';

import RecruitModal from './RecruitModal.vue';

const recruiting = ref(false);
const route = useRoute();
const router = useRouter();
const user = useUserStore();
const chat = useChatStore();
const menuOpen = ref(false);

const isConsult = computed(() => String(route.path).startsWith('/consult-lawyer'));
const collapseVisible = computed(() => route.name === 'chat' && !chat.sidebarOpen);

function goChatMode() {
  if (isConsult.value) router.push('/chat');
}
function goConsult() {
  if (!isConsult.value) router.push('/consult-lawyer');
}
function onUserClick() {
  if (!user.user) { user.requireLogin(); return; }
  menuOpen.value = !menuOpen.value;
}
async function logout() {
  menuOpen.value = false;
  await user.logout();
  chat.reset();
  router.push('/chat');
}
</script>

<template>
  <header class="topbar">
    <div class="left">
      <button v-if="collapseVisible" class="icon-btn" title="展开/收起侧栏" @click="chat.sidebarOpen = !chat.sidebarOpen">
        <Icon name="collapse" :size="21" />
      </button>
      <div class="mode-switch" aria-label="服务方式">
        <button :class="{ on: !isConsult }" @click="goChatMode"><Icon name="sparkle" :size="15" /> 智数AI律师</button>
        <button :class="{ on: isConsult }" @click="goConsult"><Icon name="scale" :size="15" /> 咨询真人律师</button>
      </div>
    </div>
    <div class="right">
      <router-link v-if="isConsult" to="/consult-lawyer/history" class="top-btn outline"><Icon name="clock" :size="14" /> 我的咨询</router-link>
      <router-link to="/tools" class="top-link">法律工具</router-link>
      <router-link v-if="user.user" to="/notices" class="top-link">通知</router-link>
      <button class="top-link recruit-link" title="律师招募" aria-haspopup="dialog" @click="recruiting = true"><Icon name="briefcase" :size="16" /><span>律师招募</span></button>
      <template v-if="user.user">
        <div style="position: relative">
          <button class="user-chip" @click="onUserClick">
            <span class="av">{{ (user.user.name || user.user.phone || '用').slice(-2) }}</span>
            <span class="nm">{{ user.user.name || ('用户' + user.user.phone.slice(-4)) }}</span>
            <Icon name="down" :size="13" />
          </button>
          <div v-if="menuOpen" class="user-menu" @mouseleave="menuOpen = false">
            <router-link to="/profile" @click="menuOpen = false"><Icon name="user" :size="14" /> 个人中心</router-link>
            <router-link to="/growth" @click="menuOpen = false"><Icon name="crown" :size="14" /> 成长中心</router-link>
            <router-link to="/settings" @click="menuOpen = false"><Icon name="settings" :size="14" /> 设置</router-link>
            <button @click="logout"><Icon name="logout" :size="14" /> 退出登录</button>
          </div>
        </div>
      </template>
      <button v-else class="top-btn" @click="user.requireLogin()">登录</button>
    </div>
  </header>
  <RecruitModal v-if="recruiting" @close="recruiting = false" />
</template>

<style scoped>
.user-menu {
  position: absolute; right: 0; top: 42px; width: 150px; background: #fff; border: 1px solid #e9f2f0; border-radius: 12px;
  box-shadow: 0 12px 30px rgba(15, 60, 55, .12); padding: 6px; z-index: 50;
}
.user-menu a, .user-menu button {
  display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 10px; border-radius: 8px; font-size: 13px; color: #2b3440; text-align: left;
}
.user-menu a:hover, .user-menu button:hover { background: #f2fbf9; color: #0a8c83; }
</style>
