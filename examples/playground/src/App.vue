<script setup>
import { ref } from 'vue'
import { VERSION } from '@cclemon/scanner-core'
import CoreDemo from './CoreDemo.vue'
import VueDemo from './VueDemo.vue'
import ComponentDemo from './ComponentDemo.vue'
import BenchDemo from './BenchDemo.vue'

const tab = ref(localStorage.getItem('demo') ?? 'ui')
const pick = (t) => { tab.value = t; localStorage.setItem('demo', t) }
// 確認上版用：core 版本（打包時寫入的真實版本）+ git hash + build 時間
const build = typeof __BUILD__ !== 'undefined' ? __BUILD__ : 'dev'
document.title = `@scanner playground · core ${VERSION}`
</script>

<template>
  <nav class="tabs">
    <button :class="{ on: tab === 'ui' }" @click="pick('ui')">&lt;BarcodeScanner&gt;</button>
    <button :class="{ on: tab === 'vue' }" @click="pick('vue')">useBarcodeScanner()</button>
    <button :class="{ on: tab === 'core' }" @click="pick('core')">@cclemon/scanner-core</button>
    <button :class="{ on: tab === 'bench' }" @click="pick('bench')">bench</button>
  </nav>
  <div class="version">core {{ VERSION }} · build {{ build }}</div>
  <!-- key 讓切換時整個 demo 重建，相機一定會被 stop -->
  <ComponentDemo v-if="tab === 'ui'" key="ui" />
  <VueDemo v-else-if="tab === 'vue'" key="vue" />
  <BenchDemo v-else-if="tab === 'bench'" key="bench" />
  <CoreDemo v-else key="core" />
</template>

<style>
.tabs { display: flex; gap: 4px; padding: 8px 8px 0; max-width: 480px; margin: 0 auto; }
.tabs button { flex: 1; padding: 8px; background: #222; color: #aaa; border: 1px solid #444; }
.tabs button.on { background: #333; color: #fff; border-color: #9f9; }
.version { max-width: 480px; margin: 4px auto 0; padding: 0 8px; font: 12px/1.4 ui-monospace, monospace; color: #8a8; text-align: right; }
</style>
