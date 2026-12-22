<script setup>
import { useRouter, useRoute } from 'vue-router';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';
import Icon from './Icon.vue';

const router = useRouter();
const route = useRoute();
const chat = useChatStore();
const user = useUserStore();
const ui = useUiStore();

async function newChat() {
  chat.reset();
  chat.sidebarOpen = true;
  if (route.fullPath !== '/chat') router.push('/chat');
}
async function openConv(id) {
  if (route.params.id === id) return;
  await router.push('/chat/' + id);
}
async function rename(id, title) {
  const t = window.prompt('重命名会话', title || '');
  if (t == null) return;
  const v = String(t).trim();
  if (!v) return;
  try { await chat.renameConversation(id, v); } catch (e) { ui.toast(e.message, 'err'); }
}
async function remove(id) {
  if (!window.confirm('确定删除该会话及全部消息吗？')) return;
  try { await chat.deleteConversation(id); if (route.params.id === id) router.push('/chat'); } catch (e) { ui.toast(e.message, 'err'); }
}
</script>

<template>
  <button v-if="chat.sidebarOpen" class="sidebar-backdrop" aria-label="关闭历史" @click="chat.sidebarOpen = false"></button>
  <aside class="sidebar" :inert="!chat.sidebarOpen" :class="{ collapsed: !chat.sidebarOpen }">
    <div class="side-head">
      <router-link to="/chat" class="side-logo">
        <img src="/brand/favicon.svg" alt="智数" /> 智数
      </router-link>
      <button class="side-collapse" title="收起侧栏" @click="chat.sidebarOpen = false"><Icon name="collapse" :size="17" /></button>
    </div>
    <div class="side-row">
      <span class="label">历史记录</span>
      <button class="new-chat-btn" @click="newChat"><Icon name="plus" :size="12" /> 新建对话</button>
    </div>
    <div class="side-search">
      <Icon name="search" :size="17" />
      <input v-model="chat.search" placeholder="搜索历史会话" @input="chat.loadConversations()" />
    </div>
    <div class="conv-list">
      <template v-if="chat.conversations.length">
        <div v-for="c in chat.conversations" :key="c.id" class="conv-item"
             :class="{ active: route.name === 'chat' && route.params.id === c.id }" @click="openConv(c.id)">
          <Icon name="message" :size="14" />
          <span class="t">{{ c.title || '新对话' }}</span>
          <span class="ops" @click.stop>
            <button title="重命名" @click="rename(c.id, c.title)"><Icon name="edit" :size="13" /></button>
            <button title="删除" @click="remove(c.id)"><Icon name="trash" :size="13" /></button>
          </span>
        </div>
      </template>
      <div v-else class="side-empty"><span><Icon name="message" :size="30" /></span><strong>{{ chat.search ? '没有找到相关对话' : '还没有历史记录' }}</strong>{{ chat.search ? '换个关键词试试' : '新建对话后，可以在这里继续交流' }}</div>
    </div>
    <div class="side-foot">
      <router-link to="/knowledge"><Icon name="book" :size="15" /> 知识库</router-link>
      <router-link to="/cases"><Icon name="briefcase" :size="15" /> 案件文书</router-link>
      <router-link to="/tools"><Icon name="file" :size="15" /> 法律工具</router-link>
      <router-link to="/growth"><Icon name="crown" :size="15" /> 成长中心</router-link>
      <router-link to="/skill"><Icon name="sparkle" :size="15" /> 技能包</router-link>
    </div>
  </aside>
</template>
