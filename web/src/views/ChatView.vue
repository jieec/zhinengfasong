<script setup>
import { replays } from '../data/replays';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { api } from '../api/http';
import TopNav from '../components/TopNav.vue';
import SideBar from '../components/SideBar.vue';
import Composer from '../components/Composer.vue';
import MessageItem from '../components/MessageItem.vue';
import Icon from '../components/Icon.vue';

const route = useRoute();
const router = useRouter();
const chat = useChatStore();
const user = useUserStore();

const banners = ref([]);
const bannerIdx = ref(0);
const activeScene = ref('推荐');
let bannerTimer = null;
const paused = ref(false);
const stopped = ref(false);
const sceneIcons = ['sparkle', 'wallet', 'briefcase', 'file', 'scale', 'heart'];
// 仅替换轮播展示文案，继续使用原有的提问和页面跳转入口。
const bannerCopy = {
  bn_guide: { title: '开启你的智数之旅', subtitle: '新手指南 · 了解成长任务与权益', cta: '进入成长中心', symbol: 'gift', link: '/growth' },
  bn_contract: { title: '落笔之前，读懂合同', subtitle: '查看风险条款和修改建议', cta: '体验合同审查', symbol: 'file' },
  bn_collect: { title: '把欠款的来龙去脉理清', subtitle: '从凭证核对到拟写催款函', cta: '体验智能催款', symbol: 'wallet' },
};
const slide = computed(() => {
  const item = banners.value[bannerIdx.value];
  return { symbol: 'book', ...item, ...bannerCopy[item?.id] };
});
onUnmounted(() => clearInterval(bannerTimer));


const SCENES = ['推荐', '欠款追缴', '劳动用工', '合同文书', '法律咨询', '婚姻家事'];
const cards = computed(() => replays.filter(item =>
  activeScene.value === '推荐' ? item.featured : item.scene === activeScene.value
));
const isHome = computed(() => !route.params.id && !chat.messages.length);
const scrollEl = ref(null);

async function loadHome() {
  try { const r = await api.get('/carousel_banners/home'); banners.value = r.banners || []; } catch (_) { banners.value = []; }
  clearInterval(bannerTimer);
  bannerTimer = setInterval(() => { if (!paused.value && !stopped.value && banners.value.length) bannerIdx.value = (bannerIdx.value + 1) % banners.value.length; }, 4500);
}
function onBanner(b) {
  if (b.prompt) return startPrompt(b.prompt);
  if (b.link) router.push(b.link);
}
async function startPrompt(p) {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; }
  if (isHome.value && !chat.current) {
    // 先切到会话视图，再发送
    await chat.sendMessage(p);
    if (chat.current) router.replace('/chat/' + chat.current.id);
  } else {
    await chat.sendMessage(p);
  }
}
async function scrollBottom() {
  await nextTick();
  const el = scrollEl.value;
  if (el) el.scrollTop = el.scrollHeight;
}
watch(() => [chat.messages.length, chat.messages.length ? chat.messages[chat.messages.length - 1].content.length : 0, chat.messages.length ? (chat.messages[chat.messages.length - 1].meta.cards || []).length : 0], () => scrollBottom());

watch(() => route.params.id, async (id) => {
  if (id) {
    if (chat.current && chat.current.id === id) return;
    try { await chat.openConversation(id); scrollBottom(); } catch (e) { router.replace('/chat'); }
  } else if (!chat.streaming) {
    chat.reset();
  }
}, { immediate: true });

// 首页直接发送后，自动把会话 id 同步到地址栏
watch(() => chat.current && chat.current.id, (id) => {
  if (id && route.params.id !== id) router.replace('/chat/' + id);
});

onMounted(async () => {
  loadHome();
  if (user.user) chat.loadConversations();
});
</script>

<template>
  <div class="shell workspace" :class="{ welcome: isHome }">
    <SideBar />
    <div class="main-wrap">
      <TopNav />
      <!-- 首页 -->
      <div v-if="isHome" class="home-area">
        <div class="home-inner">
          <div class="hero-row">
            <h1 class="hero-title">
              你好，我是<span class="grad">智数</span><Icon name="sparkle" :size="31" />
              <span class="hero-sub">今天想解决什么法律问题？</span>
            </h1>
            <div v-if="banners.length" class="banner-wrap" aria-label="功能轮播" aria-roledescription="轮播">
              <button class="banner" :key="slide.id" :class="slide.id"
                @click="onBanner(slide)" @mouseenter="paused = true" @mouseleave="paused = false">
                <span class="banner-copy">
                  <span class="bt">{{ slide.title }}</span>
                  <span class="bs">{{ slide.subtitle }}</span>
                  <span class="go">{{ slide.cta }} <Icon name="right" :size="14" /></span>
                </span>
                <span class="banner-art" aria-hidden="true"><Icon :name="slide.symbol" :size="32" /></span>
              </button>
              <div class="dots">
                <button v-for="(b, i) in banners" :key="b.id" :class="{ on: i === bannerIdx }" :aria-label="'切换到第' + (i + 1) + '张'"
                  :aria-pressed="i === bannerIdx" @click="bannerIdx = i"></button>
                <button class="pause" :aria-label="stopped ? '继续轮播' : '暂停轮播'" @click="stopped = !stopped">
                  <Icon :name="stopped ? 'play' : 'pause'" :size="12" />
                </button>
              </div>
            </div>
            <div v-else class="banner-wrap skeleton" aria-label="正在载入功能介绍"></div>
          </div>
          <img class="home-mascot" src="../assets/reader.svg" alt="" />
          <div class="cap-grid">
            <button v-for="c in cards" :key="c.id" class="cap-card" @click="router.push({ name: 'replay', params: { id: c.id } })">
              <span class="cap-icon"><Icon :name="c.icon" :size="27" /></span>
              <span class="cap-copy"><strong>{{ c.title }}</strong><span>{{ c.desc }}</span></span>
              <Icon class="cap-next" name="chevron" :size="16" />
            </button>
          </div>
          <nav class="scene-row" aria-label="常用法律问题">
            <button v-for="(s, i) in SCENES" :key="s" class="chip" :class="{ on: activeScene === s }"
              :aria-pressed="activeScene === s" @click="activeScene = s">
              <Icon :name="sceneIcons[i]" :size="17" />{{ s }}
            </button>
          </nav>
        </div>
      </div>

      <!-- 对话 -->
      <div v-else ref="scrollEl" class="chat-area">
        <div class="chat-inner">
          <div v-if="!chat.messages.length" class="skeleton thread-skeleton" aria-label="正在载入对话"></div>
          <MessageItem v-for="m in chat.messages" :key="m.id" :message="m" />
        </div>
      </div>

      <div class="composer-zone" :class="{ floating: isHome }">
        <Composer />
        <div v-if="isHome" class="home-foot">
          内容由 AI 生成，请仔细甄别 · <router-link to="/legal/terms">用户协议</router-link> | <router-link to="/legal/privacy">隐私政策</router-link> | 由智数科技提供技术支持
        </div>
      </div>
    </div>
  </div>
</template>

<style src="../styles/workspace.css"></style>
