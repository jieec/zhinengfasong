<script setup>
import { computed, onMounted, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUiStore } from '../stores/ui';
import { fmtTime } from '../utils/md';

const ui = useUiStore();
const folders = ref([]);
const items = ref([]);
const parentId = ref('');
const loading = ref(true);
const fileInput = ref(null);
const preview = ref(null);
const query = ref('');
const hits = ref([]);
let dragItem = null;

const flatFolders = computed(() => {
  const out = [];
  const walk = (nodes, depth) => nodes.forEach((n) => { out.push({ ...n, depth }); walk(n.children || [], depth + 1); });
  walk(folders.value, 0);
  return out;
});
const currentFolder = computed(() => flatFolders.value.find((f) => f.id === parentId.value));

async function load() {
  loading.value = true;
  try {
    const [t, l] = await Promise.all([api.get('/knowledge/tree'), api.get('/knowledge/items', { parentId: parentId.value || undefined })]);
    folders.value = t.folders || []; items.value = l.items || [];
  } catch (e) { ui.toast(e.message, 'err'); } finally { loading.value = false; }
}
onMounted(load);
async function openFolder(id) { parentId.value = id; await load(); }
async function newFolder() {
  const name = window.prompt('新建文件夹名称', '我的资料');
  if (!name) return;
  try { await api.post('/knowledge/folders', { name, parentId: parentId.value || null }); ui.toast('已创建', 'ok'); load(); } catch (e) { ui.toast(e.message, 'err'); }
}
function pick() { fileInput.value && fileInput.value.click(); }
async function onFiles(e) {
  const files = Array.from(e.target.files || []); e.target.value = '';
  for (const f of files) {
    try {
      const b64 = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = rej; fr.readAsDataURL(f); });
      await api.post('/knowledge/uploads', { name: f.name, mime: f.type || '', dataBase64: b64, parentId: parentId.value || null });
      ui.toast(`${f.name} 已上传`, 'ok');
    } catch (err) { ui.toast(err.message || '上传失败', 'err'); }
  }
  load();
}
async function rename(item) {
  const name = window.prompt('重命名', item.name); if (!name) return;
  try { await api.patch('/knowledge/items/' + item.id, { name }); load(); } catch (e) { ui.toast(e.message, 'err'); }
}
async function remove(item) {
  if (!window.confirm(`确定删除「${item.name}」吗？`)) return;
  try { await api.delete('/knowledge/items/' + item.id); load(); } catch (e) { ui.toast(e.message, 'err'); }
}
async function openItem(item) {
  if (item.kind === 'folder') return openFolder(item.id);
  try { const r = await api.get('/knowledge/items/' + item.id + '/content'); preview.value = r; } catch (e) { ui.toast(e.message, 'err'); }
}
async function search() {
  if (!query.value.trim()) { hits.value = []; return; }
  try { const r = await api.get('/knowledge/search', { q: query.value.trim() }); hits.value = r.hits || []; }
  catch (e) { ui.toast(e.message, 'err'); }
}
function dragStart(item) { dragItem = item; }
async function dropOn(folder) {
  if (!dragItem || dragItem.id === folder.id) return;
  try { await api.post('/knowledge/items/' + dragItem.id + '/move', { parentId: folder.id }); dragItem = null; load(); } catch (e) { ui.toast(e.message, 'err'); }
}
</script>

