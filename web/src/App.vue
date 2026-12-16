<script setup>
import { useUiStore } from './stores/ui';
import LoginModal from './components/LoginModal.vue';
import DocDrawer from './components/DocDrawer.vue';
import PayModal from './components/PayModal.vue';

const ui = useUiStore();
</script>

<template>
  <router-view />
  <LoginModal />
  <DocDrawer />
  <PayModal />
  <div class="toast-wrap">
    <div v-for="t in ui.toasts" :key="t.id" class="toast" :class="t.type">{{ t.msg }}</div>
  </div>
</template>
