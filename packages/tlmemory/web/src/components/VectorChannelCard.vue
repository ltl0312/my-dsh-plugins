<!-- packages/tlmemory/web/src/components/VectorChannelCard.vue
     语义召回（向量通道）状态卡：看板顶栏右侧的一枚状态胶囊 + 点开的详情气泡。

     为什么由 tlmemory 显示而不是只放在 tlembed 的设置页：
     用户判断「记忆索不索引、召不召回得准」是在看板上看的，让他为了看一眼
     侧车死活再跳去设置页，等于把状态藏起来。这里显示的每个字段都来自
     GET /api/vector（服务端只读汇报，绝不触发 spawn / 重建）。

     三种形态：
       * installed=false      —— 没装 tlembed，或装了但没启用（灰点）
       * provider.state=ready —— 混合通道可用（绿点）
       * 其余状态             —— 降级 / 模型缺失 / 已停止（黄点或红点，附原因）

     颜色一律走 --tlm-* 令牌，宿主切主题时随之变化；不使用 emoji 图标
     （深色底上 emoji 是固定配色噪点），状态用自绘圆点表达。 -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

/** 服务端 /api/vector 的响应形状（与 src/server.ts 的字段一一对应） */
interface VectorIndexStats {
  rows: number
  expected: number
  coverage: number
  updatedAt: number | null
  byModel?: Array<{ modelId: string; rows: number; dim: number }>
}

interface VectorProviderPayload {
  state: string
  detail?: string
  modelId?: string
  dim?: number
  pid?: number
  restarts?: number
  lastOkAt?: number
}

interface VectorPayload {
  ok?: boolean
  installed: boolean
  mode?: 'hybrid' | 'vec' | 'fts' | 'off'
  topK?: number
  minScore?: number
  provider?: VectorProviderPayload & { id?: string }
  index?: VectorIndexStats | null
}

const POLL_MS = 15_000

const payload = ref<VectorPayload | null>(null)
const failed = ref(false)
const open = ref(false)
let timer: ReturnType<typeof setInterval> | undefined

const MODE_LABEL: Record<string, string> = {
  hybrid: '混合召回',
  vec: '仅向量',
  fts: '仅字面',
  off: '已关闭',
}

/** 提供方状态 → 中文说明 + 颜色档位（dot/ok/warn/bad/off） */
const STATE_INFO: Record<string, { label: string; tone: 'ok' | 'warn' | 'bad' | 'off' }> = {
  ready: { label: '侧车就绪', tone: 'ok' },
  starting: { label: '侧车启动中', tone: 'warn' },
  stopped: { label: '侧车空闲退出', tone: 'off' },
  degraded: { label: '已降级（纯字面召回）', tone: 'warn' },
  'missing-model': { label: '模型缺失', tone: 'bad' },
  failed: { label: '侧车失败', tone: 'bad' },
}

const installed = computed(() => payload.value?.installed === true)
const tone = computed<'ok' | 'warn' | 'bad' | 'off'>(() => {
  if (failed.value) return 'bad'
  if (!installed.value) return 'off'
  const state = payload.value?.provider?.state ?? ''
  return STATE_INFO[state]?.tone ?? 'warn'
})
const stateLabel = computed(() => {
  if (failed.value) return '状态未知'
  if (!installed.value) return '未启用'
  const state = payload.value?.provider?.state ?? ''
  return STATE_INFO[state]?.label ?? state
})
const modeLabel = computed(() => {
  const mode = payload.value?.mode
  return mode === undefined ? '' : MODE_LABEL[mode] ?? mode
})
const coverageLabel = computed(() => {
  const index = payload.value?.index
  if (index === null || index === undefined) return '—'
  if (index.expected === 0) return '无可索引条目'
  return `${(index.coverage * 100).toFixed(1)}%（${index.rows}/${index.expected}）`
})
const buttonTitle = computed(() => {
  if (failed.value) return '语义召回：无法读取状态（点击查看）'
  if (!installed.value) return '语义召回未启用（未安装或未开启 tlembed）'
  return `语义召回：${modeLabel.value} · ${stateLabel.value}（点击查看详情）`
})

async function refresh(): Promise<void> {
  try {
    const res = await fetch('/api/vector')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    payload.value = (await res.json()) as VectorPayload
    failed.value = false
  } catch {
    // 看板其余部分不受影响：本卡片自己降级成「状态未知」
    failed.value = true
  }
}

function toggle(): void {
  open.value = !open.value
  if (open.value) void refresh()
}

onMounted(() => {
  void refresh()
  timer = setInterval(() => void refresh(), POLL_MS)
})

onBeforeUnmount(() => {
  if (timer !== undefined) clearInterval(timer)
})
</script>