<template>
  <PageLayout title="知识库" subtitle="上传合同、制度、案例等资料，在对话中随时引用，支持检索溯源">
    <template #actions>
      <button class="btn outline" @click="newFolder"><Icon name="plus" :size="14" /> 新建文件夹</button>
      <button class="btn primary" style="margin-left: 8px" @click="pick"><Icon name="up" :size="14" /> 上传文件</button>
      <input ref="fileInput" type="file" multiple accept=".docx,.doc,.txt,.md,.pdf,.xlsx,.png,.jpg,.jpeg,.webp" style="display: none" @change="onFiles" />
    </template>
    <div style="display: flex; gap: 16px; align-items: flex-start">
      <aside class="filter-panel" style="width: 230px">
        <h5>目录</h5>
        <div class="conv-item" :class="{ active: !parentId }" @click="openFolder('')"><Icon name="book" :size="14" /><span class="t">全部文件</span></div>
        <div v-for="f in flatFolders" :key="f.id" class="conv-item" :class="{ active: parentId === f.id }" :style="{ paddingLeft: 10 + f.depth * 14 + 'px' }"
             @click="openFolder(f.id)" @dragover.prevent @drop="dropOn(f)">
          <Icon name="file" :size="14" /><span class="t">{{ f.name }}</span>
        </div>
        <div style="font-size: 11.5px; color: #9aa7b4; margin-top: 12px; line-height: 1.6">支持 Word / Excel / PDF / 图片 / 文本解析；可拖拽条目到文件夹归类。</div>
        <div style="margin-top: 12px; display: flex; gap: 6px">
          <input v-model="query" placeholder="检索知识库" style="flex: 1; height: 32px; border: 1px solid #e2ecea; border-radius: 8px; padding: 0 8px" @keyup.enter="search" />
          <button class="btn outline sm" @click="search">检索</button>
        </div>
        <div v-for="h in hits" :key="h.name + h.snippet" style="font-size: 12px; color: #5b6b7a; margin-top: 8px; line-height: 1.5"><b>{{ h.name }}</b>：{{ h.snippet }}</div>
      </aside>
      <div class="panel" style="flex: 1; overflow: hidden">
        <div class="panel-pad" style="border-bottom: 1px solid #f2f6f5; display: flex; align-items: center; justify-content: space-between">
          <div style="font-weight: 600; font-size: 14px">
            <span v-if="currentFolder" style="color: #7a8896; font-weight: 400; cursor: pointer" @click="openFolder('')">全部文件 / </span>{{ currentFolder ? currentFolder.name : '全部文件' }}
          </div>
          <span class="tag">{{ items.length }} 个项目</span>
        </div>
        <div v-if="loading" class="empty">加载中…</div>
        <div v-else-if="!items.length" class="empty">当前目录为空。上传 .docx / .txt / .md 文件或新建文件夹。</div>
        <table v-else class="data">
          <thead><tr><th style="width: 46%">名称</th><th>类型</th><th>大小</th><th>上传时间</th><th style="width: 150px">操作</th></tr></thead>
          <tbody>
            <tr v-for="it in items" :key="it.id" draggable="true" @dragstart="dragStart(it)">
              <td>
                <span style="display: inline-flex; align-items: center; gap: 8px; cursor: pointer" @click="openItem(it)">
                  <span class="doc-ico" style="width: 28px; height: 28px; border-radius: 8px"><Icon :name="it.kind === 'folder' ? 'book' : 'file'" :size="15" /></span>
                  <span style="font-weight: 500">{{ it.name }}</span>
                </span>
              </td>
              <td><span class="tag">{{ it.kind === 'folder' ? '文件夹' : (it.mime || '文档') }}</span></td>
              <td>{{ it.kind === 'folder' ? '—' : ((it.size || 0) / 1024).toFixed(1) + ' KB' }}</td>
              <td>{{ fmtTime(it.createdAt) }}</td>
              <td>
                <button class="btn ghost sm" @click="rename(it)">重命名</button>
                <button class="btn danger sm" style="margin-left: 6px" @click="remove(it)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="preview" class="drawer-mask" @click.self="preview = null">
      <div class="drawer">
        <div class="drawer-head"><div><h3>{{ preview.name }}</h3><div style="font-size: 11.5px; color: #8a97a5">{{ preview.size }} 字节</div></div><button class="icon-btn" @click="preview = null"><Icon name="close" :size="18" /></button></div>
        <div class="drawer-body"><div class="doc-paper" style="white-space: pre-wrap; font-size: 13.5px; line-height: 1.8">{{ preview.content || '该文件暂无可解析文本。扫描件 PDF 若无法抽出文字，请改传图片以便识别。' }}</div></div>
        <div class="drawer-foot"><button class="btn ghost" @click="preview = null">关闭</button></div>
      </div>
    </div>
  </PageLayout>
</template>
