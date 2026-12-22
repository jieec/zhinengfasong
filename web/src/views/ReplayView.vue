<script setup>
import { computed } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { findReplay } from '../data/replays';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { renderMd } from '../utils/md';
import Icon from '../components/Icon.vue';

const route = useRoute();
const router = useRouter();
const chat = useChatStore();
const user = useUserStore();
const item = computed(() => findReplay(route.params.id));

async function start() {
  chat.draft = item.value.entry;
  await router.push('/chat');
  if (!user.user) user.requireLogin();
}
</script>

<template>
  <main class="replay">
    <header><router-link to="/chat">‹ 返回首页</router-link><span>演示回放 · 虚构数据</span></header>
    <article v-if="item" :key="item.id">
      <h1><Icon :name="item.icon" :size="26" />{{ item.title }}</h1>
      <p class="ask">{{ item.question }}</p>
      <section>
        <h2><Icon name="sparkle" />智数 · 确认信息</h2>
        {{ item.clarify }}
      </section>
      <p class="ask">{{ item.reply }}</p>
      <div class="attachment"><Icon name="clip" />{{ item.attachment }}<span>模拟附件</span></div>
      <section>
        <h2>信息确认表 <span>演示已确认</span></h2>
        <dl>
          <div v-for="(value, label) in item.facts" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></div>
        </dl>
        <details><summary>分析摘要</summary>{{ item.summary }}</details>
      </section>
      <section>
        <h2>处理方案</h2>
        <div class="plans">
          <div v-for="(plan, i) in item.plans" :key="plan" :class="{ chosen: i === item.selected }">
            <b>{{ 'ABC'[i] }}</b>{{ plan }}<span v-if="i === item.selected">已选</span>
          </div>
        </div>
      </section>
      <section>
        <h2><Icon name="file" />{{ item.title }}报告</h2>
        <div class="md" v-html="renderMd(item.report)"></div>
        <small>AI 演示内容仅供参考，不构成法律意见。所有操作均为模拟。</small>
      </section>
    </article>
    <article v-else><h1>未找到这条演示</h1>请返回首页选择其他案例。</article>
    <footer v-if="item"><button @click="start">让智数处理同类任务</button></footer>
  </main>
</template>

<style scoped>
.replay { height: 100dvh; width: 100%; overflow: auto; background: var(--page-fill); font-size: var(--copy); line-height: var(--leading); }
header, article { width: min(800px, 92%); margin: auto; }
header, h1, h2, .attachment, .plans > div { display: flex; align-items: center; gap: 10px; }
header { padding: 24px 0 10px; justify-content: space-between; }
header a, summary, h2 svg { color: var(--brand-ink); }
article { padding-bottom: calc(110px + env(safe-area-inset-bottom)); }
h1, h2 { color: var(--title); font-size: 18px; margin: 0 0 12px; }
h1 { font-size: 26px; margin: 16px 0 24px; }
section, .attachment, .ask { margin: 14px 0; background: white; border-radius: 16px; box-shadow: var(--shadow); padding: 20px 24px; }
.ask, .attachment { width: fit-content; max-width: 90%; margin-left: auto; padding: 14px 18px; }
.ask { background: var(--bubble); border-bottom-right-radius: 4px; }
.attachment { overflow-wrap: anywhere; }
span { font-weight: 500; font-size: 13px; background: var(--brand-soft); color: var(--brand-ink); border-radius: 8px; padding: 3px 9px; white-space: nowrap; }
.attachment span, details { background: var(--bg-soft); color: var(--text-2); }
dl, .plans { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
dt, small { font-size: 14px; color: var(--muted); }
dd { margin: 2px 0; font-weight: 600; }
details { border-radius: 10px; padding: 10px 14px; }
summary { cursor: pointer; font-weight: 600; }
.plans { grid-template-columns: repeat(3, 1fr); }
.plans > div { padding: 12px; border-radius: 12px; border: 1px solid var(--line-2); font-size: 15px; }
.plans .chosen { border-color: var(--brand); background: var(--brand-softer); }
.chosen span, footer button { background: var(--brand); color: white; font-weight: bold; }
.chosen span { margin-left: auto; }
.md { font-size: inherit; }
footer { position: fixed; inset: auto 0 0; background: linear-gradient(transparent, #eaf7f7 32%); text-align: center; padding: 26px 0 calc(18px + env(safe-area-inset-bottom)); pointer-events: none; }
footer button { pointer-events: auto; width: min(360px, 90%); padding: 14px; border-radius: 26px; font-size: 16px; box-shadow: var(--shadow-lg); }
footer button:hover { background: var(--brand-deep); }
@media (max-width: 750px) {
  .replay { font-size: 15px; }
  .plans { grid-template-columns: 1fr; }
  section, .attachment { padding: 14px; }
  .attachment { max-width: 100%; }
}
</style>
