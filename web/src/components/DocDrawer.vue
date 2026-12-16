<script setup>
import { computed } from 'vue';
import { useUiStore } from '../stores/ui';
import { renderMd, fmtTime } from '../utils/md';
import Icon from './Icon.vue';

const ui = useUiStore();
const html = computed(() => (ui.doc ? renderMd(ui.doc.content) : ''));
</script>

<template>
  <div v-if="ui.doc" class="drawer-mask" @click.self="ui.closeDoc()">
    <div class="drawer">
      <div class="drawer-head">
        <div>
          <h3>{{ ui.doc.title }}</h3>
          <div style="font-size: 11.5px; color: #8a97a5; margin-top: 2px">{{ ui.doc.docType }} · {{ fmtTime(ui.doc.createdAt) }}</div>
        </div>
        <button class="icon-btn" @click="ui.closeDoc()"><Icon name="close" :size="18" /></button>
      </div>
      <div class="drawer-body">
        <div class="doc-paper">
          <div v-if="ui.doc.sealed" class="sealed-stamp">合作律所<br />电子印章</div>
          <div class="md" v-html="html"></div>
        </div>
      </div>
      <div class="drawer-foot">
        <button class="btn ghost" @click="ui.closeDoc()">关闭</button>
        <button class="btn primary" @click="ui.downloadDoc(ui.doc.id, ui.doc.title)"><Icon name="download" :size="14" /> 下载 Word</button>
      </div>
    </div>
  </div>
</template>
