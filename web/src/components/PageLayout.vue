<script setup>
import TopNav from '../components/TopNav.vue';
defineProps({ title: String, subtitle: String });
</script>

<template>
  <div class="shell">
    <div class="main-wrap">
      <TopNav />
      <div class="page">
        <div class="page-inner">
          <div class="page-head">
            <div>
              <router-link to="/chat" style="font-size: 12.5px; color: #7a8896">← 返回对话</router-link>
              <h1>{{ title }}</h1>
              <p v-if="subtitle">{{ subtitle }}</p>
            </div>
            <div><slot name="actions" /></div>
          </div>
          <slot />
        </div>
      </div>
    </div>
  </div>
</template>