<template>
  <div class="tlm-vec">
    <button
      type="button"
      class="tlm-vec-btn"
      :data-tone="tone"
      :aria-expanded="open"
      :title="buttonTitle"
      @click="toggle"
    >
      <span class="tlm-vec-dot" :data-tone="tone" aria-hidden="true" />
      <span class="tlm-vec-text">
        语义召回<span v-if="modeLabel" class="tlm-vec-mode">· {{ modeLabel }}</span>
      </span>
    </button>

    <div v-if="open" class="tlm-vec-pop" role="dialog" aria-label="语义召回详情">
      <template v-if="!installed">
        <p class="tlm-vec-pop-title">语义召回未启用</p>
        <p class="tlm-vec-pop-hint">
          {{ failed ? '读不到 /api/vector，看板服务可能刚重启。' : '当前没有插件注册向量通道。安装并启用 dsh-plugin-tlembed 后重启 DSH，这里会显示侧车状态与索引覆盖率。' }}
        </p>
      </template>
      <template v-else>
        <dl class="tlm-vec-rows">
          <dt>通道</dt>
          <dd>{{ modeLabel || '—' }}</dd>
          <dt>状态</dt>
          <dd :data-tone="tone">{{ stateLabel }}</dd>
          <dt>模型</dt>
          <dd class="tlm-vec-mono">{{ payload?.provider?.modelId ?? '—' }}（{{ payload?.provider?.dim ?? '?' }} 维）</dd>
          <dt>索引覆盖</dt>
          <dd>{{ coverageLabel }}</dd>
          <dt>融合参数</dt>
          <dd class="tlm-vec-mono">topK {{ payload?.topK ?? '—' }} · minScore {{ payload?.minScore ?? '—' }}</dd>
        </dl>
        <p v-if="payload?.provider?.detail" class="tlm-vec-pop-hint">{{ payload.provider.detail }}</p>
        <p v-if="tone !== 'ok'" class="tlm-vec-pop-hint">
          降级期间召回自动退回纯字面（FTS），行为与未安装本插件时一致。
        </p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.tlm-vec {
  position: relative;
  display: inline-flex;
}

.tlm-vec-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--tlm-border-soft);
  border-radius: var(--tlm-radius, 8px);
  background: var(--tlm-surface);
  color: var(--tlm-fg-muted);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: background var(--tlm-motion, 120ms) ease, border-color var(--tlm-motion, 120ms) ease;
}

.tlm-vec-btn:hover {
  background: var(--tlm-surface-hover);
  border-color: var(--tlm-border);
}

.tlm-vec-btn:focus-visible {
  outline: 2px solid var(--tlm-focus);
  outline-offset: 1px;
}

.tlm-vec-mode {
  color: var(--tlm-fg-faint);
}

.tlm-vec-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--tlm-fg-faint);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tlm-fg-faint) 18%, transparent);
}

.tlm-vec-dot[data-tone='ok'] {
  background: var(--tlm-success, #3fb950);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tlm-success, #3fb950) 20%, transparent);
}

.tlm-vec-dot[data-tone='warn'] {
  background: var(--tlm-accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tlm-accent) 20%, transparent);
}

.tlm-vec-dot[data-tone='bad'] {
  background: var(--tlm-danger, #d9534f);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--tlm-danger, #d9534f) 22%, transparent);
}

.tlm-vec-pop {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 40;
  width: 288px;
  padding: 12px;
  border: 1px solid var(--tlm-border);
  border-radius: var(--tlm-radius, 10px);
  background: var(--tlm-surface-strong, var(--tlm-surface));
  box-shadow: var(--tlm-shadow, 0 10px 30px rgba(0, 0, 0, 0.24));
  color: var(--tlm-fg);
  font-size: 12px;
  line-height: 1.5;
}

.tlm-vec-pop-title {
  margin: 0 0 6px;
  font-weight: 600;
  color: var(--tlm-fg-strong);
}

.tlm-vec-pop-hint {
  margin: 6px 0 0;
  color: var(--tlm-fg-muted);
}

.tlm-vec-rows {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  gap: 4px 10px;
  margin: 0;
}

.tlm-vec-rows dt {
  color: var(--tlm-fg-faint);
}

.tlm-vec-rows dd {
  margin: 0;
  color: var(--tlm-fg);
  word-break: break-word;
}

.tlm-vec-rows dd[data-tone='ok'] {
  color: var(--tlm-success, #3fb950);
}

.tlm-vec-rows dd[data-tone='bad'] {
  color: var(--tlm-danger, #d9534f);
}

.tlm-vec-mono {
  font-family: var(--tlm-mono, ui-monospace, monospace);
  font-size: 11px;
}
</style>
