// packages/tlcomfyui/client.js
//
// 画布面板的浏览器半边（普通脚本，由 __ModuleLoader__ 装载；没有 import/export）。
//
// 它做两件事：
//   1. 在 sidebar.panellist 放一个入口图标（id = 'tlcomfyui'，侧栏用它地址到 main 面板）；
//   2. 在 main 上注册同 key 的整页视图 —— 一块可缩放/平移的无限画布，
//      把 ComfyUI 出过的图铺在上面，并能直接在这里写提示词触发生图。
//
// 所有数据都走同源 /tlcomfyui-canvas（见 src/canvas.ts 顶部注释）：
//   GET  /config  /gallery  /file/<name>
//   POST /paint   GET /job?id=
//
// 视觉只用宿主主题 token（--dsw-alias-*），不写死颜色，亮/暗主题自动跟随。

window.__ModuleLoader__.load({
  id: 'dsh-plugin-tlcomfyui',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo } = React

    const API = '/tlcomfyui-canvas'
    const PANEL_ID = 'tlcomfyui'
    const STORAGE_KEY = 'tlcomfyui-canvas.v1'
    const HIDDEN_KEY = 'tlcomfyui-canvas.hidden'
    const CARD_W = 420
    const GAP = 48
    const MIN_ZOOM = 0.04
    const MAX_ZOOM = 3
    const POLL_MS = 2000

    // ── 缩略图：卡片只读 420px 的 webp，原图只在详情里拉 ──────────────────
    //
    // 一张 4K 竖屏 PNG 解码后是几十 MB，240 张同屏直接把标签页压死。
    // 卡片实际宽度只有 420px，所以第一次进视口时压一份 webp 存进 IndexedDB，
    // 之后一律读缩略图；屏外的卡片连 DOM 都不留（见 computeVisible）。
    const THUMB_DB = 'tlcomfyui-thumbs'
    const THUMB_STORE = 'thumbs'
    const THUMB_WIDTH = 420
    const THUMB_QUALITY = 0.82
    const thumbUrls = new Map()
    const thumbPending = new Map()

    let thumbDbPromise = null
    function thumbDb() {
      if (thumbDbPromise) return thumbDbPromise
      thumbDbPromise = new Promise((resolve) => {
        try {
          if (typeof indexedDB === 'undefined') return resolve(null)
          const request = indexedDB.open(THUMB_DB, 1)
          request.onupgradeneeded = () => {
            const db = request.result
            if (!db.objectStoreNames.contains(THUMB_STORE)) db.createObjectStore(THUMB_STORE)
          }
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => resolve(null)
        } catch (error) {
          resolve(null)
        }
      })
      return thumbDbPromise
    }

    async function readThumb(file) {
      const db = await thumbDb()
      if (!db) return null
      return new Promise((resolve) => {
        try {
          const request = db.transaction(THUMB_STORE, 'readonly').objectStore(THUMB_STORE).get(file)
          request.onsuccess = () => resolve(request.result instanceof Blob ? request.result : null)
          request.onerror = () => resolve(null)
        } catch (error) {
          resolve(null)
        }
      })
    }

    async function writeThumb(file, blob) {
      const db = await thumbDb()
      if (!db) return
      try {
        db.transaction(THUMB_STORE, 'readwrite').objectStore(THUMB_STORE).put(blob, file)
      } catch (error) {
        // 存不进去就每次现压，不影响使用
      }
    }

    function shrinkImage(url, width) {
      return new Promise((resolve) => {
        const image = new Image()
        image.decoding = 'async'
        image.onload = () => {
          try {
            const naturalWidth = image.naturalWidth || width
            const naturalHeight = image.naturalHeight || width
            const scale = Math.min(1, width / naturalWidth)
            const w = Math.max(1, Math.round(naturalWidth * scale))
            const tall = Math.max(1, Math.round(naturalHeight * scale))
            const canvas = document.createElement('canvas')
            canvas.width = w
            canvas.height = tall
            const context = canvas.getContext('2d')
            if (!context) return resolve(null)
            context.drawImage(image, 0, 0, w, tall)
            canvas.toBlob((blob) => resolve(blob), 'image/webp', THUMB_QUALITY)
          } catch (error) {
            resolve(null)
          }
        }
        image.onerror = () => resolve(null)
        image.src = url
      })
    }

    function useThumbnail(file, url) {
      const [src, setSrc] = useState(() => thumbUrls.get(file) || url)
      useEffect(() => {
        let alive = true
        const cached = thumbUrls.get(file)
        if (cached) {
          setSrc(cached)
          return () => {
            alive = false
          }
        }
        setSrc(url)
        let pending = thumbPending.get(file)
        if (!pending) {
          pending = (async () => {
            const stored = await readThumb(file)
            if (stored) return stored
            const made = await shrinkImage(url, THUMB_WIDTH)
            if (made) void writeThumb(file, made)
            return made
          })()
          thumbPending.set(file, pending)
          pending.then(
            () => thumbPending.delete(file),
            () => thumbPending.delete(file),
          )
        }
        pending
          .then((blob) => {
            if (!alive || !blob) return
            const objectUrl = URL.createObjectURL(blob)
            thumbUrls.set(file, objectUrl)
            setSrc(objectUrl)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [file, url])
      return src
    }

    function CardImage({ node }) {
      const src = useThumbnail(node.file, node.url)
      return h('img', { src, alt: node.prompt || node.file, loading: 'lazy', draggable: false })
    }

    // ── 小工具 ───────────────────────────────────────────────────────────

    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

    function readStore() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return { nodes: [], view: null }
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return { nodes: [], view: null }
        return {
          nodes: Array.isArray(parsed.nodes) ? parsed.nodes.filter((n) => n && typeof n.file === 'string') : [],
          view: parsed.view && typeof parsed.view === 'object' ? parsed.view : null,
        }
      } catch {
        return { nodes: [], view: null }
      }
    }

    function writeStore(nodes, view) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ nodes, view, at: Date.now() }))
      } catch {
        /* 存不下就算了，画布本身还能用 */
      }
    }

    /** 「从画布移除」的名单：文件还在磁盘上，只是不再自动摆回来 */
    function readHidden() {
      try {
        const raw = window.localStorage.getItem(HIDDEN_KEY)
        const list = raw ? JSON.parse(raw) : []
        return Array.isArray(list) ? list.filter((name) => typeof name === 'string') : []
      } catch {
        return []
      }
    }

    function writeHidden(list) {
      try {
        window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(list.slice(-2000)))
      } catch {
        /* 同上 */
      }
    }

    async function api(path, init) {
      const response = await fetch(API + path, init)
      const text = await response.text()
      let data = null
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        data = null
      }
      if (!response.ok) {
        const message = (data && (data.message || data.error)) || 'HTTP ' + response.status
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      return data
    }

    /** 简单的等待（启动轮询用） */
    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    /** 画布坐标 → 世界坐标 */
    function toWorld(view, px, py) {
      return { x: (px - view.x) / view.zoom, y: (py - view.y) / view.zoom }
    }

    /** 一张图的卡片尺寸（世界坐标；宽固定，高按真实比例） */
    function cardSize(item) {
      const width = CARD_W
      const ratio = item && item.width > 0 && item.height > 0 ? item.height / item.width : 1.5
      return { w: width, h: Math.round(width * clamp(ratio, 0.4, 2.6)) }
    }

    function fileOfUrl(url) {
      const index = String(url || '').lastIndexOf('/')
      return index >= 0 ? decodeURIComponent(String(url).slice(index + 1)) : String(url || '')
    }

    function formatBytes(bytes) {
      if (!bytes || bytes <= 0) return ''
      if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB'
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
    }

    function formatDuration(ms) {
      if (!ms || ms < 0) return ''
      const seconds = Math.round(ms / 1000)
      if (seconds < 60) return seconds + 's'
      return Math.floor(seconds / 60) + 'm' + String(seconds % 60).padStart(2, '0') + 's'
    }

    /** 新图从已有画布右侧排下去，不跟旧图叠在一起 */
    function placeFresh(nodes) {
      let maxX = 0
      for (const node of nodes) maxX = Math.max(maxX, node.x + (node.w || CARD_W))
      let y = 0
      return (index) => ({ x: maxX + GAP, y: y + index * 620, worldY: 0 })
    }

    // ── 图标（内联 SVG，stroke 跟 currentColor） ──────────────────────────

    function svg(props, children) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: props.size || 16,
          height: props.size || 16,
          fill: 'none',
          stroke: props.stroke || 'currentColor',
          strokeWidth: props.strokeWidth || 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: props.style,
        },
        children,
      )
    }

    function IconSpark({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M12 3v4' }),
        h('path', { key: 'b', d: 'M12 17v4' }),
        h('path', { key: 'c', d: 'M3 12h4' }),
        h('path', { key: 'd', d: 'M17 12h4' }),
        h('path', { key: 'e', d: 'm6.3 6.3 2.4 2.4' }),
        h('path', { key: 'f', d: 'm15.3 15.3 2.4 2.4' }),
        h('path', { key: 'g', d: 'm17.7 6.3-2.4 2.4' }),
        h('path', { key: 'h', d: 'm8.7 15.3-2.4 2.4' }),
      ])
    }

    function IconPanel({ size, active }) {
      return svg({ size, strokeWidth: active ? 2 : 1.6 }, [
        h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
        h('path', { key: 'b', d: 'M3 9h18' }),
        h('path', { key: 'c', d: 'M8 13h3' }),
        h('path', { key: 'd', d: 'M8 16.5h6' }),
      ])
    }

    function IconFit({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9' }),
        h('path', { key: 'b', d: 'M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9' }),
        h('path', { key: 'c', d: 'M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15' }),
        h('path', { key: 'd', d: 'M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15' }),
      ])
    }

    function IconGrid({ size }) {
      return svg({ size }, [
        h('rect', { key: 'a', x: 4, y: 4, width: 7, height: 7, rx: 1.6 }),
        h('rect', { key: 'b', x: 13, y: 4, width: 7, height: 7, rx: 1.6 }),
        h('rect', { key: 'c', x: 4, y: 13, width: 7, height: 7, rx: 1.6 }),
        h('rect', { key: 'd', x: 13, y: 13, width: 7, height: 7, rx: 1.6 }),
      ])
    }

    function IconRefresh({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M20 12a8 8 0 1 1-2.4-5.7' }),
        h('path', { key: 'b', d: 'M20 4v4h-4' }),
      ])
    }

    function IconClose({ size }) {
      return svg({ size }, [h('path', { key: 'a', d: 'm6 6 12 12' }), h('path', { key: 'b', d: 'm18 6-12 12' })])
    }

    function IconArrow({ size }) {
      return svg({ size }, [h('path', { key: 'a', d: 'M5 12h13' }), h('path', { key: 'b', d: 'm13 6 6 6-6 6' })])
    }

    function IconDownload({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M12 4v10' }),
        h('path', { key: 'b', d: 'm8 10 4 4 4-4' }),
        h('path', { key: 'c', d: 'M5 19h14' }),
      ])
    }

    function IconSave({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M5 4h11l3 3v13H5z' }),
        h('path', { key: 'b', d: 'M8 4v6h7V4' }),
        h('path', { key: 'c', d: 'M8 20v-5h8v5' }),
      ])
    }

    function IconTrash({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M4 7h16' }),
        h('path', { key: 'b', d: 'M9 7V4.5h6V7' }),
        h('path', { key: 'c', d: 'M6 7l1 13h10l1-13' }),
        h('path', { key: 'd', d: 'M10 11v6M14 11v6' }),
      ])
    }

    function IconScale({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M4 9V4h5' }),
        h('path', { key: 'b', d: 'M20 15v5h-5' }),
        h('path', { key: 'c', d: 'm4 4 5.5 5.5' }),
        h('path', { key: 'd', d: 'm20 20-5.5-5.5' }),
      ])
    }

    function IconHide({ size }) {
      return svg({ size }, [
        h('path', { key: 'a', d: 'M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z' }),
        h('path', { key: 'b', d: 'm4 4 16 16' }),
      ])
    }

    /** 放大档位：4K / 8K 按长边算，「2×」按倍数算 */
    const UPSCALE_PRESETS = {
      '4k': { key: '4k', label: '4K（长边 3840）', edge: 3840 },
      '8k': { key: '8k', label: '8K（长边 7680）', edge: 7680 },
      '2x': { key: '2x', label: '2× 原尺寸', factor: 2 },
    }

    /** Chromium 单画布最长边安全上限（再大直接 toDataURL 会失败） */
    const MAX_UPSCALE_EDGE = 8192

    /** 反锐化强度：重采样必然抹掉高频，插值放大后按这个量把边缘拉回来一些 */
    const UPSCALE_SHARPEN = 0.55

    /** 锐化的像素预算：3840² ≈ 14.7MP 还能扛，8K 就不做（ImageData 撑不住） */
    const SHARPEN_PIXEL_BUDGET = 16800000

    /** 重绘放大的瓦片边长数：4K 用 2×2、8K 用 3×3（每片一次 /images/edits） */
    const REDRAW_TILES = { '4k': 2, '8k': 3, '2x': 2 }

    /** /images/edits 认识的尺寸档，按瓦片长宽比就近挑一个 */
    const API_EDIT_SIZES = ['1024x1024', '1254x1254', '1536x1024', '1024x1536']

    function nearestApiSize(width, height) {
      const ratio = width / Math.max(1, height)
      let best = API_EDIT_SIZES[0]
      let bestDelta = Infinity
      for (const size of API_EDIT_SIZES) {
        const parts = size.split('x')
        const delta = Math.abs(Number(parts[0]) / Number(parts[1]) - ratio)
        if (delta < bestDelta) {
          bestDelta = delta
          best = size
        }
      }
      return best
    }

    function loadImageForUpscale(url) {
      return new Promise((resolve, reject) => {
        const image = new Image()
        image.onload = () => resolve(image)
        image.onerror = () => reject(new Error('原图加载失败'))
        image.src = url
      })
    }

    /**
     * 渐进式重采样：一步拉满会糊，先逐级 2× 放大到接近目标，再一次性落到精确尺寸，
     * 边缘与高频细节比单次 drawImage 明显干净。返回 PNG dataURL。
     */
    function resampleImage(image, width, height, sharpen = UPSCALE_SHARPEN) {
      const sourceW = image.naturalWidth || image.width
      const sourceH = image.naturalHeight || image.height
      let canvas = document.createElement('canvas')
      canvas.width = sourceW
      canvas.height = sourceH
      let ctx = canvas.getContext('2d')
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0)

      while (canvas.width * 2 <= width && canvas.height * 2 <= height) {
        const next = document.createElement('canvas')
        next.width = canvas.width * 2
        next.height = canvas.height * 2
        const nextCtx = next.getContext('2d')
        nextCtx.imageSmoothingEnabled = true
        nextCtx.imageSmoothingQuality = 'high'
        nextCtx.drawImage(canvas, 0, 0, next.width, next.height)
        canvas = next
      }

      const out = document.createElement('canvas')
      out.width = width
      out.height = height
      ctx = out.getContext('2d')
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(canvas, 0, 0, width, height)
      sharpenCanvas(out, sharpen)
      return out.toDataURL('image/png')
    }

    /**
     * 反锐化掩蔽（unsharp mask）：out = 原图 + amount × (原图 − 高斯模糊)。
     * 重采样丢的是高频，这一步把那部分还回去 —— 不产生新信息，但 100% 看不再是「一团雾」。
     * 可分两遍：水平写入缓冲，竖直边算边写回原数组（原值先读到局部变量）。
     */
    function sharpenCanvas(canvas, amount) {
      if (!(amount > 0)) return canvas
      const width = canvas.width
      const height = canvas.height
      if (width * height > SHARPEN_PIXEL_BUDGET) return canvas
      const ctx = canvas.getContext('2d')
      const frame = ctx.getImageData(0, 0, width, height)
      const data = frame.data
      const horizontal = new Uint8ClampedArray(data.length)
      for (let y = 0; y < height; y += 1) {
        const row = y * width * 4
        for (let x = 0; x < width; x += 1) {
          const index = row + x * 4
          const left = row + (x > 0 ? x - 1 : 0) * 4
          const right = row + (x < width - 1 ? x + 1 : width - 1) * 4
          for (let channel = 0; channel < 3; channel += 1) {
            horizontal[index + channel] = (data[left + channel] + data[index + channel] * 2 + data[right + channel]) / 4
          }
          horizontal[index + 3] = data[index + 3]
        }
      }
      for (let y = 0; y < height; y += 1) {
        const up = (y > 0 ? y - 1 : 0) * width * 4
        const mid = y * width * 4
        const down = (y < height - 1 ? y + 1 : height - 1) * width * 4
        for (let x = 0; x < width; x += 1) {
          const index = mid + x * 4
          for (let channel = 0; channel < 3; channel += 1) {
            const original = data[index + channel]
            const blurred = (horizontal[up + x * 4 + channel] + horizontal[index + channel] * 2 + horizontal[down + x * 4 + channel]) / 4
            const value = original + amount * (original - blurred)
            data[index + channel] = value < 0 ? 0 : value > 255 ? 255 : value
          }
        }
      }
      ctx.putImageData(frame, 0, 0)
      return canvas
    }

    /** 从原图裁一块出来（原分辨率，不做缩放） */
    function cropToDataUrl(image, sx, sy, sw, sh) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(sw))
      canvas.height = Math.max(1, Math.round(sh))
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png')
    }

    /** 给瓦片的相接边打一圈羽化，减少模型各片之间的硬接缝 */
    function featherTile(canvas, ramp, sides) {
      const ctx = canvas.getContext('2d')
      const width = canvas.width
      const height = canvas.height
      const depth = Math.max(1, Math.min(Math.round(ramp), Math.floor(Math.min(width, height) / 3)))
      ctx.globalCompositeOperation = 'destination-out'
      const bands = [
        ['left', 'rgba(0,0,0,1)', 'rgba(0,0,0,0)', 0, 0, depth, 0],
        ['right', 'rgba(0,0,0,1)', 'rgba(0,0,0,0)', width, 0, width - depth, 0],
        ['top', 'rgba(0,0,0,1)', 'rgba(0,0,0,0)', 0, 0, 0, depth],
        ['bottom', 'rgba(0,0,0,1)', 'rgba(0,0,0,0)', 0, height, 0, height - depth],
      ]
      for (const [side, from, to, x1, y1, x2, y2] of bands) {
        if (!sides[side]) continue
        const gradient = ctx.createLinearGradient(x1, y1, x2, y2)
        gradient.addColorStop(0, from)
        gradient.addColorStop(1, to)
        ctx.fillStyle = gradient
        ctx.fillRect(0, 0, width, height)
      }
      ctx.globalCompositeOperation = 'source-over'
    }

    // ── 画布页 ───────────────────────────────────────────────────────────
    // ── 画布页 ───────────────────────────────────────────────────────────

    function CanvasPanel() {
      const initial = useRef(readStore())

      const [nodes, setNodes] = useState(initial.current.nodes)
      const [selected, setSelected] = useState(null)
      const [config, setConfig] = useState(null)
      const [status, setStatus] = useState({ kind: 'idle', text: '' })
      const [prompt, setPrompt] = useState('')
      // 反向提示词从「配置里写死」提升为面板输入：留空就用配置/默认值
      const [negative, setNegative] = useState('')
      // 提示词优化：optimizing 防重复点击，optimized 存 { positive, negative }
      const [optimizing, setOptimizing] = useState(false)
      const [optimized, setOptimized] = useState(null)
      const [optimizeError, setOptimizeError] = useState('')
      // ComfyUI 进程状态：null = 宿主没提供监护（老版本插件/纯客户端）
      const [comfy, setComfy] = useState(null)
      const [comfyBusy, setComfyBusy] = useState(false)
      const comfyRef = useRef(null)
      const autoStartRef = useRef(true)
      const [ratio, setRatio] = useState('9:16')
      // 自定义比例：内置 8 档走 ResolutionSelector 的 COMBO，别的比例绕开它自己算宽高
      const [ratioCustom, setRatioCustom] = useState(false)
      const [customRatio, setCustomRatio] = useState('21:9')
      const customRatioValid = /^\d+(?:\.\d+)?\s*[:：x×/]\s*\d+(?:\.\d+)?$/.test(customRatio.trim())
      const effectiveRatio = ratioCustom && customRatioValid ? customRatio.trim().replace(/[：x×/]/g, ':') : ratio
      const [steps, setSteps] = useState(25)
      const [quality, setQuality] = useState('2k')
      // 引导强度：低 1.5 / 中 2.0 / 高 2.5，也可以自己填（1~10）
      const [cfg, setCfg] = useState(2.5)
      const [cfgCustom, setCfgCustom] = useState(false)
      const [busy, setBusy] = useState(false)
      // 采样步数进度（来自 ComfyUI /ws，经宿主 /job 透出）；max=0 表示未知
      const [progress, setProgress] = useState({ value: 0, max: 0 })
      // 生图引擎：comfy = 本机 ComfyUI；api = 宿主 gpt-image 提供商（/v1/images/generations）
      const [engine, setEngine] = useState('comfy')
      const [apiModel, setApiModel] = useState('')
      const [apiProvider, setApiProvider] = useState('')
      const [liveModels, setLiveModels] = useState(null)
      // 软删除撤销条：6 秒内点撤销 / Ctrl+Z 可以把文件从 output/.trash 搬回来
      const [undo, setUndo] = useState(null)
      const undoRef = useRef(null)
      undoRef.current = undo
      const undoSeq = useRef(0)
      // 放大任务（同一时间只跑一个，8K 重采样吃内存）
      const [upscaling, setUpscaling] = useState(null)
      const upscalingRef = useRef(false)
      const [editPrompt, setEditPrompt] = useState('')
      const [editing, setEditing] = useState(false)
      const editingRef = useRef(false)
      const [background, setBackground] = useState('dot')
      const [hidden, setHidden] = useState(() => readHidden())
      const [confirming, setConfirming] = useState(null)
      // 筛选（纯前端，服务端 /gallery 已经把 prompt / quality / ratio 一起带回来了）
      const [query, setQuery] = useState('')
      const [qualityFilter, setQualityFilter] = useState('')
      const [ratioFilter, setRatioFilter] = useState('')
      // null = 还没量过视口，先全渲染；量到之后只渲染视口附近的卡片
      const [visibleIds, setVisibleIds] = useState(null)
      // 多选：框选 / Ctrl·Shift 点选；selected 仍然表示「详情面板里的那一张」
      const [selectedIds, setSelectedIds] = useState([])
      const selectedIdsRef = useRef([])
      const [marqueeMode, setMarqueeMode] = useState(false)
      const [marquee, setMarquee] = useState(null)
      const marqueeRef = useRef(null)
      const [batchConfirming, setBatchConfirming] = useState(false)
      // 画布内改参数重绘：详情面板的临时草稿，换图时用该图自己的参数重新初始化
      const [repaint, setRepaint] = useState(null)
      // 图生图强度：0.55 = 保留大构图、重画细节；1 = 只借用构图彻底重画
      const [imgStrength, setImgStrength] = useState(0.55)
      // 局部重绘：遮罩画布（白=重画区，其余=保留），maskEdit 记下正在涂哪张图
      const [maskEdit, setMaskEdit] = useState(null)
      const [brushSize, setBrushSize] = useState(48)
      const [brushErase, setBrushErase] = useState(false)
      const [maskBusy, setMaskBusy] = useState(false)
      const maskCanvasRef = useRef(null)
      const maskDrawRef = useRef({ drawing: false, last: null })

      const viewRef = useRef({ x: 0, y: 0, zoom: 0.5 })
      const layerRef = useRef(null)
      const stageRef = useRef(null)
      const visibleRef = useRef(null)
      const visibleFrame = useRef(0)
      const dragRef = useRef(null)
      const nodesRef = useRef(nodes)
      nodesRef.current = nodes
      const hiddenRef = useRef(hidden)
      hiddenRef.current = hidden

      // ── 虚拟化：只留视口附近的卡片，屏外节点整个卸载 ──
      //
      // 卸载的不只是 <img>：卡片 DOM、缩略图的解码位图一起释放。
      // 视图变化本身不触发 React 重渲染，所以这里按「可见集合是否变化」才 setState，
      // 平移过程中集合不变就一次都不会重渲染。
      const computeVisible = useCallback(() => {
        const stage = stageRef.current
        if (!stage) return
        const width = stage.clientWidth
        const height = stage.clientHeight
        if (width < 2 || height < 2) return
        const view = viewRef.current
        const margin = 900
        const left = -view.x / view.zoom - margin
        const top = -view.y / view.zoom - margin
        const right = left + width / view.zoom + margin * 2
        const bottom = top + height / view.zoom + margin * 2
        const ids = []
        for (const node of nodesRef.current) {
          if (node.x + (node.w || CARD_W) < left) continue
          if (node.x > right) continue
          if (node.y + (node.h || 0) < top) continue
          if (node.y > bottom) continue
          ids.push(node.id)
        }
        const key = ids.join('|')
        if (visibleRef.current === key) return
        visibleRef.current = key
        setVisibleIds(ids)
      }, [])

      // ── 视图：只碰 DOM，不触发 React 重渲染 ──
      const applyView = useCallback(() => {
        const layer = layerRef.current
        const stage = stageRef.current
        if (!layer || !stage) return
        const view = viewRef.current
        // 用 zoom 而不是 scale：zoom 会重新排版，卡片里的文字按最终字号重新栅格化，
        // scale 则是先按 1x 画好再整体拉伸，缩小/放大都会发虚。
        const zoomText = view.zoom.toFixed(4)
        if (layer.style.zoom !== zoomText) layer.style.zoom = zoomText
        // zoom 已把坐标系乘过 zoom，translate 需要除回去，保证屏幕位移仍是 view.x/view.y
        layer.style.transform = 'translate(' + (view.x / view.zoom).toFixed(2) + 'px,' + (view.y / view.zoom).toFixed(2) + 'px)'
        const dot = Math.round(28 * view.zoom)
        const size = Math.max(2, Math.min(48, dot))
        const unit = Math.max(1, Math.round(size / 2))
        stage.style.backgroundSize = unit * 8 + 'px ' + unit * 8 + 'px'
        stage.style.backgroundPosition = view.x + 'px ' + view.y + 'px'
        // 每帧最多算一次可见集合
        if (!visibleFrame.current) {
          visibleFrame.current = window.requestAnimationFrame(() => {
            visibleFrame.current = 0
            computeVisible()
          })
        }
      }, [computeVisible])

      useEffect(
        () => () => {
          if (visibleFrame.current) window.cancelAnimationFrame(visibleFrame.current)
          visibleFrame.current = 0
        },
        [],
      )

      // 卡片增删、拖动落点、窗口尺寸变化都要重算可见集合
      useEffect(() => {
        computeVisible()
      }, [nodes, computeVisible])

      useEffect(() => {
        const onResize = () => computeVisible()
        window.addEventListener('resize', onResize)
        return () => window.removeEventListener('resize', onResize)
      }, [computeVisible])

      const commitView = useCallback(() => {
        writeStore(nodesRef.current, viewRef.current)
      }, [])

      // ── 单张图的动作：移除 / 下载 / 另存为 / 删除 ──

      const dropNode = useCallback((file, opts) => {
        const options = opts || {}
        const name = fileOfUrl(file)
        const next = nodesRef.current.filter((node) => node.file !== name)
        setNodes(next)
        writeStore(next, viewRef.current)
        setSelected(null)
        setConfirming(null)
        if (!options.hide) return
        const list = readHidden()
        if (list.includes(name)) return
        const merged = list.concat(name)
        writeHidden(merged)
        setHidden(merged)
      }, [])

      const fileHref = useCallback((file, download) => {
        const name = fileOfUrl(file)
        return API + '/file/' + encodeURIComponent(name) + (download ? '?download=1' : '')
      }, [])

      const downloadImage = useCallback(
        (file) => {
          const name = fileOfUrl(file)
          const anchor = document.createElement('a')
          anchor.href = fileHref(name, true)
          anchor.download = name
          anchor.click()
          setStatus({ kind: 'ok', text: '已交给浏览器下载：' + name })
        },
        [fileHref],
      )

      const saveImageAs = useCallback(
        async (file) => {
          const name = fileOfUrl(file)
          let blob
          try {
            const response = await fetch(fileHref(name, false))
            if (!response.ok) throw new Error('HTTP ' + response.status)
            blob = await response.blob()
          } catch (error) {
            setStatus({ kind: 'error', text: '取图失败：' + (error.message || error) })
            return
          }
          // 有文件选择器就走「另存为」，让用户自己挑目录与文件名
          if (typeof window.showSaveFilePicker === 'function') {
            try {
              const handle = await window.showSaveFilePicker({
                suggestedName: name,
                types: [{ description: 'PNG 图片', accept: { 'image/png': ['.png'] } }],
              })
              const writable = await handle.createWritable()
              await writable.write(blob)
              await writable.close()
              setStatus({ kind: 'ok', text: '已另存为：' + handle.name })
              return
            } catch (error) {
              if (error && error.name === 'AbortError') return // 用户自己取消的
              /* 挑不了目录就退回下载，别让这张图卡住 */
            }
          }
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = name
          anchor.click()
          window.setTimeout(() => URL.revokeObjectURL(url), 5000)
          setStatus({ kind: 'ok', text: '这个环境没有文件选择器，已转为下载' })
        },
        [fileHref],
      )

      // ── 软删除 + 撤销条 ────────────────────────────────────────────────
      /** 记一条可撤销记录：6 秒后自动收起（回收站 30 天兜底） */
      const pushUndo = useCallback((entry) => {
        const token = ++undoSeq.current
        setUndo({ ...entry, token })
        window.setTimeout(() => {
          setUndo((current) => (current && current.token === token ? null : current))
        }, 6000)
      }, [])

      /** 把刚删掉的文件从 output/.trash 搬回来，并按原坐标放回画布 */
      const undoDelete = useCallback(async () => {
        const entry = undoRef.current
        if (!entry) return
        setUndo(null)
        try {
          if (entry.ids && entry.ids.length > 0) {
            await api('/restore', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ids: entry.ids }),
            })
          }
        } catch (error) {
          setStatus({ kind: 'error', text: '撤销失败：' + error.message })
          return
        }
        const saved = Array.isArray(entry.nodes) ? entry.nodes : []
        if (saved.length > 0) {
          const known = new Set(nodesRef.current.map((node) => node.file))
          const restored = saved
            .filter((item) => !known.has(item.file))
            .map((item) => ({
              id: 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
              file: item.file,
              x: item.x,
              y: item.y,
              w: item.w,
              h: item.h,
              prompt: item.prompt || '',
              ratio: item.ratio || '',
              quality: item.quality || '',
              cfg: item.cfg,
              seed: item.seed,
              mtime: item.mtime || Date.now(),
            }))
          if (restored.length > 0) {
            const next = nodesRef.current.concat(restored)
            setNodes(next)
            writeStore(next, viewRef.current)
          }
          // 撤回来的图不该还躺在「已从画布移除」名单里
          const stored = readHidden()
          const pruned = stored.filter((name) => !saved.some((item) => item.file === name))
          if (pruned.length !== stored.length) {
            writeHidden(pruned)
            setHidden(pruned)
          }
        }
        setStatus({
          kind: 'ok',
          text: '已恢复' + (saved.length > 1 ? ' ' + saved.length + ' 张' : '这张图'),
        })
      }, [])

      const deleteImage = useCallback(
        async (file) => {
          const name = fileOfUrl(file)
          const node = nodesRef.current.find((item) => item.file === name) || null
          let trashId = ''
          try {
            const result = await api('/delete', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ file: name, soft: true }),
            })
            trashId = result && result.trashId ? String(result.trashId) : ''
          } catch (error) {
            setStatus({ kind: 'error', text: '删除失败：' + error.message })
            return
          }
          dropNode(name, {})
          const list = readHidden()
          if (list.includes(name)) {
            const merged = list.filter((item) => item !== name)
            writeHidden(merged)
            setHidden(merged)
          }
          setConfirming(null)
          pushUndo({
            ids: trashId ? [trashId] : [],
            nodes: node ? [node] : [],
            label: '已删除 1 张 · 30 天内可在回收站恢复',
          })
          setStatus({ kind: 'ok', text: '已移到回收站：' + name })
        },
        [dropNode, pushUndo],
      )

      // ── 批量操作（框选 / Ctrl 点选之后） ──
      const pickMany = useCallback((ids) => {
        const set = new Set(ids)
        return nodesRef.current.filter((node) => set.has(node.id))
      }, [])

      const removeMany = useCallback((list) => {
        if (list.length === 0) return
        const files = new Set(list.map((node) => node.file))
        const next = nodesRef.current.filter((node) => !files.has(node.file))
        setNodes(next)
        writeStore(next, viewRef.current)
        setSelected(null)
        setSelectedIds([])
        setStatus({ kind: 'ok', text: '已从画布移除 ' + files.size + ' 张（磁盘文件保留）' })
      }, [])

      const deleteMany = useCallback(async (list) => {
        if (list.length === 0) return
        let removed = 0
        const failed = []
        const ids = []
        for (const node of list) {
          const name = fileOfUrl(node.file)
          try {
            const result = await api('/delete', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ file: name, soft: true }),
            })
            if (result && result.trashId) ids.push(String(result.trashId))
            removed += 1
          } catch (error) {
            failed.push(name)
          }
        }
        const files = new Set(list.map((node) => node.file))
        const next = nodesRef.current.filter((node) => !files.has(node.file))
        setNodes(next)
        writeStore(next, viewRef.current)
        setSelected(null)
        setSelectedIds([])
        setConfirming(null)
        setBatchConfirming(false)
        if (removed > 0) {
          pushUndo({
            ids,
            nodes: list.filter((node) => !failed.includes(fileOfUrl(node.file))),
            label: '已删除 ' + removed + ' 张 · 30 天内可在回收站恢复',
          })
        }
        setStatus(
          failed.length > 0
            ? {
                kind: 'error',
                text: '已移到回收站 ' + removed + ' 张，失败 ' + failed.length + ' 张：' + failed.slice(0, 2).join('、'),
              }
            : { kind: 'ok', text: '已移到回收站 ' + removed + ' 张' },
        )
      }, [pushUndo])

      const downloadMany = useCallback(
        (list) => {
          if (list.length === 0) return
          list.forEach((node, index) => {
            window.setTimeout(() => downloadImage(node.file), index * 250)
          })
          setStatus({
            kind: 'ok',
            text: '开始下载 ' + list.length + ' 张，浏览器可能提示「允许下载多个文件」',
          })
        },
        [downloadImage],
      )

      const purgeOlderThan = useCallback(
        (days) => {
          const cutoff = Date.now() - days * 86400000
          const old = nodesRef.current.filter((node) => (node.mtime || 0) < cutoff)
          if (old.length === 0) {
            setStatus({ kind: 'idle', text: '没有早于 ' + days + ' 天的图' })
            return
          }
          const input = window.prompt(
            '要删除 ' + old.length + ' 张早于 ' + days + ' 天的图片吗？输入 DELETE 确认：',
            '',
          )
          if (input !== 'DELETE') return
          void deleteMany(old)
        },
        [deleteMany],
      )

      const zoomAt = useCallback(
        (factor, clientX, clientY) => {
          const stage = stageRef.current
          if (!stage) return
          const rect = stage.getBoundingClientRect()
          const px = clientX - rect.left
          const py = clientY - rect.top
          const view = viewRef.current
          const before = toWorld(view, px, py)
          const next = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM)
          if (next === view.zoom) return
          view.zoom = next
          view.x = px - before.x * next
          view.y = py - before.y * next
          applyView()
        },
        [applyView],
      )

      const fitAll = useCallback(
        (list) => {
          const items = list || nodesRef.current
          const stage = stageRef.current
          if (!stage) return
          const rect = stage.getBoundingClientRect()
          if (!items.length) {
            viewRef.current = { x: 0, y: 0, zoom: 0.6 }
            applyView()
            commitView()
            return
          }
          let minX = Infinity
          let minY = Infinity
          let maxX = -Infinity
          let maxY = -Infinity
          for (const node of items) {
            minX = Math.min(minX, node.x)
            minY = Math.min(minY, node.y)
            maxX = Math.max(maxX, node.x + (node.w || CARD_W))
            maxY = Math.max(maxY, node.y + (node.h || CARD_W))
          }
          const pad = 80
          const zoom = clamp(
            Math.min((rect.width - pad) / Math.max(1, maxX - minX), (rect.height - pad) / Math.max(1, maxY - minY)),
            MIN_ZOOM,
            1,
          )
          viewRef.current = {
            zoom,
            x: (rect.width - (maxX - minX) * zoom) / 2 - minX * zoom,
            y: (rect.height - (maxY - minY) * zoom) / 2 - minY * zoom,
          }
          applyView()
          commitView()
        },
        [applyView, commitView],
      )

      const focusNode = useCallback(
        (node) => {
          const stage = stageRef.current
          if (!stage) return
          const rect = stage.getBoundingClientRect()
          const view = viewRef.current
          const zoom = clamp(Math.min(rect.width / (node.w + 240), rect.height / (node.h + 240)), MIN_ZOOM, 1.4)
          view.zoom = zoom
          view.x = rect.width / 2 - (node.x + node.w / 2) * zoom
          view.y = rect.height / 2 - (node.y + node.h / 2) * zoom
          applyView()
          commitView()
        },
        [applyView, commitView],
      )

      // ── 右键菜单 ─────────────────────────────────────────────────────────
      const [menu, setMenu] = useState(null)

      const openMenu = useCallback((event, kind, file) => {
        event.preventDefault()
        event.stopPropagation()
        setMenu({
          x: Math.min(event.clientX, Math.max(8, window.innerWidth - 232)),
          y: Math.min(event.clientY, Math.max(8, window.innerHeight - 320)),
          kind,
          file: file || null,
        })
      }, [])

      /** 100%：以视口中心为锚还原原始比例 */
      const zoomReset = useCallback(() => {
        const stage = stageRef.current
        if (!stage) return
        const rect = stage.getBoundingClientRect()
        const view = viewRef.current
        const worldX = (rect.width / 2 - view.x) / view.zoom
        const worldY = (rect.height / 2 - view.y) / view.zoom
        view.zoom = 1
        view.x = rect.width / 2 - worldX
        view.y = rect.height / 2 - worldY
        applyView()
        commitView()
        computeVisible()
      }, [applyView, commitView, computeVisible])

      /** 按接近正方形的网格重排（新图只会往右排，久了就是一条长龙） */
      const layoutGrid = useCallback(() => {
        const list = nodesRef.current
        if (list.length === 0) {
          setStatus({ kind: 'idle', text: '画布上还没有图片' })
          return
        }
        const GAP = 32
        const cellW = Math.max(...list.map((node) => node.w))
        const cellH = Math.max(...list.map((node) => node.h))
        const cols = Math.max(1, Math.ceil(Math.sqrt(list.length)))
        const ordered = [...list].sort((a, b) => (a.id < b.id ? -1 : 1))
        const next = ordered.map((node, index) => ({
          ...node,
          x: 40 + (index % cols) * (cellW + GAP),
          y: 40 + Math.floor(index / cols) * (cellH + GAP),
        }))
        setNodes(next)
        writeStore(next, viewRef.current)
        // 位置刚变，等这一帧渲染完再算可见集，否则仍在按旧坐标裁剪
        requestAnimationFrame(() => computeVisible())
        setStatus({ kind: 'idle', text: `已按 ${cols} 列重新排列 ${next.length} 张` })
      }, [computeVisible])

      const copyPrompt = useCallback(async (text) => {
        try {
          await navigator.clipboard.writeText(text || '')
          setStatus({ kind: 'idle', text: '提示词已复制到剪贴板' })
        } catch (error) {
          setStatus({ kind: 'error', text: '复制失败：浏览器拒绝了剪贴板访问' })
        }
      }, [])

      // ── 布局存档：导出/导入纯前端 JSON（file → 坐标），不占宿主路由 ──────────
      const exportLayout = useCallback(() => {
        const list = nodesRef.current.map((node) => ({ file: node.file, x: node.x, y: node.y }))
        const payload = {
          version: 1,
          kind: 'tlcomfyui-canvas-layout',
          savedAt: new Date().toISOString(),
          view: viewRef.current ? { x: viewRef.current.x, y: viewRef.current.y, zoom: viewRef.current.zoom } : null,
          nodes: list,
        }
        const stampText = new Date()
          .toLocaleString('sv-SE')
          .replace(/[: ]/g, '-')
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = 'canvas-layout-' + stampText + '.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
        setStatus({ kind: 'ok', text: `布局已导出（${list.length} 张）` })
      }, [])

      const importLayout = useCallback(() => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'application/json,.json'
        input.onchange = async () => {
          const picked = input.files && input.files[0]
          if (!picked) return
          let data
          try {
            data = JSON.parse(await picked.text())
          } catch (error) {
            setStatus({ kind: 'error', text: '导入失败：不是合法的 JSON' })
            return
          }
          const incoming = Array.isArray(data && data.nodes) ? data.nodes : []
          if (!incoming.length) {
            setStatus({ kind: 'error', text: '导入失败：文件里没有布局数据' })
            return
          }
          const byFile = new Map()
          for (const item of incoming) {
            const name = String((item && item.file) || '')
            if (!name) continue
            byFile.set(name, { x: Number(item.x) || 0, y: Number(item.y) || 0 })
          }
          let hit = 0
          const next = nodesRef.current.map((node) => {
            const spot = byFile.get(node.file)
            if (!spot) return node
            hit += 1
            return { ...node, x: spot.x, y: spot.y }
          })
          if (!hit) {
            setStatus({ kind: 'error', text: '导入失败：文件里的图当前画布上都没有' })
            return
          }
          setNodes(next)
          requestAnimationFrame(() => computeVisible())
          setStatus({ kind: 'ok', text: `已回填 ${hit} 张的位置（缺失 ${incoming.length - hit} 张已跳过）` })
        }
        input.click()
      }, [computeVisible])

      // 点别处 / 滚轮 / 缩放 / 关窗口都收起菜单；点在菜单内部不算「别处」
      useEffect(() => {
        if (!menu) return undefined
        const close = (event) => {
          const target = event && event.target
          if (target && target.closest && target.closest('.tlc-menu')) return
          setMenu(null)
        }
        window.addEventListener('pointerdown', close, true)
        window.addEventListener('wheel', close, true)
        window.addEventListener('resize', close)
        window.addEventListener('keydown', close)
        return () => {
          window.removeEventListener('pointerdown', close, true)
          window.removeEventListener('wheel', close, true)
          window.removeEventListener('resize', close)
          window.removeEventListener('keydown', close)
        }
      }, [menu])

      // ── 合并画廊：旧图保位置，新图排到右侧 ──
      const mergeGallery = useCallback(
        (images, opts) => {
          const options = opts || {}
          const previous = nodesRef.current
          const byFile = new Map(previous.map((node) => [node.file, node]))
          const keep = []
          const incoming = []

          // 「从画布移除」过的图不再自动摆回来（文件还在磁盘上，重启也记住）
          const visible = images.filter((image) => !hiddenRef.current.includes(fileOfUrl(image.file)))

          for (const image of visible) {
            const file = fileOfUrl(image.file)
            const existing = byFile.get(file)
            if (existing) {
              const view = image.width > 0 ? image : existing
              keep.push({
                ...existing,
                url: image.url || existing.url,
                w: existing.w || cardSize(view).w,
                h: existing.h || cardSize(view).h,
                prompt: image.prompt || existing.prompt,
                ratio: image.ratio || existing.ratio,
                seed: image.seed || existing.seed || 0,
                quality: image.quality || existing.quality || '',
                cfg: image.cfg || existing.cfg || 0,
                width: image.width || existing.width,
                height: image.height || existing.height,
                mtime: image.mtime || existing.mtime,
              })
              byFile.delete(file)
            } else {
              incoming.push(image)
            }
          }

          // 服务端已经没有的图也留着：画布是记忆，不是缓存
          for (const leftover of byFile.values()) keep.push(leftover)

          if (!incoming.length) {
            setNodes(keep)
            writeStore(keep, viewRef.current)
            return keep
          }

          let maxX = 0
          for (const node of keep) maxX = Math.max(maxX, node.x + (node.w || CARD_W))
          let y = 0
          const created = incoming.map((image, index) => {
            const size = cardSize(image)
            const node = {
              id: 'n-' + fileOfUrl(image.file),
              file: fileOfUrl(image.file),
              url: image.url,
              x: options.fresh ? 0 : maxX + GAP,
              y: options.fresh ? 0 : y + index * (size.h + GAP),
              w: size.w,
              h: size.h,
              width: image.width || 0,
              height: image.height || 0,
              prompt: image.prompt || '',
              ratio: image.ratio || '',
              seed: image.seed || 0,
              quality: image.quality || '',
              cfg: image.cfg || 0,
              mtime: image.mtime || Date.now(),
            }
            return node
          })

          const merged = keep.concat(created)
          setNodes(merged)
          writeStore(merged, viewRef.current)
          return merged
        },
        [],
      )

      const refreshGallery = useCallback(
        async (opts) => {
          try {
            const data = await api('/gallery')
            const merged = mergeGallery(data.images || [], opts)
            if (!viewRef.current.initialized && (opts == null || opts.fit !== false)) {
              viewRef.current.initialized = true
              fitAll(merged)
            }
            // 把合并后的节点数组一起带出去：轮询回来要按 file 找新图，不能再拿 /gallery 的响应对象当数组用
            return { ...data, nodes: merged }
          } catch (error) {
            setStatus({ kind: 'error', text: '读不到出图列表：' + error.message })
            return null
          }
        },
        [fitAll, mergeGallery],
      )

      /** 把监护状态写进两处（state 给渲染、ref 给回调里读最新值） */
      // ── 放大：本地 Canvas 重采样 → POST /save-image 落盘 → 挂回画布 ──
      const upscaleNode = useCallback(
        async (node, preset) => {
          if (!node || upscalingRef.current) return
          const target = UPSCALE_PRESETS[preset] || UPSCALE_PRESETS['4k']
          upscalingRef.current = true
          setUpscaling({ file: node.file, label: target.label })
          setStatus({ kind: 'busy', text: '正在放大到 ' + target.label + '…（本地重采样，不经过 ComfyUI）' })
          try {
            const image = await loadImageForUpscale(fileHref(node.file))
            const sourceW = image.naturalWidth || image.width
            const sourceH = image.naturalHeight || image.height
            if (!sourceW || !sourceH) throw new Error('读不到原图尺寸')
            const longEdge = Math.max(sourceW, sourceH)
            const wanted = target.edge ? target.edge : Math.round(longEdge * target.factor)
            if (wanted <= longEdge * 1.02) {
              throw new Error('原图已经是 ' + sourceW + '×' + sourceH + '，不小于 ' + target.label)
            }
            if (wanted > MAX_UPSCALE_EDGE) throw new Error('超过画布渲染上限 ' + MAX_UPSCALE_EDGE + 'px')
            const scale = wanted / longEdge
            const width = Math.round(sourceW * scale)
            const height = Math.round(sourceH * scale)
            // 让出一次事件循环，先把「正在放大」画出来再阻塞重采样
            await new Promise((resolve) => setTimeout(resolve, 16))
            const dataUrl = resampleImage(image, width, height)
            const saved = await api('/save-image', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: dataUrl,
                source: node.file,
                label: target.label,
                scale: Number(scale.toFixed(3)),
              }),
            })
            await refreshGallery({ fit: false })
            const placed = (nodesRef.current || []).find((item) => item.file === saved.file)
            if (placed) {
              const rest = { ...placed, x: node.x + (node.w || 360) + 48, y: node.y }
              setNodes((prev) => {
                const next = prev.map((item) => (item.file === saved.file ? rest : item))
                writeStore(next, viewRef.current)
                return next
              })
              setSelected(placed.id)
              focusNode(rest)
            }
            setStatus({
              kind: 'ok',
              text:
                '已放大到 ' + saved.width + '×' + saved.height +
                '（' + target.label + '，' + formatBytes(saved.bytes) + '）',
            })
          } catch (error) {
            setStatus({ kind: 'error', text: '放大失败：' + error.message })
          } finally {
            upscalingRef.current = false
            setUpscaling(null)
          }
        },
        [fileHref, focusNode, refreshGallery],
      )

      /**
       * 重绘放大：把原图切成瓦片，逐片送 /images/edits 让模型补细节，再在前端拼回去。
       *
       * 与 upscaleNode 的本质区别：插值放大不产生信息（所以看着还是糊），这条路每次调用
       * 都是模型在原图基础上重新画一遍，细节是真的多了。代价是慢（每片 20~40 秒）且贵
       * （4K 4 次、8K 9 次调用），相邻瓦片还可能有轻微风格差 —— 羽化能压住接缝，压不住全部。
       */
      const redrawUpscale = useCallback(
        async (node, preset) => {
          if (!node || upscalingRef.current) return
          const target = UPSCALE_PRESETS[preset] || UPSCALE_PRESETS['4k']
          const tiles = REDRAW_TILES[target.key] || 2
          upscalingRef.current = true
          setUpscaling({ file: node.file, label: '重绘 ' + target.label })
          try {
            const image = await loadImageForUpscale(fileHref(node.file))
            const sourceW = image.naturalWidth || image.width
            const sourceH = image.naturalHeight || image.height
            if (!sourceW || !sourceH) throw new Error('读不到原图尺寸')
            const longEdge = Math.max(sourceW, sourceH)
            const wanted = target.edge ? target.edge : Math.round(longEdge * target.factor)
            if (wanted <= longEdge * 1.02) {
              throw new Error('原图已经是 ' + sourceW + '×' + sourceH + '，不小于 ' + target.label)
            }
            if (wanted > MAX_UPSCALE_EDGE) throw new Error('超过画布渲染上限 ' + MAX_UPSCALE_EDGE + 'px')
            const scale = wanted / longEdge
            const outW = Math.round(sourceW * scale)
            const outH = Math.round(sourceH * scale)

            const out = document.createElement('canvas')
            out.width = outW
            out.height = outH
            const ctx = out.getContext('2d')
            ctx.imageSmoothingEnabled = true
            ctx.imageSmoothingQuality = 'high'
            // 先铺一层插值底：万一某片失败，成品至少还是完整的
            ctx.drawImage(image, 0, 0, outW, outH)

            const basePrompt = String(node.prompt || '').trim()
            const prompt =
              (basePrompt || 'keep the composition unchanged') +
              '，在保持原构图、人物特征、配色与光影完全不变的前提下补充细节与材质，高清，不要新增或删除任何元素'

            let done = 0
            for (let row = 0; row < tiles; row += 1) {
              for (let col = 0; col < tiles; col += 1) {
                setStatus({
                  kind: 'busy',
                  text: '重绘放大 ' + (done + 1) + '/' + (tiles * tiles) + '（' + target.label + '，每片约 20~40 秒）',
                })
                const sx = Math.round((col * sourceW) / tiles)
                const sy = Math.round((row * sourceH) / tiles)
                const ex = Math.round(((col + 1) * sourceW) / tiles)
                const ey = Math.round(((row + 1) * sourceH) / tiles)
                const tileW = ex - sx
                const tileH = ey - sy
                const answer = await api('/api-edit', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    image: cropToDataUrl(image, sx, sy, tileW, tileH),
                    prompt,
                    size: nearestApiSize(tileW, tileH),
                    model: apiModel || undefined,
                    provider: apiProvider || undefined,
                  }),
                })
                const pieceImage = await loadImageForUpscale(answer.data)
                const dx = Math.round(sx * scale)
                const dy = Math.round(sy * scale)
                const dw = Math.round(tileW * scale)
                const dh = Math.round(tileH * scale)
                const piece = document.createElement('canvas')
                piece.width = dw
                piece.height = dh
                const pieceCtx = piece.getContext('2d')
                pieceCtx.imageSmoothingEnabled = true
                pieceCtx.imageSmoothingQuality = 'high'
                pieceCtx.drawImage(pieceImage, 0, 0, dw, dh)
                featherTile(piece, Math.max(12, Math.round(Math.min(dw, dh) * 0.08)), {
                  left: col > 0,
                  right: col < tiles - 1,
                  top: row > 0,
                  bottom: row < tiles - 1,
                })
                ctx.drawImage(piece, dx, dy)
                done += 1
              }
            }

            sharpenCanvas(out, UPSCALE_SHARPEN * 0.5)
            setStatus({ kind: 'busy', text: '拼接完成，正在保存 ' + outW + '×' + outH + '…' })
            const saved = await api('/save-image', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: out.toDataURL('image/png'),
                source: node.file,
                label: 'AI 重绘 ' + target.label,
                scale: Number(scale.toFixed(3)),
              }),
            })
            await refreshGallery({ fit: false })
            const placed = (nodesRef.current || []).find((item) => item.file === saved.file)
            if (placed) {
              const rest = { ...placed, x: node.x + (node.w || 360) + 48, y: node.y }
              setNodes((prev) => {
                const next = prev.map((item) => (item.file === saved.file ? rest : item))
                writeStore(next, viewRef.current)
                return next
              })
              setSelected(placed.id)
              focusNode(rest)
            }
            setStatus({
              kind: 'ok',
              text:
                '已重绘放大到 ' + saved.width + '×' + saved.height +
                '（' + tiles * tiles + ' 片拼接，' + formatBytes(saved.bytes) + '）',
            })
          } catch (error) {
            setStatus({ kind: 'error', text: '重绘放大失败：' + error.message })
          } finally {
            upscalingRef.current = false
            setUpscaling(null)
          }
        },
        [apiModel, fileHref, focusNode, refreshGallery],
      )

      const applyComfy = useCallback((state) => {
        if (!state || typeof state !== 'object') return state
        comfyRef.current = state
        setComfy(state)
        return state
      }, [])

      /** 拉一次 /comfyui（会真探 /system_stats，所以外部关掉也能立刻反映） */
      const refreshComfy = useCallback(async () => {
        try {
          return applyComfy(await api('/comfyui'))
        } catch {
          return null
        }
      }, [applyComfy])

      /**
       * 启动 ComfyUI 并轮询进度。
       *
       * 不直接 await /comfyui/start：那个请求要等到端口真的应答（本机 20~60s），
       * 期间画布拿不到任何进度。这里把它当"点火"，随后每 900ms 读一次 /comfyui，
       * 于是进度条能一路从"拉起进程"走到"就绪"。
       */
      const startComfy = useCallback(
        async (opts) => {
          const options = opts || {}
          if (comfyBusy && !options.force) return comfyRef.current && comfyRef.current.phase === 'ready'
          setComfyBusy(true)
          setStatus({ kind: 'busy', text: '正在启动 ComfyUI…' })
          api('/comfyui/start', { method: 'POST' }).then(applyComfy).catch(() => {})
          const deadline = Date.now() + 240000
          let last = comfyRef.current
          while (Date.now() < deadline) {
            await sleep(900)
            const state = await refreshComfy()
            if (!state) continue
            last = state
            if (state.phase === 'ready' || state.phase === 'error' || state.phase === 'stopped') break
          }
          setComfyBusy(false)
          const ready = Boolean(last && last.phase === 'ready')
          if (ready) {
            setStatus({ kind: 'ok', text: 'ComfyUI 已就绪' })
            if (options.generateAfter) return 'ready'
          } else {
            setStatus({
              kind: 'error',
              text: 'ComfyUI 没起来：' + ((last && (last.error || last.detail)) || '超时'),
            })
          }
          return ready
        },
        [applyComfy, comfyBusy, refreshComfy],
      )

      const stopComfy = useCallback(async () => {
        if (comfyBusy) return
        setComfyBusy(true)
        setStatus({ kind: 'busy', text: '正在关闭 ComfyUI…' })
        try {
          applyComfy(await api('/comfyui/stop', { method: 'POST' }))
          setStatus({ kind: 'ok', text: 'ComfyUI 已关闭' })
        } catch (error) {
          setStatus({ kind: 'error', text: '关闭失败：' + error.message })
        } finally {
          setComfyBusy(false)
          setTimeout(() => void refreshComfy(), 400)
        }
      }, [applyComfy, comfyBusy, refreshComfy])

      // ── 初始化 ──
      useEffect(() => {
        let alive = true
        applyView()
        ;(async () => {
          try {
            const meta = await api('/config')
            if (!alive) return
            setConfig(meta)
            setRatio(meta.defaultAspectRatio || '9:16')
            setSteps(meta.steps || 25)
            if (typeof meta.cfg === 'number' && meta.cfg > 0) setCfg(meta.cfg)
            setQuality(meta.defaultQuality || '2k')
            // 监护状态随 /config 一起回来，省一次往返；autoStart 决定出图前要不要自动拉起
            if (meta.comfy) applyComfy(meta.comfy)
            autoStartRef.current = meta.autoStartComfy !== false
            setStatus({
              kind: 'idle',
              text: meta.busy ? 'ComfyUI 正在跑别的任务' : '就绪 · ' + (meta.outputDir || ''),
            })
          } catch (error) {
            if (!alive) return
            setStatus({ kind: 'error', text: '画布端点没响应：' + error.message })
          }
          if (!alive) return
          const data = await refreshGallery()
          if (!alive) return
          if (data && data.busy) setBusy(true)
          else if (data) setBusy(false)
        })()
        return () => {
          alive = false
        }
      }, [applyComfy, applyView, refreshGallery])

      // 视图恢复：上一次的位置
      useEffect(() => {
        const stored = initial.current.view
        if (stored && typeof stored.zoom === 'number') {
          viewRef.current = {
            x: Number(stored.x) || 0,
            y: Number(stored.y) || 0,
            zoom: clamp(Number(stored.zoom) || 0.5, MIN_ZOOM, MAX_ZOOM),
            initialized: true,
          }
          applyView()
        }
      }, [applyView])

      useEffect(() => {
        selectedIdsRef.current = selectedIds
      }, [selectedIds])

      useEffect(() => {
        const node = nodesRef.current.find((item) => item.id === selected) || null
        if (!node) {
          setRepaint(null)
          return
        }
        setRepaint({
          prompt: node.prompt || '',
          ratio: node.ratio || '9:16',
          quality: node.quality || (config && config.defaultQuality) || '2k',
          cfg: typeof node.cfg === 'number' ? node.cfg : (config && config.cfg) || 2.5,
          steps: config && typeof config.steps === 'number' ? config.steps : 25,
        })
      }, [selected, config])

      // ── 拖动与滚轮 ──
      const onPointerDown = useCallback(
        (event) => {
          if (event.button !== 0) return
          const nodeEl = event.target.closest && event.target.closest('[data-node-id]')
          if (nodeEl) {
            const id = nodeEl.getAttribute('data-node-id')
            const node = nodesRef.current.find((item) => item.id === id)
            if (!node) return
            setSelected(id)
            // Ctrl / Cmd / Shift 点选 = 加进多选集合；普通点击 = 只选这一张
            const additive = event.shiftKey || event.metaKey || event.ctrlKey
            setSelectedIds((prev) => {
              if (additive) return prev.includes(id) ? prev.filter((item) => item !== id) : prev.concat(id)
              return prev.length === 1 && prev[0] === id ? prev : [id]
            })
            const view = viewRef.current
            dragRef.current = {
              mode: 'node',
              id,
              startX: event.clientX,
              startY: event.clientY,
              originX: node.x,
              originY: node.y,
              zoom: view.zoom,
              el: nodeEl,
            }
            event.preventDefault()
            return
          }
          // 空白处拖拽：框选模式（或按住 Shift）拉框多选，否则平移画布
          if (marqueeMode || event.shiftKey) {
            const stage = stageRef.current
            const rect = stage ? stage.getBoundingClientRect() : { left: 0, top: 0 }
            const start = { x0: event.clientX - rect.left, y0: event.clientY - rect.top, additive: event.shiftKey }
            marqueeRef.current = { ...start, x1: start.x0, y1: start.y0 }
            setMarquee({ ...start, x1: start.x0, y1: start.y0 })
            event.preventDefault()
            return
          }
          dragRef.current = {
            mode: 'pan',
            startX: event.clientX,
            startY: event.clientY,
            originX: viewRef.current.x,
            originY: viewRef.current.y,
          }
          setSelected(null)
          setSelectedIds([])
          event.preventDefault()
        },
        [marqueeMode],
      )

      useEffect(() => {
        const move = (event) => {
          if (marqueeRef.current) {
            const stage = stageRef.current
            const rect = stage ? stage.getBoundingClientRect() : { left: 0, top: 0 }
            const next = { ...marqueeRef.current, x1: event.clientX - rect.left, y1: event.clientY - rect.top }
            marqueeRef.current = next
            setMarquee(next)
            return
          }
          const drag = dragRef.current
          if (!drag) return
          const dx = event.clientX - drag.startX
          const dy = event.clientY - drag.startY
          if (drag.mode === 'pan') {
            viewRef.current.x = drag.originX + dx
            viewRef.current.y = drag.originY + dy
            applyView()
            return
          }
          const x = drag.originX + dx / drag.zoom
          const y = drag.originY + dy / drag.zoom
          if (drag.el) drag.el.style.left = x + 'px'
          if (drag.el) drag.el.style.top = y + 'px'
          dragRef.current.nx = x
          dragRef.current.ny = y
        }
        const up = () => {
          const frame = marqueeRef.current
          if (frame) {
            marqueeRef.current = null
            setMarquee(null)
            const left = Math.min(frame.x0, frame.x1)
            const top = Math.min(frame.y0, frame.y1)
            const right = Math.max(frame.x0, frame.x1)
            const bottom = Math.max(frame.y0, frame.y1)
            // 点一下（没拖动）不算框选，免得误清空选择
            if (right - left > 4 && bottom - top > 4) {
              const view = viewRef.current
              const wx0 = (left - view.x) / view.zoom
              const wy0 = (top - view.y) / view.zoom
              const wx1 = (right - view.x) / view.zoom
              const wy1 = (bottom - view.y) / view.zoom
              const hits = nodesRef.current
                .filter(
                  (node) =>
                    node.x < wx1 && node.x + node.w > wx0 && node.y < wy1 && node.y + node.h > wy0,
                )
                .map((node) => node.id)
              setSelectedIds((prev) =>
                frame.additive ? Array.from(new Set(prev.concat(hits))) : hits,
              )
              if (hits.length === 1) setSelected(hits[0])
              setStatus({ kind: 'idle', text: '框选到 ' + hits.length + ' 张' })
            }
            return
          }
          const drag = dragRef.current
          if (!drag) return
          dragRef.current = null
          if (drag.mode === 'node' && typeof drag.nx === 'number') {
            const next = nodesRef.current.map((node) =>
              node.id === drag.id ? { ...node, x: drag.nx, y: drag.ny } : node,
            )
            setNodes(next)
            writeStore(next, viewRef.current)
          } else if (drag.mode === 'pan') {
            commitView()
          }
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
        return () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
      }, [applyView, commitView])

      useEffect(() => {
        const stage = stageRef.current
        if (!stage) return
        const wheel = (event) => {
          event.preventDefault()
          if (event.ctrlKey || event.metaKey || true) {
            const factor = Math.exp(-event.deltaY * 0.0015)
            zoomAt(factor, event.clientX, event.clientY)
          }
          commitView()
        }
        stage.addEventListener('wheel', wheel, { passive: false })
        return () => stage.removeEventListener('wheel', wheel)
      }, [zoomAt, commitView])

      // ── 键盘：Esc 关详情，Delete 从画布移除（只碰画布，不删文件） ──
      useEffect(() => {
        const onKey = (event) => {
          const target = event.target
          const typing =
            target &&
            (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
          if (typing) return
          // Ctrl/⌘ + S：导出当前布局 JSON（不拦截宿主保存时用 preventDefault 明确接管）
          if ((event.ctrlKey || event.metaKey) && !event.shiftKey && (event.key === 's' || event.key === 'S')) {
            event.preventDefault()
            exportLayout()
            return
          }
          // Ctrl/⌘ + Z：撤销上一条删除（只有撤销条还在的时候才接管）
          if ((event.ctrlKey || event.metaKey) && !event.shiftKey && (event.key === 'z' || event.key === 'Z')) {
            if (undoRef.current) {
              event.preventDefault()
              void undoDelete()
              return
            }
          }
          // Shift + Delete：删除磁盘文件（进回收站，可撤销）
          if (
            (event.key === 'Delete' || event.key === 'Backspace') &&
            event.shiftKey &&
            selectedIdsRef.current.length > 1
          ) {
            event.preventDefault()
            void deleteMany(pickMany(selectedIdsRef.current))
            return
          }
          if ((event.key === 'Delete' || event.key === 'Backspace') && event.shiftKey) {
            const current = nodesRef.current.find((node) => node.id === selected)
            if (!current) return
            event.preventDefault()
            void deleteImage(current.file)
            return
          }
          if ((event.key === 'Delete' || event.key === 'Backspace') && selectedIdsRef.current.length > 1) {
            event.preventDefault()
            removeMany(pickMany(selectedIdsRef.current))
            return
          }
          if (event.key === 'Escape') {
            setSelected(null)
            setConfirming(null)
            setSelectedIds([])
            return
          }
          if (event.key === 'Delete' || event.key === 'Backspace') {
            const current = nodesRef.current.find((node) => node.id === selected)
            if (!current) return
            event.preventDefault()
            dropNode(current.file, { hide: true })
            setStatus({ kind: 'idle', text: '已从画布移除（文件仍在磁盘上）' })
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [selected, dropNode, undoDelete, deleteImage, deleteMany, pickMany, exportLayout])

      // ── 生图 ──
      const poll = useCallback(
        async (jobId, startedAt) => {
          for (;;) {
            await new Promise((resolve) => window.setTimeout(resolve, POLL_MS))
            let job
            try {
              job = await api('/job?id=' + encodeURIComponent(jobId))
            } catch (error) {
              setBusy(false)
              setStatus({ kind: 'error', text: '查询任务失败：' + error.message })
              return
            }
            if (job.state === 'running' || job.state === 'queued') {
              const step = job.progress || {}
              const total = typeof step.max === 'number' ? step.max : 0
              const done = typeof step.value === 'number' ? step.value : 0
              if (total > 0) setProgress({ value: Math.min(done, total), max: total })
              const queued = job.state === 'queued'
              setStatus({
                kind: 'busy',
                text: queued
                  ? '排队中 · API 最多同时跑 3 张'
                  : (job.engine === 'api' ? 'API 生成中' : '生成中') +
                    (total > 0 ? ' · ' + Math.min(done + 1, total) + '/' + total + ' 步' : '') +
                    ' · ' + formatDuration(job.elapsedMs) +
                    (total > 0 ? '' : job.engine === 'api' ? '（1K 约 20 秒，4K/8K 1~3 分钟）' : '（本机 4K 约 3-5 分钟）'),
              })
              continue
            }
            if (job.state === 'failed') {
              setBusy(false)
              setProgress({ value: 0, max: 0 })
              const detail = job.error || {}
              const why = detail.hint || detail.message || '生成失败'
              setStatus({
                kind: 'error',
                text:
                  why +
                  ' · 可直接再点「生成」重试' +
                  (detail.code ? '（错误码 ' + detail.code + '）' : ''),
              })
              return
            }
            setBusy(false)
            setProgress({ value: 0, max: 0 })
            const result = job.result || {}
            setStatus({
              kind: 'ok',
              text: '出图完成 · ' + (result.width || '?') + '×' + (result.height || '?') + ' · ' + formatDuration(result.elapsedMs),
            })
            const refreshed = await refreshGallery({ fit: false })
            // 新图放到当前视口中央，并聚焦它
            const file = fileOfUrl(result.url || result.file || '')
            const list = (refreshed && Array.isArray(refreshed.nodes) ? refreshed.nodes : null) || nodesRef.current || []
            const target = list.find((node) => node.file === file)
            if (target) {
              const stage = stageRef.current
              const rect = stage ? stage.getBoundingClientRect() : null
              const view = viewRef.current
              let placed = target
              if (rect) {
                const world = toWorld(view, rect.width / 2, rect.height / 2)
                placed = { ...target, x: world.x - target.w / 2, y: world.y - target.h / 2 }
                const next = list.map((node) => (node.id === target.id ? placed : node))
                setNodes(next)
                writeStore(next, viewRef.current)
              }
              setSelected(placed.id)
            }
            return
          }
        },
        [refreshGallery],
      )

      // 图生图 / 按提示词改图：拿选中这张当底图交给 /img2img，回来的成品落到它右边并选中。
      // 与「放大」不同，这条会让模型真的重画一遍，画幅/模型沿用工具栏当前的设置。
      const editWithPrompt = useCallback(
        async (node, text) => {
          if (!node || editingRef.current) return
          const promptText = String(text || '').trim()
          if (!promptText) {
            setStatus({ kind: 'error', text: '先写一句要怎么改' })
            return
          }
          editingRef.current = true
          setEditing(true)
          setStatus({ kind: 'busy', text: '正在按提示词改图（约 20~60 秒）…' })
          try {
            const saved = await api('/img2img', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                source: node.file,
                prompt: promptText,
                provider: apiProvider,
                model: apiModel,
                aspectRatio: ratio,
                quality,
              }),
            })
            await refreshGallery({ fit: false })
            const fresh = (nodesRef.current || []).find((item) => item.file === saved.file)
            if (fresh) {
              const placed = { ...fresh, x: node.x + (node.w || 360) + 48, y: node.y }
              const list = nodesRef.current.map((item) => (item.id === placed.id ? placed : item))
              setNodes(list)
              writeStore(list, viewRef.current)
              setSelected(placed.id)
            }
            setStatus({
              kind: 'ok',
              text: '已改好：' + saved.width + '×' + saved.height + '（' + (saved.model || '未知模型') + '）',
            })
            setEditPrompt('')
          } catch (error) {
            const message = (error && error.message) || '改图失败'
            setStatus({ kind: 'error', text: message })
          } finally {
            editingRef.current = false
            setEditing(false)
          }
        },
        [apiModel, apiProvider, quality, ratio, refreshGallery],
      )

      // override 用于「同种子再画一张」：把那张图的 prompt / 画幅 / 档位 / seed 原样带回去
      const generate = useCallback(async (override) => {
        const options = override && typeof override === 'object' ? override : {}
        const text = String(options.prompt !== undefined ? options.prompt : prompt).trim()
        if (!text) {
          setStatus({ kind: 'error', text: '先写一句提示词' })
          return
        }
        const apiInfo = config && config.engines && config.engines.api ? config.engines.api : null
        const useApi = (options.engine || engine) === 'api'
        if (useApi && (!apiInfo || !apiInfo.available)) {
          setStatus({ kind: 'error', text: (apiInfo && apiInfo.hint) || '宿主里的 API 生图不可用' })
          return
        }
        const payload = {
          engine: useApi ? 'api' : 'comfy',
          prompt: text,
          aspectRatio: options.ratio || effectiveRatio,
          quality: options.quality || quality,
        }
        if (useApi) {
          const provider = apiProvider || (apiInfo && apiInfo.provider) || ''
          if (provider) payload.provider = provider
          const model = String(options.model || apiModel || (apiInfo && apiInfo.defaultModel) || '')
          if (model) payload.model = model
        } else {
          payload.steps = options.steps || steps
          payload.cfg = typeof options.cfg === 'number' ? options.cfg : cfg
        }
        const negativeText = String(
          options.negative !== undefined ? options.negative : negative,
        ).trim()
        if (negativeText) payload.negativePrompt = negativeText
        if (!useApi && typeof options.seed === 'number' && options.seed > 0) payload.seed = options.seed
        // 图生图：source 是 output 目录里的图片名，宿主会把它推进 ComfyUI 的 input/
        // API 引擎（gpt-image）没有 source 入参，这条只在本地引擎生效
        if (!useApi && typeof options.source === 'string' && options.source.length > 0) {
          payload.source = options.source
          if (typeof options.strength === 'number') payload.strength = options.strength
        }
        // 懒启动：ComfyUI 没开就先拉起来（autoStartComfy 默认开）。
        // 监护不可用（comfy === null）时直接照旧提交，让宿主返回 offline 分类错误。
        const comfyState = comfyRef.current
        if (!useApi && autoStartRef.current && comfyState && comfyState.phase !== 'ready') {
          const ready = await startComfy({ force: true })
          if (!ready) {
            setBusy(false)
            return
          }
        }
        setBusy(true)
        setStatus({
          kind: 'busy',
          text: useApi
            ? '已提交给 API' + (payload.model ? '（' + payload.model + '）' : '') + '，1K 约 20-40 秒，大图 1~3 分钟…'
            : payload.seed
              ? '用同一个 seed 再出一张…'
              : '已提交，等待 ComfyUI 接管…',
        })
        try {
          const started = await api('/paint', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          setStatus({
            kind: 'busy',
            text: useApi ? 'API 生成中 · 1K 约 20-40 秒，大图 1~3 分钟' : '生成中 · 0s（本机 4K 约 3-5 分钟）',
          })
          await poll(started.id)
        } catch (error) {
          setBusy(false)
          setStatus({ kind: 'error', text: error.message })
        }
      }, [poll, prompt, negative, effectiveRatio, steps, cfg, quality, startComfy, engine, apiModel, config])

      /** 调宿主 /optimize 让模型把当前提示词扩写成「正向 + 反向」 */
      const optimize = useCallback(async () => {
        const text = prompt.trim()
        if (!text) {
          setStatus({ kind: 'error', text: '先写一句提示词再优化' })
          return
        }
        setOptimizing(true)
        setOptimizeError('')
        setStatus({ kind: 'busy', text: '正在让模型扩写提示词…' })
        try {
          const result = await api('/optimize', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt: text,
              negativePrompt: negative.trim() || undefined,
              ratio: effectiveRatio,
              quality,
            }),
          })
          setOptimized({ positive: result.positive, negative: result.negative })
          setStatus({
            kind: 'ok',
            text: '提示词已优化 · ' + (result.provider || '') + '/' + (result.model || ''),
          })
        } catch (error) {
          setOptimizeError(error.message || '优化失败')
          setStatus({ kind: 'error', text: '优化失败：' + (error.message || '') })
        } finally {
          setOptimizing(false)
        }
      }, [prompt, negative, effectiveRatio, quality])

      const applyOptimizedPositive = useCallback(() => {
        if (optimized && optimized.positive) setPrompt(optimized.positive)
      }, [optimized])

      const applyOptimizedNegative = useCallback(() => {
        if (optimized && optimized.negative) setNegative(optimized.negative)
      }, [optimized])

      const applyOptimizedBoth = useCallback(() => {
        if (!optimized) return
        if (optimized.positive) setPrompt(optimized.positive)
        if (optimized.negative) setNegative(optimized.negative)
      }, [optimized])

      // 切提供商：先切本地配置里的模型清单，再问网关要一次「真正能生图的模型」
      const switchProvider = useCallback(async (nextId) => {
        const providers =
          config && config.engines && config.engines.api && Array.isArray(config.engines.api.providers)
            ? config.engines.api.providers
            : []
        const next = providers.find((item) => item && item.id === nextId) || null
        setApiProvider(nextId)
        setApiModel((next && next.defaultModel) || '')
        setLiveModels(null)
        try {
          const data = await api('/api-models?provider=' + encodeURIComponent(nextId))
          if (data && Array.isArray(data.models) && data.models.length > 0) {
            setLiveModels({ provider: nextId, models: data.models })
            if (data.source === 'gateway') {
              setStatus('info', '已从 ' + nextId + ' 发现 ' + data.models.length + ' 个生图模型（共 ' + (data.total || 0) + ' 个模型）')
            } else if (data.error) {
              setStatus('warn', '网关模型清单不可用：' + data.error + '（仍可用 profile 里声明的模型）')
            }
          }
        } catch (error) {
          setStatus('warn', '网关模型清单探测失败：' + (error && error.message ? error.message : String(error)))
        }
      }, [config])

      // ── 渲染 ──
      const stageStyle = {
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        cursor: dragRef.current && dragRef.current.mode === 'pan' ? 'grabbing' : 'grab',
        backgroundImage:
          background === 'dot'
            ? 'radial-gradient(circle, var(--dsw-alias-border-l1) 1px, transparent 1px)'
            : 'linear-gradient(var(--dsw-alias-border-l1) 1px, transparent 1px), linear-gradient(90deg, var(--dsw-alias-border-l1) 1px, transparent 1px)',
        backgroundRepeat: 'repeat',
        // bg-base 在带壁纸的主题里是透明的，画布底必须用不透明的 surface 层
        backgroundColor: 'var(--dsw-alias-bg-layer-1)',
      }

      // 出图期间暂停全站 CSS 动画：皮肤的动态壁纸、粒子尽量别跟 GPU 抢
      useEffect(() => {
        const body = document.body
        if (!body) return undefined
        body.classList.toggle('tlcomfyui-busy', busy)
        return () => body.classList.remove('tlcomfyui-busy')
      }, [busy])

      // ── 筛选 → 可见集合 ──
      // 必须在 toolbar 之前算：toolbar 的筛选行要读 matched，
      // 放在后面会踩 const 的 TDZ（Cannot access 'matched' before initialization），
      // slot 组件一抛错整块面板就白屏。
      const matched = useMemo(() => {
        const needle = query.trim().toLowerCase()
        return nodes.filter((node) => {
          if (qualityFilter && (node.quality || '') !== qualityFilter) return false
          if (ratioFilter && (node.ratio || '') !== ratioFilter) return false
          if (!needle) return true
          const haystack = ((node.prompt || '') + ' ' + (node.file || '')).toLowerCase()
          return haystack.includes(needle)
        })
      }, [nodes, query, qualityFilter, ratioFilter])

      const visibleSet = useMemo(() => (visibleIds ? new Set(visibleIds) : null), [visibleIds])
      const shown = visibleSet ? matched.filter((node) => visibleSet.has(node.id)) : matched
      const selectedNodes = useMemo(
        () => nodes.filter((node) => selectedIds.includes(node.id)),
        [nodes, selectedIds],
      )

      // 优化结果面板：正向/反向各一段，各自有「填入」按钮（用户要的是「可以直接选择填入」）
      const optimizePanel = optimized
        ? h(
            'div',
            { className: 'tlc-optimized' },
            h(
              'div',
              { className: 'tlc-optimized-head' },
              h('span', { className: 'tlc-optimized-title' }, '优化结果'),
              h(
                'button',
                { className: 'tlc-icon-button', title: '关闭', onClick: () => setOptimized(null) },
                h(IconClose, { size: 14 }),
              ),
            ),
            h(
              'div',
              { className: 'tlc-optimized-field' },
              h('span', { className: 'tlc-optimized-label' }, '正向'),
              h('p', { className: 'tlc-optimized-text' }, optimized.positive),
              h(
                'button',
                { className: 'tlc-button tlc-small', onClick: applyOptimizedPositive },
                '填入正向',
              ),
            ),
            h(
              'div',
              { className: 'tlc-optimized-field' },
              h('span', { className: 'tlc-optimized-label' }, '反向'),
              h('p', { className: 'tlc-optimized-text' }, optimized.negative),
              h(
                'button',
                { className: 'tlc-button tlc-small', onClick: applyOptimizedNegative },
                '填入反向',
              ),
            ),
            h(
              'div',
              { className: 'tlc-optimized-actions' },
              h(
                'button',
                { className: 'tlc-button tlc-primary tlc-small', onClick: applyOptimizedBoth },
                '两条都填',
              ),
            ),
          )
        : null

      const optimizeErrorPanel = optimizeError
        ? h(
            'div',
            { className: 'tlc-optimized tlc-optimized-error' },
            h('span', null, optimizeError),
          )
        : null

      /* ---------- 局部重绘：在图上涂遮罩 → 上传 → 走 /paint 的 mask 分支 ---------- */

      const openMaskEditor = useCallback((file) => {
        if (!file) {
          setStatus({ kind: 'error', text: '没拿到要重绘的文件名，先在画布上点一张图' })
          return
        }
        maskDrawRef.current = { drawing: false, last: null }
        setBrushErase(false)
        setMaskEdit({ file })
      }, [])

      const closeMaskEditor = useCallback(() => setMaskEdit(null), [])

      /** 画布像素坐标（与 CSS 尺寸无关，缩放靠 rect 换算） */
      const maskPoint = (event) => {
        const canvas = maskCanvasRef.current
        if (!canvas) return null
        const rect = canvas.getBoundingClientRect()
        if (!rect.width || !rect.height) return null
        return {
          x: ((event.clientX - rect.left) / rect.width) * canvas.width,
          y: ((event.clientY - rect.top) / rect.height) * canvas.height,
        }
      }

      const maskStroke = (from, to) => {
        const canvas = maskCanvasRef.current
        const context = canvas && canvas.getContext('2d')
        if (!canvas || !context) return
        context.lineCap = 'round'
        context.lineJoin = 'round'
        context.lineWidth = brushSize
        context.strokeStyle = '#ffffff'
        // 橡皮用 destination-out 擦掉已画的白色，导出时那片区域仍是「保留」
        context.globalCompositeOperation = brushErase ? 'destination-out' : 'source-over'
        context.beginPath()
        context.moveTo(from.x, from.y)
        context.lineTo(to.x, to.y)
        context.stroke()
        context.globalCompositeOperation = 'source-over'
      }

      const maskPointerDown = (event) => {
        const point = maskPoint(event)
        if (!point) return
        event.preventDefault()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        maskDrawRef.current = { drawing: true, last: point }
        maskStroke(point, point)
      }

      const maskPointerMove = (event) => {
        const state = maskDrawRef.current
        if (!state.drawing) return
        const point = maskPoint(event)
        if (!point) return
        maskStroke(state.last, point)
        state.last = point
      }

      const maskPointerUp = () => {
        maskDrawRef.current.drawing = false
      }

      const clearMask = () => {
        const canvas = maskCanvasRef.current
        const context = canvas && canvas.getContext('2d')
        if (!canvas || !context) return
        context.clearRect(0, 0, canvas.width, canvas.height)
      }

      // 打开编辑器时按图片尺寸铺一张画布（长边压到 1280，6GB 机器上 4K 遮罩没必要）
      useEffect(() => {
        if (!maskEdit) return
        const canvas = maskCanvasRef.current
        if (!canvas) return
        let cancelled = false
        const image = new Image()
        image.onload = () => {
          if (cancelled) return
          const longest = Math.max(image.naturalWidth, image.naturalHeight) || 1
          const factor = Math.min(1, 1280 / longest)
          canvas.width = Math.max(64, Math.round(image.naturalWidth * factor))
          canvas.height = Math.max(64, Math.round(image.naturalHeight * factor))
          const context = canvas.getContext('2d')
          if (context) context.clearRect(0, 0, canvas.width, canvas.height)
        }
        image.src = fileHref(maskEdit.file, false)
        return () => {
          cancelled = true
        }
      }, [maskEdit, fileHref])

      /** 把涂好的选区导出成黑白 PNG（黑=保留、白=重绘），上传后直接发起重绘 */
      const submitMask = async () => {
        const canvas = maskCanvasRef.current
        if (!canvas || !maskEdit || maskBusy) return
        setMaskBusy(true)
        try {
          const flat = document.createElement('canvas')
          flat.width = canvas.width
          flat.height = canvas.height
          const context = flat.getContext('2d')
          if (!context) throw new Error('遮罩合成失败')
          context.fillStyle = '#000000'
          context.fillRect(0, 0, flat.width, flat.height)
          context.drawImage(canvas, 0, 0)

          const blob = await new Promise((resolve) => flat.toBlob(resolve, 'image/png'))
          if (!blob) throw new Error('遮罩导出失败')
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result || ''))
            reader.onerror = () => reject(new Error('遮罩读取失败'))
            reader.readAsDataURL(blob)
          })

          const uploaded = await api('/mask', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: dataUrl }),
          })
          const maskFile = uploaded && uploaded.file
          if (!maskFile) throw new Error('遮罩上传没有返回文件名')

          const draft = repaint || {}
          setMaskEdit(null)
          generate({
            prompt: draft.prompt || prompt,
            ratio: draft.ratio || effectiveRatio,
            quality: draft.quality || quality,
            cfg: draft.cfg || cfg,
            steps: draft.steps || steps,
            source: maskEdit.file,
            mask: maskFile,
            strength: imgStrength,
          })
        } catch (error) {
          setStatus({ kind: 'error', text: '局部重绘失败：' + (error.message || error) })
        } finally {
          setMaskBusy(false)
        }
      }

      const maskOverlay =
        maskEdit === null
          ? null
          : h(
              'div',
              { className: 'tlc-mask-overlay' },
              h(
                'div',
                { className: 'tlc-mask-panel' },
                h(
                  'div',
                  { className: 'tlc-mask-head' },
                  h('span', { className: 'tlc-mask-title' }, '局部重绘 · 涂出要改的区域'),
                  h(
                    'button',
                    {
                      className: 'tlc-icon-button',
                      title: '关闭（不重绘）',
                      onClick: closeMaskEditor,
                    },
                    h(IconClose, { size: 14 }),
                  ),
                ),
                h(
                  'div',
                  { className: 'tlc-mask-stage' },
                  // 底图放在流里当尺寸基准：stage 收缩到图片盒，画布绝对定位后再 100% 贴合，
                  // 这样「画布像素 ≈ 显示像素」不需要任何 JS 量尺寸，也不会因为 max-height 裁切而拉伸。
                  h('img', {
                    className: 'tlc-mask-photo',
                    src: fileHref(maskEdit.file, false),
                    alt: '待重绘的图',
                    draggable: false,
                    // 画布位图尺寸跟着底图走：onLoad 里直接定，不依赖 useEffect 的执行时机
                    onLoad: (event) => {
                      const image = event.currentTarget
                      const canvas = maskCanvasRef.current
                      if (!canvas || !image.naturalWidth) return
                      const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight))
                      canvas.width = Math.round(image.naturalWidth * scale)
                      canvas.height = Math.round(image.naturalHeight * scale)
                    },
                    onError: () => setStatus({ kind: 'error', text: '遮罩底图加载失败：' + maskEdit.file }),
                  }),
                  h('canvas', {
                    ref: maskCanvasRef,
                    className: 'tlc-mask-canvas',
                    onPointerDown: maskPointerDown,
                    onPointerMove: maskPointerMove,
                    onPointerUp: maskPointerUp,
                    onPointerCancel: maskPointerUp,
                  }),
                ),
                h(
                  'div',
                  { className: 'tlc-mask-tools' },
                  h('span', { className: 'tlc-mask-label' }, '笔刷'),
                  h('input', {
                    className: 'tlc-range',
                    type: 'range',
                    min: 8,
                    max: 200,
                    step: 4,
                    value: brushSize,
                    onChange: (event) => setBrushSize(Number(event.target.value) || 48),
                  }),
                  h('span', { className: 'tlc-mask-value' }, String(brushSize)),
                  h(
                    'button',
                    {
                      className: 'tlc-button' + (brushErase ? ' is-on' : ''),
                      title: '橡皮：擦掉已经涂的区域',
                      onClick: () => setBrushErase((prev) => !prev),
                    },
                    h(IconHide, { size: 14 }),
                    h('span', null, brushErase ? '橡皮（开）' : '橡皮'),
                  ),
                  h(
                    'button',
                    { className: 'tlc-button', title: '清空选区', onClick: clearMask },
                    h(IconRefresh, { size: 14 }),
                    h('span', null, '清空'),
                  ),
                  h('span', { className: 'tlc-mask-label' }, '强度'),
                  h('input', {
                    className: 'tlc-range',
                    type: 'range',
                    min: 0.05,
                    max: 1,
                    step: 0.05,
                    value: imgStrength,
                    title: '1 = 选区彻底重画，越小越贴近原图',
                    onChange: (event) => setImgStrength(Number(event.target.value) || 0.55),
                  }),
                  h('span', { className: 'tlc-mask-value' }, imgStrength.toFixed(2)),
                  h(
                    'button',
                    {
                      className: 'tlc-button tlc-primary',
                      disabled: maskBusy || busy,
                      onClick: submitMask,
                    },
                    h(IconSpark, { size: 14 }),
                    h('span', null, maskBusy ? '提交中…' : '重绘选区'),
                  ),
                ),
              ),
            )

      // 主题里的 ratios 标签本身带 "9:16 (Portrait …)" 前缀，去掉后可能为空 —— 空就不要拼出「9:16 · 」
      const ratioLabelOf = (key, tag) => {
        const clean = String(tag || '')
          .replace(/^[\d:\s]+/, '')
          .trim()
        return clean ? key + ' · ' + clean : key
      }

      // ── 引擎 / 模型（/config.engines）──────────────────────────────────
      const apiInfo = config && config.engines && config.engines.api ? config.engines.api : null
      const apiAvailable = !!(apiInfo && apiInfo.available)
      const apiModels = apiInfo && Array.isArray(apiInfo.models) ? apiInfo.models : []
      // 与后端 sizeForRatio 同款算法：长边取画质档（1k 1024 / 2k 2048 / 4k 3840 / 8k 7680），另一边按比例换算
      const apiLongEdges = (apiInfo && apiInfo.longEdges) || { '1k': 1024, '2k': 2048, '4k': 3840, '8k': 7680 }
      const apiMaxEdge = Number((apiInfo && apiInfo.maxEdge) || 8192)
      const apiTargetSize = (ratioKey, qualityKey) => {
        const matched = /^(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)$/.exec(String(ratioKey || '1:1').trim())
        let value = 1
        if (matched) {
          const w = Number(matched[1])
          const h = Number(matched[2])
          if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) value = w / h
        }
        const tier = String(qualityKey || '2k').toLowerCase()
        const longEdge = Number(apiLongEdges[tier]) || Number(apiLongEdges['2k']) || 2048
        const snap = (input) => Math.max(256, Math.min(apiMaxEdge, Math.round(input / 16) * 16))
        let width = value >= 1 ? snap(longEdge) : snap(longEdge * value)
        let height = value >= 1 ? snap(longEdge / value) : snap(longEdge)
        // 只做硬上限截断（8192），不再按面积夹 —— 实测 7680×4320 原样可出
        let clamped = false
        if (width > apiMaxEdge || height > apiMaxEdge) {
          const k = apiMaxEdge / Math.max(width, height)
          width = snap(width * k)
          height = snap(height * k)
          clamped = true
        }
        return { width: width, height: height, clamped: clamped, longEdge: longEdge, text: width + '×' + height }
      }
      const apiDefaultModel = apiInfo && apiInfo.defaultModel
        ? String(apiInfo.defaultModel)
        : apiModels[0]
          ? String(apiModels[0].id)
          : ''
      const activeModel = apiModel || apiDefaultModel
      const apiProviders = (apiInfo && Array.isArray(apiInfo.providers) ? apiInfo.providers : []).filter(
        (item) => item && item.id,
      )
      const activeProviderId =
        apiProvider || (apiInfo && apiInfo.provider) || (apiProviders[0] && apiProviders[0].id) || 'gpt-image'
      const activeProvider = apiProviders.find((item) => item.id === activeProviderId) || null
      const modelOptions =
        liveModels && liveModels.provider === activeProviderId && Array.isArray(liveModels.models) && liveModels.models.length > 0
          ? liveModels.models
          : activeProvider && Array.isArray(activeProvider.models) && activeProvider.models.length > 0
            ? activeProvider.models
            : apiModels.map((item) => ({ id: item.id, label: item.label || item.id }))
      const capSuffix = (item) => {
        if (!item) return ''
        if (item.supports8k) return ' · 可 8K'
        if (typeof item.maxEdge === 'number' && item.maxEdge > 0) return ' · ≤' + item.maxEdge
        if (item.capText && /未知/.test(String(item.capText))) return ''
        return ''
      }
      const activeCap = modelOptions.find((item) => item.id === activeModel) || null
      const engineRow = h(
        'div',
        { className: 'tlc-toolbar-row tlc-engine-row' },
        h('span', { className: 'tlc-field-label' }, '引擎'),
        h(
          'div',
          { className: 'tlc-seg', role: 'group', 'aria-label': '生图引擎' },
          h(
            'button',
            {
              className: 'tlc-seg-btn' + (engine === 'comfy' ? ' is-active' : ''),
              'aria-pressed': engine === 'comfy',
              title: '本地 ComfyUI：慢但免费，参数全可调',
              onClick: () => {
                setEngine('comfy')
                // 8K 档只有 API 引擎给得起，回到本地时退回 4K 避免必然的 400
                setQuality((current) => (current === '8k' ? '4k' : current))
              },
            },
            '本地',
          ),
          h(
            'button',
            {
              className: 'tlc-seg-btn' + (engine === 'api' ? ' is-active' : ''),
              'aria-pressed': engine === 'api',
              disabled: !apiAvailable,
              title: apiAvailable
                ? 'API（' + (apiInfo.provider || 'gpt-image') + '）：1K 约 15 秒、4K 45-75 秒、8K 70-170 秒，尺寸按画幅算'
                : (apiInfo && apiInfo.hint) || '宿主里没有可用的 API 生图',
              onClick: () => setEngine('api'),
            },
            'API',
          ),
        ),
        engine === 'api' && apiProviders.length > 1
          ? h(
              'label',
              {
                className: 'tlc-field',
                title: '提供商来自 DSH profile 的 providers 段（含 baseURL 与 apiKeyEnv）；缺密钥的会置灰',
              },
              h('span', null, '提供商'),
              h(
                'select',
                {
                  className: 'tlc-input tlc-select tlc-provider',
                  value: activeProviderId,
                  onChange: (event) => {
                    void switchProvider(event.target.value)
                  },
                },
                apiProviders.map((item) =>
                  h(
                    'option',
                    { key: item.id, value: item.id, disabled: !item.available },
                    item.id + (item.available ? '' : '（缺 ' + (item.keyEnv || 'key') + '）'),
                  ),
                ),
              ),
            )
          : null,
        engine === 'api' && modelOptions.length > 0
          ? h(
              'label',
              { className: 'tlc-field', title: 'API 引擎下可用的生图模型；后缀是实测/声明的尺寸能力' },
              h('span', null, '模型'),
              h(
                'select',
                {
                  className: 'tlc-input tlc-select tlc-model',
                  value: activeModel,
                  onChange: (event) => setApiModel(event.target.value),
                },
                modelOptions.map((item) =>
                  h('option', { key: item.id, value: item.id }, String(item.label || item.id) + capSuffix(item)),
                ),
              ),
            )
          : null,
        !apiAvailable
          ? h(
              'span',
              { className: 'tlc-engine-state is-warn', title: (apiInfo && apiInfo.hint) || '' },
              'API 未配置',
            )
          : engine === 'api'
            ? h(
                'span',
                {
                  className: 'tlc-size-hint',
                  title:
                    '长边取画质档（1K 1024 / 2K 2048 / 4K 3840 / 8K 7680），另一边按画幅比例换算；' +
                    '超过 8192 才会等比截断。2.5 系列网关只认 1024×1024 / 1024×1536 / 1536×1024，' +
                    '其余尺寸会被换成 1254×1254 —— 出图前会自动改用同族 2.6 型号',
                },
                (() => {
                  const target = apiTargetSize(effectiveRatio, quality)
                  const trio = activeCap && activeCap.sizeMode === 'trio'
                  const capNote = trio
                    ? ' · 该型号只出 1536 长边'
                    : activeCap && activeCap.supports8k
                      ? ' · 该模型可 8K'
                      : activeCap && typeof activeCap.maxEdge === 'number' && activeCap.maxEdge > 0
                        ? ' · 该模型 ≤' + activeCap.maxEdge
                        : ''
                  return '将请求 ' + target.text + (target.clamped ? ' · 已按 8192 上限截断' : '') + capNote
                })(),
              )
            : null,
      )

      const toolbar = h(
        'div',
        { className: 'tlc-toolbar' },
        engineRow,
        h(
          'div',
          { className: 'tlc-toolbar-row' },
          h('textarea', {
            className: 'tlc-input tlc-prompt',
            placeholder: '描述你想要的画面，例如：黄昏的屋顶，银灰长发的少女回头望向镜头，逆光，电影感',
            value: prompt,
            rows: 3,
            onChange: (event) => setPrompt(event.target.value),
            onKeyDown: (event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault()
                if (!busy) generate()
              }
            },
          }),
        ),
        h(
          'div',
          { className: 'tlc-toolbar-row tlc-prompt-aux' },
          h('textarea', {
            className: 'tlc-input tlc-negative',
            placeholder: '反向提示词（留空 = 用配置里的默认值）',
            value: negative,
            rows: 1,
            onChange: (event) => setNegative(event.target.value),
          }),
          h(
            'button',
            {
              className: 'tlc-button tlc-optimize',
              onClick: () => optimize(),
              disabled: optimizing || busy,
              title: '让宿主模型把描述扩写成「正向 + 反向」两条提示词',
            },
            h(IconSpark, { size: 15 }),
            h('span', null, optimizing ? '优化中…' : 'AI 优化'),
          ),
        ),
        optimizePanel,
        optimizeErrorPanel,
        h(
          'div',
          { className: 'tlc-toolbar-row tlc-toolbar-controls' },
          h(
            'label',
            { className: 'tlc-field', title: '画幅：内置 8 档固定比例，或选「自定义」自己填 W:H' },
            h('span', null, '画幅'),
            h(
            'select',
            {
              className: 'tlc-input tlc-select tlc-ratio',
              value: ratioCustom ? 'custom' : ratio,
              onChange: (event) => {
                const value = event.target.value
                if (value === 'custom') {
                  setRatioCustom(true)
                  return
                }
                setRatioCustom(false)
                setRatio(value)
              },
              title: '画幅：内置 8 档固定比例，或选「自定义」自己填 W:H',
            },
            (config && config.ratios ? Object.keys(config.ratios) : ['9:16', '16:9', '1:1', '3:4', '4:3', '2:3', '3:2', '21:9']).map((key) =>
              // 主题给的标签本身带 "9:16 (Portrait Widescreen)"，去掉重复的档位前缀
              h(
                'option',
                { key, value: key },
                ratioLabelOf(key, config && config.ratios ? config.ratios[key] : ''),
              ),
            ),
            h('option', { key: 'custom', value: 'custom' }, '自定义 · W:H'),
            ),
          ),
          ratioCustom
            ? h('input', {
                className: 'tlc-input tlc-ratio-custom' + (customRatioValid ? '' : ' is-invalid'),
                type: 'text',
                value: customRatio,
                placeholder: '21:9',
                title: '任意比例，例如 21:9 / 5:4 / 2.35:1；总像素由质量档决定，宽高按比例分配',
                onChange: (event) => setCustomRatio(event.target.value),
              })
            : null,
          engine === 'api'
            ? h(
                'span',
                { className: 'tlc-engine-note', title: 'API 引擎下尺寸由画质档 × 画幅推算，步数与强度不适用' },
                '尺寸 ' + apiTargetSize(effectiveRatio, quality).text,
              )
            : [
          h(
            'label',
            { className: 'tlc-field', title: '采样步数' },
            h('span', null, '步数'),
            h('input', {
              className: 'tlc-input tlc-number',
              type: 'number',
              min: 1,
              max: 60,
              value: steps,
              onChange: (event) => setSteps(clamp(Number(event.target.value) || 25, 1, 60)),
            }),
          ),
          h(
            'label',
            { className: 'tlc-field', title: '提示词引导强度（cfg）：低 1.5 最快，高 2.5 最贴提示词' },
            h('span', null, '强度'),
            h(
              'select',
              {
                className: 'tlc-input tlc-select tlc-cfg',
                value: cfgCustom
                  ? 'custom'
                  : cfg === 1.5
                    ? 'low'
                    : cfg === 2
                      ? 'mid'
                      : cfg === 2.5
                        ? 'high'
                        : 'custom',
                onChange: (event) => {
                  const value = event.target.value
                  if (value === 'custom') {
                    setCfgCustom(true)
                    return
                  }
                  setCfgCustom(false)
                  setCfg(value === 'low' ? 1.5 : value === 'mid' ? 2 : 2.5)
                },
              },
              h('option', { key: 'low', value: 'low' }, '低 1.5'),
              h('option', { key: 'mid', value: 'mid' }, '中 2.0'),
              h('option', { key: 'high', value: 'high' }, '高 2.5'),
              h('option', { key: 'custom', value: 'custom' }, '自定义'),
            ),
          ),
          cfgCustom
            ? h('input', {
                className: 'tlc-input tlc-number',
                type: 'number',
                min: 1,
                max: 10,
                step: 0.1,
                value: cfg,
                title: '自定义 cfg（1~10）',
                onChange: (event) => setCfg(clamp(Number(event.target.value) || 2, 1, 10)),
              })
            : null,
              ].filter(Boolean),
          h(
            'label',
            { className: 'tlc-field', title: '出图质量：档位决定底座分辨率与是否 4x 超分' },
            h('span', null, '质量'),
            h(
            'select',
            {
              className: 'tlc-input tlc-select tlc-quality',
              value: quality,
              onChange: (event) => setQuality(event.target.value),
              title: '出图质量：档位决定底座分辨率与是否 4x 超分',
            },
            (config && Array.isArray(config.qualities) && config.qualities.length > 0
              ? config.qualities
              : [
                  { key: '1k', label: '1K 快出', output: '750×1334' },
                  { key: '2k', label: '2K 均衡', output: '1500×2668' },
                  { key: '4k', label: '4K 大图', output: '2164×3848' },
                ]
            ).map((item) =>
              // API 引擎不吃 ComfyUI 的 output 串（那是按 9:16 算死的），只显示档名，尺寸由引擎行提示实时算
              h(
                'option',
                {
                  key: item.key,
                  value: item.key,
                  disabled:
                    (Boolean(item.apiOnly) && engine !== 'api') ||
                    (engine === 'api' && item.key === '8k' && activeCap && activeCap.supports8k === false),
                },
                item.label +
                  (engine === 'api'
                    ? item.key === '8k' && activeCap && activeCap.supports8k === false
                      ? ' · 该模型不给 8K'
                      : ''
                    : ' · ' + (item.apiOnly ? '仅 API' : item.output)),
              ),
            ),
            ),
          ),
          h(
            'button',
            {
              className: 'tlc-button tlc-primary',
              onClick: () => generate(),
              disabled: busy,
              title: 'Ctrl/Cmd + Enter',
            },
            h(IconSpark, { size: 15 }),
            h('span', null, busy ? '生成中…' : '生成'),
          ),
        ),
        h(
          'div',
          { className: 'tlc-toolbar-row tlc-toolbar-filters' },
          h('input', {
            className: 'tlc-input tlc-search',
            type: 'search',
            placeholder: '搜提示词 / 文件名',
            value: query,
            onChange: (event) => setQuery(event.target.value),
          }),
          h(
            'select',
            {
              className: 'tlc-input tlc-select',
              value: qualityFilter,
              onChange: (event) => setQualityFilter(event.target.value),
              title: '按质量档筛选',
            },
            [h('option', { key: '__all', value: '' }, '全部档位')].concat(
              (config && Array.isArray(config.qualities) && config.qualities.length > 0
                ? config.qualities
                : [
                    { key: '1k', label: '1K 快出' },
                    { key: '2k', label: '2K 均衡' },
                    { key: '4k', label: '4K 大图' },
                  ]
              ).map((item) => h('option', { key: item.key, value: item.key }, item.label)),
            ),
          ),
          h(
            'select',
            {
              className: 'tlc-input tlc-select',
              value: ratioFilter,
              onChange: (event) => setRatioFilter(event.target.value),
              title: '按画幅筛选',
            },
            [h('option', { key: '__all', value: '' }, '全部画幅')].concat(
              Array.from(
                new Set([
                  ...(config && config.ratios ? Object.keys(config.ratios) : ['9:16', '16:9', '1:1', '3:4', '4:3']),
                  ...nodes.map((node) => node.ratio).filter(Boolean),
                ]),
              ).map(
                (key) => h('option', { key, value: key }, key),
              ),
            ),
          ),
          query || qualityFilter || ratioFilter
            ? h(
                'button',
                {
                  className: 'tlc-button',
                  onClick: () => {
                    setQuery('')
                    setQualityFilter('')
                    setRatioFilter('')
                  },
                },
                h('span', null, '清空筛选'),
              )
            : null,
          h(
            'button',
            {
              className: 'tlc-button' + (marqueeMode ? ' tlc-primary' : ''),
              onClick: () => setMarqueeMode((value) => !value),
              title: '框选模式：在空白处拖拽拉框多选（也可以按住 Shift 临时框选）',
            },
            h(IconFit, { size: 14 }),
            h('span', null, marqueeMode ? '框选中' : '框选'),
          ),
          h('span', { className: 'tlc-count' }, matched.length + ' / ' + nodes.length + ' 张'),
        ),
        selectedIds.length > 0
          ? h(
              'div',
              { className: 'tlc-toolbar-row tlc-selection-bar' },
              h('span', { className: 'tlc-selection-count' }, '已选 ' + selectedIds.length + ' 张'),
              h(
                'button',
                {
                  className: 'tlc-button',
                  onClick: () => setSelectedIds(matched.map((node) => node.id)),
                },
                h('span', null, '全选筛选结果'),
              ),
              h('button', { className: 'tlc-button', onClick: () => setSelectedIds([]) }, h('span', null, '清空选择')),
              h(
                'button',
                { className: 'tlc-button', onClick: () => downloadMany(pickMany(selectedIds)) },
                h(IconDownload, { size: 14 }),
                h('span', null, '批量下载'),
              ),
              h(
                'button',
                { className: 'tlc-button', onClick: () => removeMany(pickMany(selectedIds)) },
                h(IconHide, { size: 14 }),
                h('span', null, '批量移除'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button is-danger' + (batchConfirming ? ' is-armed' : ''),
                  onClick: () => {
                    if (!batchConfirming) {
                      setBatchConfirming(true)
                      setStatus({
                        kind: 'error',
                        text: '再点一次「确认删除」才会真的删掉磁盘文件（4 秒后复位）',
                      })
                      window.setTimeout(() => setBatchConfirming(false), 4000)
                      return
                    }
                    void deleteMany(pickMany(selectedIds))
                  },
                },
                h(IconTrash, { size: 14 }),
                h(
                  'span',
                  null,
                  batchConfirming ? '确认删除 ' + selectedIds.length + ' 张' : '批量删除',
                ),
              ),
            )
          : null,
      )

      const statusBar = h(
        'div',
        {
          className: 'tlc-status tlc-status-' + status.kind,
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
        },
        h('span', { className: 'tlc-status-dot', 'aria-hidden': true }),
        h('span', null, status.text || '就绪'),
      )

      // ComfyUI 进程胶囊：状态点 + 文案 + 启动/关闭。宿主没给监护时（comfy === null）只显示说明。
      const comfyPhase = comfy ? comfy.phase : 'unknown'
      const comfyText =
        comfyPhase === 'ready'
          ? 'ComfyUI 就绪'
          : comfyPhase === 'starting'
            ? '启动中 ' + Math.round((comfy.progress || 0) * 100) + '%'
            : comfyPhase === 'stopping'
              ? '关闭中…'
              : comfyPhase === 'error'
                ? 'ComfyUI 异常'
                : comfyPhase === 'unknown'
                  ? 'ComfyUI —'
                  : 'ComfyUI 未启动'
      const comfyTip = comfy
        ? [comfy.detail, comfy.error, comfy.pid ? 'pid=' + comfy.pid : '', comfy.installPath || '']
            .filter(Boolean)
            .join('\n')
        : '宿主没有提供进程监护（插件版本过旧）'
      const comfyPill = h(
        'div',
        { className: 'tlc-comfy tlc-comfy-' + comfyPhase, title: comfyTip },
        h('span', { className: 'tlc-comfy-dot', 'aria-hidden': true }),
        h('span', { className: 'tlc-comfy-text' }, comfyText),
        comfyPhase === 'ready' || comfyPhase === 'starting'
          ? h(
              'button',
              { className: 'tlc-comfy-btn', disabled: comfyBusy || comfyPhase === 'stopping', onClick: () => void stopComfy() },
              '关闭',
            )
          : h(
              'button',
              { className: 'tlc-comfy-btn', disabled: comfyBusy || !comfy, onClick: () => void startComfy({ force: true }) },
              '启动',
            ),
      )

      const actions = h(
        'div',
        { className: 'tlc-actions' },
        comfyPill,
        h(
          'button',
          {
            className: 'tlc-icon-button',
            title: '全部装进视口',
            onClick: () => fitAll(),
          },
          h(IconFit, { size: 16 }),
        ),
        h(
          'button',
          {
            className: 'tlc-icon-button',
            title: '按时间顺序重新排列成网格',
            onClick: () => layoutGrid(),
          },
          h(IconGrid, { size: 16 }),
        ),
        h(
          'button',
          {
            className: 'tlc-icon-button',
            title: '重新读取出图目录',
            onClick: () => refreshGallery({ fit: false }),
          },
          h(IconRefresh, { size: 16 }),
        ),
        h(
          'button',
          {
            className: 'tlc-icon-button',
            title: background === 'dot' ? '切换到网格背景' : '切换到点阵背景',
            onClick: () => setBackground(background === 'dot' ? 'grid' : 'dot'),
          },
          h('span', { className: 'tlc-glyph' }, background === 'dot' ? '·' : '#'),
        ),
        h('span', { className: 'tlc-count' }, nodes.length + ' 张'),
      )

      const layers = h(
        'div',
        { ref: layerRef, className: 'tlc-layer', style: { position: 'absolute', left: 0, top: 0, transformOrigin: '0 0' } },
        shown.map((node) =>
          h(
            'div',
            {
              key: node.id,
              'data-node-id': node.id,
              className:
                'tlc-card' +
                (selected === node.id ? ' tlc-card-selected' : '') +
                (selectedIds.includes(node.id) ? ' tlc-card-multi' : ''),
              style: { left: node.x, top: node.y, width: node.w },
              onContextMenu: (event) => {
                setSelected(node.id)
                openMenu(event, 'card', node.file)
              },
            },
            h(
              'div',
              {
                className: 'tlc-card-tools',
                // 不然 pointerdown 会被当成「拖卡片」
                onPointerDown: (event) => event.stopPropagation(),
              },
              h(
                'button',
                {
                  className: 'tlc-icon-button',
                  title: '居中查看',
                  onClick: (event) => {
                    event.stopPropagation()
                    focusNode(node)
                  },
                },
                h(IconFit, { size: 13 }),
              ),
              h(
                'button',
                {
                  className: 'tlc-icon-button',
                  title: '下载',
                  onClick: (event) => {
                    event.stopPropagation()
                    downloadImage(node.file)
                  },
                },
                h(IconDownload, { size: 13 }),
              ),
              h(
                'button',
                {
                  className: 'tlc-icon-button',
                  title: '另存为…',
                  onClick: (event) => {
                    event.stopPropagation()
                    saveImageAs(node.file)
                  },
                },
                h(IconSave, { size: 13 }),
              ),
              h(
                'button',
                {
                  className: 'tlc-icon-button',
                  title: '从画布移除（文件保留）',
                  onClick: (event) => {
                    event.stopPropagation()
                    dropNode(node.file, { hide: true })
                    setStatus({ kind: 'idle', text: '已从画布移除（文件仍在磁盘上）' })
                  },
                },
                h(IconHide, { size: 13 }),
              ),
              h(
                'button',
                {
                  className: 'tlc-icon-button is-danger',
                  title: '删除文件（移入回收站，可撤销）',
                  onClick: (event) => {
                    event.stopPropagation()
                    deleteImage(node.file)
                  },
                },
                h(IconTrash, { size: 13 }),
              ),
            ),
            h('div', { className: 'tlc-card-image', style: { height: node.h } }, h(CardImage, { node })),
            h(
              'div',
              { className: 'tlc-card-meta' },
              h('span', { className: 'tlc-card-title' }, node.prompt ? node.prompt.slice(0, 48) : node.file),
              h(
                'span',
                { className: 'tlc-card-sub' },
                (node.width || 0) + '×' + (node.height || 0) + (node.ratio ? ' · ' + node.ratio : ''),
              ),
            ),
          ),
        ),
      )

      const detailNode = nodes.find((node) => node.id === selected) || null

      const detail = detailNode
        ? h(
            'aside',
            { className: 'tlc-detail' },
            h(
              'div',
              { className: 'tlc-detail-head' },
              h('span', { className: 'tlc-detail-title' }, fileOfUrl(detailNode.file).slice(0, 40)),
              h(
                'button',
                { className: 'tlc-icon-button', onClick: () => setSelected(null), title: '关闭' },
                h(IconClose, { size: 14 }),
              ),
            ),
            h('img', { className: 'tlc-detail-image', src: detailNode.url, alt: detailNode.file }),
            h(
              'dl',
              { className: 'tlc-detail-facts' },
              h('div', null, h('dt', null, '尺寸'), h('dd', null, (detailNode.width || 0) + '×' + (detailNode.height || 0))),
              h('div', null, h('dt', null, '画幅'), h('dd', null, detailNode.ratio || '—')),
              h('div', null, h('dt', null, '质量'), h('dd', null, (detailNode.quality || '—').toUpperCase())),
              h('div', null, h('dt', null, '强度'), h('dd', null, detailNode.cfg || '—')),
              h(
                'div',
                null,
                h('dt', null, '种子'),
                h('dd', null, detailNode.seed ? String(detailNode.seed) : '—'),
              ),
              h('div', null, h('dt', null, '时间'), h('dd', null, new Date(detailNode.mtime || Date.now()).toLocaleString())),
            ),
            detailNode.prompt
              ? h('p', { className: 'tlc-detail-prompt' }, detailNode.prompt)
              : h('p', { className: 'tlc-detail-prompt tlc-muted' }, '（这张图没有留下提示词）'),
            repaint
              ? h(
                  'div',
                  { className: 'tlc-repaint' },
                  h('div', { className: 'tlc-repaint-head' }, h('span', null, '改参数重画')),
                  h('textarea', {
                    className: 'tlc-input tlc-repaint-prompt',
                    rows: 3,
                    value: repaint.prompt,
                    placeholder: '提示词（改完直接重画，不用回上面的输入框）',
                    onChange: (event) => setRepaint({ ...repaint, prompt: event.target.value }),
                  }),
                  h(
                    'div',
                    { className: 'tlc-repaint-row' },
                    h('input', {
                      className: 'tlc-input',
                      type: 'text',
                      value: repaint.ratio,
                      title: '画幅：内置 8 档或任意 W:H（如 21:9）',
                      onChange: (event) => setRepaint({ ...repaint, ratio: event.target.value }),
                    }),
                    h(
                      'select',
                      {
                        className: 'tlc-input tlc-select',
                        value: repaint.quality,
                        title: '质量档',
                        onChange: (event) => setRepaint({ ...repaint, quality: event.target.value }),
                      },
                      (config && Array.isArray(config.qualities) && config.qualities.length > 0
                        ? config.qualities
                        : [
                            { key: '1k', label: '1K 快出' },
                            { key: '2k', label: '2K 均衡' },
                            { key: '4k', label: '4K 大图' },
                          ]
                      ).map((item) => h('option', { key: item.key, value: item.key }, item.label)),
                    ),
                    h('input', {
                      className: 'tlc-input tlc-number',
                      type: 'number',
                      min: 1,
                      max: 10,
                      step: 0.1,
                      value: repaint.cfg,
                      title: '引导强度 cfg（1~10）',
                      onChange: (event) =>
                        setRepaint({ ...repaint, cfg: clamp(Number(event.target.value) || 2.5, 1, 10) }),
                    }),
                    h('input', {
                      className: 'tlc-input tlc-number',
                      type: 'number',
                      min: 1,
                      max: 60,
                      step: 1,
                      value: repaint.steps,
                      title: '采样步数',
                      onChange: (event) =>
                        setRepaint({ ...repaint, steps: Math.round(clamp(Number(event.target.value) || 25, 1, 60)) }),
                    }),
                  ),
                  h(
                    'button',
                    {
                      className: 'tlc-button tlc-primary',
                      disabled: busy || !String(repaint.prompt || '').trim(),
                      onClick: () => {
                        setPrompt(repaint.prompt)
                        setSteps(repaint.steps)
                        setCfg(repaint.cfg)
                        setQuality(repaint.quality)
                        generate({
                          prompt: repaint.prompt,
                          ratio: repaint.ratio,
                          quality: repaint.quality,
                          cfg: repaint.cfg,
                          steps: repaint.steps,
                        })
                      },
                    },
                    h(IconSpark, { size: 14 }),
                    h('span', null, '按这些参数重画'),
                  ),
                  h(
                    'div',
                    { className: 'tlc-img2img' },
                    h('span', { className: 'tlc-img2img-label' }, '以这张图重绘'),
                    h('input', {
                      className: 'tlc-range',
                      type: 'range',
                      min: 0.05,
                      max: 1,
                      step: 0.05,
                      value: imgStrength,
                      title: '重绘强度：1 = 只借构图彻底重画，0.3 左右只改细节',
                      onChange: (event) => setImgStrength(Number(event.target.value) || 0.55),
                    }),
                    h('span', { className: 'tlc-img2img-value' }, imgStrength.toFixed(2)),
                    h(
                      'button',
                      {
                        className: 'tlc-button',
                        disabled: busy || !String(repaint.prompt || '').trim(),
                        title: '把这张图当起点（VAEEncode）重画，强度和提示词一起决定改动幅度',
                        onClick: () => {
                          setPrompt(repaint.prompt)
                          generate({
                            prompt: repaint.prompt,
                            ratio: repaint.ratio,
                            quality: repaint.quality,
                            cfg: repaint.cfg,
                            steps: repaint.steps,
                            source: selected.file,
                            strength: imgStrength,
                          })
                        },
                      },
                      h(IconRefresh, { size: 14 }),
                      h('span', null, '图生图'),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'tlc-img2img' },
                    h('span', { className: 'tlc-img2img-label' }, '局部重绘'),
                    h(
                      'span',
                      { className: 'tlc-mask-hint' },
                      '在图上涂出要改的地方，只重画那一片',
                    ),
                    h(
                      'button',
                      {
                        className: 'tlc-button',
                        disabled: busy,
                        title: '打开遮罩画笔：白色 = 要重画的区域',
                        onClick: () => openMaskEditor(detailNode ? detailNode.file : selected),
                      },
                      h(IconPanel, { size: 14 }),
                      h('span', null, '打开画笔'),
                    ),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'tlc-detail-actions' },
              h(
                'button',
                {
                  className: 'tlc-button',
                  title: '用这张图的 prompt / 画幅 / 档位 / seed 原样再生成一张',
                  onClick: () =>
                    generate({
                      prompt: detailNode.prompt,
                      ratio: detailNode.ratio,
                      quality: detailNode.quality,
                      cfg: detailNode.cfg,
                      seed: detailNode.seed,
                    }),
                  disabled: !detailNode.prompt || busy,
                },
                h(IconSpark, { size: 14 }),
                h('span', null, '同种子再画'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button',
                  onClick: () => {
                    setPrompt(detailNode.prompt || '')
                    setStatus({ kind: 'idle', text: '提示词已带回输入框' })
                  },
                  disabled: !detailNode.prompt,
                },
                h(IconArrow, { size: 14 }),
                h('span', null, '带回输入框'),
              ),
              h(
                'button',
                { className: 'tlc-button', onClick: () => focusNode(detailNode) },
                h(IconFit, { size: 14 }),
                h('span', null, '居中'),
              ),
              h(
                'button',
                { className: 'tlc-button', onClick: () => downloadImage(detailNode.file) },
                h(IconDownload, { size: 14 }),
                h('span', null, '下载'),
              ),
              h(
                'button',
                { className: 'tlc-button', onClick: () => saveImageAs(detailNode.file) },
                h(IconSave, { size: 14 }),
                h('span', null, '另存为…'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button',
                  title: '本地 Canvas 重采样放大到 4K，不经过 ComfyUI、不调用 API',
                  disabled: Boolean(upscaling),
                  onClick: () => upscaleNode(detailNode, '4k'),
                },
                h(IconScale, { size: 14 }),
                h('span', null, upscaling ? '放大中…' : '放大 4K'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button',
                  title: '本地 Canvas 重采样放大到 8K（长边 7680，体积较大）',
                  disabled: Boolean(upscaling),
                  onClick: () => upscaleNode(detailNode, '8k'),
                },
                h(IconScale, { size: 14 }),
                h('span', null, '放大 8K'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button',
                  title: '按瓦片调用 /images/edits 让模型补细节后拼接：真的多信息，但 4 次调用、每次 20~40 秒',
                  disabled: Boolean(upscaling),
                  onClick: () => redrawUpscale(detailNode, '4k'),
                },
                h(IconSpark, { size: 14 }),
                h('span', null, upscaling ? '重绘中…' : '重绘 4K'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button',
                  title: '9 片重绘拼成 8K：最慢，也最接近「真 8K」',
                  disabled: Boolean(upscaling),
                  onClick: () => redrawUpscale(detailNode, '8k'),
                },
                h(IconSpark, { size: 14 }),
                h('span', null, '重绘 8K'),
              ),
              h(
                'div',
                { className: 'tlc-edit-row', key: 'edit-row' },
                h('textarea', {
                  className: 'tlc-input tlc-edit-input',
                  rows: 2,
                  placeholder: '在这张图上改什么？（例：天空换成黄昏，人物姿势保持不动）',
                  value: editPrompt,
                  onChange: (event) => setEditPrompt(event.target.value),
                  onKeyDown: (event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                      event.preventDefault()
                      editWithPrompt(detailNode, editPrompt)
                    }
                  },
                }),
                h(
                  'button',
                  {
                    className: 'tlc-button tlc-primary',
                    title: '把这张当底图交给 /img2img 重画一遍（Ctrl/⌘+Enter）',
                    disabled: editing || !editPrompt.trim(),
                    onClick: () => editWithPrompt(detailNode, editPrompt),
                  },
                  h(IconSpark, { size: 14 }),
                  h('span', null, editing ? '改图中…' : '按提示词改图'),
                ),
              ),              h(
                'button',
                {
                  className: 'tlc-button',
                  onClick: () => {
                    dropNode(detailNode.file, { hide: true })
                    setStatus({ kind: 'idle', text: '已从画布移除（文件仍在磁盘上）' })
                  },
                },
                h(IconHide, { size: 14 }),
                h('span', null, '移除'),
              ),
              h(
                'button',
                {
                  className: 'tlc-button is-danger',
                  title: '移入回收站，可在撤销条或回收站里恢复',
                  onClick: () => deleteImage(detailNode.file),
                },
                h(IconTrash, { size: 14 }),
                h('span', null, '删除文件'),
              ),
            ),
          )
        : null

      // 右键菜单内容：画布空白处与卡片给出两套不同动作
      const menuNode = menu && menu.kind === 'card' ? nodesRef.current.find((node) => node.file === menu.file) : null
      const menuItem = (label, action, opts) => {
        const options = opts || {}
        return h(
          'button',
          {
            key: label,
            className: 'tlc-menu-item' + (options.danger ? ' is-danger' : '') + (options.armed ? ' is-armed' : ''),
            disabled: Boolean(options.disabled),
            onClick: () => {
              setMenu(null)
              action()
            },
          },
          label,
        )
      }
      const menuSep = (key) => h('div', { key, className: 'tlc-menu-sep' })

      const menuView = menu
        ? h(
            'div',
            {
              className: 'tlc-menu',
              style: { left: menu.x, top: menu.y },
              onContextMenu: (event) => event.preventDefault(),
              onPointerDown: (event) => event.stopPropagation(),
            },
            menu.kind === 'card' && menuNode
              ? [
                  h('div', { key: 'head', className: 'tlc-menu-head' }, menuNode.file),
                  menuItem('居中查看', () => focusNode(menuNode)),
                  menuItem('同种子再画', () =>
                    generate({
                      prompt: menuNode.prompt,
                      ratio: menuNode.ratio,
                      quality: menuNode.quality,
                      cfg: menuNode.cfg,
                      seed: menuNode.seed,
                    }),
                    { disabled: busy || !menuNode.prompt },
                  ),
                  menuItem('带回输入框', () => setPrompt(menuNode.prompt || ''), { disabled: !menuNode.prompt }),
                  menuItem('复制提示词', () => copyPrompt(menuNode.prompt), { disabled: !menuNode.prompt }),
                  menuSep('s1'),
                  menuItem(upscaling ? '放大中…' : '放大到 4K', () => upscaleNode(menuNode, '4k'), {
                    disabled: Boolean(upscaling),
                  }),
                  menuItem(upscaling ? '放大中…' : '放大到 8K', () => upscaleNode(menuNode, '8k'), {
                    disabled: Boolean(upscaling),
                  }),
                  menuItem('放大 2×', () => upscaleNode(menuNode, '2x'), { disabled: Boolean(upscaling) }),
                  menuSep('s1c'),
                  menuItem(
                    upscaling ? '重绘中…' : '重绘放大 4K（API 4 次）',
                    () => redrawUpscale(menuNode, '4k'),
                    { disabled: Boolean(upscaling) },
                  ),
                  menuItem(
                    upscaling ? '重绘中…' : '重绘放大 8K（API 9 次）',
                    () => redrawUpscale(menuNode, '8k'),
                    { disabled: Boolean(upscaling) },
                  ),
                  menuSep('s1b'),
                  menuItem('下载', () => downloadImage(menuNode.file)),
                  menuItem('另存为…', () => saveImageAs(menuNode.file)),
                  menuItem('按提示词改图…', () => {
                    setSelected(menuNode.id)
                    setStatus({ kind: 'idle', text: '在右侧详情面板写一句要求，再点「按提示词改图」' })
                  }),
                  menuSep('s2'),
                  menuItem('从画布移除（文件保留）', () => dropNode(menuNode.file)),
                  menuItem(
                    '删除文件（可撤销）',
                    () => {
                      setMenu(null)
                      deleteImage(menuNode.file)
                    },
                    { danger: true },
                  ),
                ]
              : [
                  h('div', { key: 'head', className: 'tlc-menu-head' }, '画布'),
                  menuItem(busy ? '生成中…' : '用当前提示词生成', () => generate(), { disabled: busy }),
                  menuSep('s1'),
                  menuItem('适应视图', () => fitAll()),
                  menuItem('实际大小 100%', () => zoomReset()),
                  menuItem('按网格重新排列', () => layoutGrid(), { disabled: nodes.length === 0 }),
                  menuItem('清理 7 天前的图…', () => purgeOlderThan(7), { disabled: nodes.length === 0 }),
                  menuItem('清理 30 天前的图…', () => purgeOlderThan(30), { disabled: nodes.length === 0 }),
                  menuItem(background === 'dot' ? '切换为网格背景' : '切换为点阵背景', () =>
                    setBackground(background === 'dot' ? 'grid' : 'dot'),
                  ),
                  menuSep('s2'),
                  menuItem('刷新图片列表', () => refreshGallery()),
                  menuSep('s3'),
                  menuItem('导出布局 JSON（Ctrl / ⌘ + S）', () => exportLayout(), { disabled: nodes.length === 0 }),
                  menuItem('导入布局 JSON…', () => importLayout()),
                  menuItem(
                    comfyPhase === 'ready' ? '关闭 ComfyUI' : '启动 ComfyUI',
                    () => (comfyPhase === 'ready' ? void stopComfy() : void startComfy({ force: true })),
                    { disabled: comfyBusy || !comfy },
                  ),
                ],
          )
        : null

      return h(
        'div',
        { className: 'tlc-root' },
        h('div', { className: 'tlc-topbar' }, h('div', { className: 'tlc-brand' }, h(IconPanel, { size: 16, active: true }), h('span', null, '无限画布')), actions),
        toolbar,
        maskOverlay,
        h(
          'div',
          { className: 'tlc-stage-wrap' },
          h(
            'div',
            {
              ref: stageRef,
              className: 'tlc-stage',
              style: stageStyle,
              onPointerDown,
              onContextMenu: (event) => openMenu(event, 'canvas'),
            },
            layers,
          ),
          marquee
            ? h('div', {
                className: 'tlc-marquee',
                style: {
                  left: Math.min(marquee.x0, marquee.x1) + 'px',
                  top: Math.min(marquee.y0, marquee.y1) + 'px',
                  width: Math.abs(marquee.x1 - marquee.x0) + 'px',
                  height: Math.abs(marquee.y1 - marquee.y0) + 'px',
                },
              })
            : null,
          busy && progress.max > 0
            ? h(
                'div',
                { className: 'tlc-progress', title: `${progress.value}/${progress.max} 采样步` },
                h('div', {
                  className: 'tlc-progress-fill',
                  style: { width: Math.round((progress.value / progress.max) * 100) + '%' },
                }),
              )
            : comfy && comfy.phase === 'starting'
              ? h(
                  'div',
                  { className: 'tlc-progress tlc-progress-comfy', title: comfy.detail || '正在启动 ComfyUI' },
                  h('div', {
                    className: 'tlc-progress-fill',
                    style: { width: Math.round((comfy.progress || 0) * 100) + '%' },
                  }),
                )
              : null,
          undo
            ? h(
                'div',
                { className: 'tlc-undo', role: 'status', 'aria-live': 'polite' },
                h('span', { className: 'tlc-undo-text', title: undo.label }, undo.label),
                h(
                  'button',
                  { className: 'tlc-undo-btn', onClick: () => void undoDelete(), title: 'Ctrl / ⌘ + Z' },
                  '撤销',
                ),
                h('span', { className: 'tlc-undo-timer', 'aria-hidden': true }),
              )
            : null,
          shown.length === 0
            ? h(
                'div',
                { className: 'tlc-empty' },
                h('div', { className: 'tlc-empty-title' }, nodes.length === 0 ? '画布还是空的' : '没有符合条件的图'),
                h(
                  'div',
                  { className: 'tlc-empty-hint' },
                  nodes.length === 0
                    ? '写下提示词，选好引擎与画幅，按 Ctrl / ⌘ + Enter 出第一张'
                    : '清空搜索框，或把筛选条件放宽一点',
                ),
                nodes.length === 0
                  ? h(
                      'button',
                      {
                        className: 'tlc-button tlc-primary',
                        onClick: () => {
                          const box = document.querySelector('.tlc-prompt')
                          if (box) box.focus()
                        },
                      },
                      '去写提示词',
                    )
                  : h(
                      'button',
                      {
                        className: 'tlc-button',
                        onClick: () => {
                          setQuery('')
                          setQualityFilter('')
                          setRatioFilter('')
                        },
                      },
                      '清空筛选',
                    ),
              )
            : null,
          statusBar,
          detail,
          menuView,
        ),
      )
    }

    // ── 样式（只引用主题 token） ──────────────────────────────────────────

    const CSS = `
.tlc-root{--tlc-surface:var(--dsw-alias-bg-layer-1,#1b1b1c);--tlc-surface-2:var(--dsw-alias-bg-layer-2,#232324);position:absolute;inset:0;display:flex;flex-direction:column;min-height:0;background:var(--tlc-surface);color:var(--dsw-alias-label-primary);font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
.tlc-stage-wrap{position:relative;flex:1 1 auto;min-height:0;overflow:hidden;background:var(--tlc-surface)}
.tlc-stage{position:absolute;inset:0;touch-action:none;user-select:none;overflow:hidden}
.tlc-layer{will-change:transform}
.tlc-card{position:absolute;border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);box-shadow:0 8px 24px rgba(0,0,0,.18);cursor:grab;contain:layout paint}
.tlc-card-selected{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent),0 12px 32px rgba(0,0,0,.24)}
.tlc-card-image{width:100%;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}
.tlc-card-image img{width:100%;height:100%;object-fit:cover;display:block;pointer-events:none}
.tlc-card-meta{display:flex;flex-direction:column;gap:2px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1)}
.tlc-card-title{font-size:12px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tlc-card-sub{font-size:11px;color:var(--dsw-alias-label-secondary)}
.tlc-topbar{position:relative;z-index:3;flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-specific-sidebar-fill)}
.tlc-brand{display:flex;align-items:center;gap:8px;font-weight:600;letter-spacing:.2px;color:var(--dsw-alias-label-primary)}
.tlc-actions{display:flex;align-items:center;gap:6px}
.tlc-icon-button{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:28px;padding:0 6px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);cursor:pointer}
.tlc-icon-button:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.tlc-glyph{font:600 12px/1 ui-monospace,monospace}
.tlc-count{font-size:12px;color:var(--dsw-alias-label-secondary);margin-left:4px}
.tlc-toolbar{position:relative;z-index:3;flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.tlc-toolbar-row{display:flex;gap:8px;align-items:center}
.tlc-toolbar-controls{flex-wrap:wrap}
.tlc-toolbar-filters{flex-wrap:wrap;gap:8px}
.tlc-search{flex:1 1 220px;min-width:150px;height:32px}
.tlc-toolbar-filters .tlc-select{min-width:126px;max-width:170px}
.tlc-toolbar-filters .tlc-count{margin-left:auto;white-space:nowrap}
.tlc-cfg{min-width:104px;max-width:124px}
.tlc-ratio-custom{min-width:96px;max-width:120px;text-align:center}
.tlc-progress{position:absolute;left:0;right:0;top:0;height:3px;z-index:6;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent);pointer-events:none}
.tlc-progress-fill{height:100%;background:var(--dsw-alias-brand-primary);transition:width .25s linear}
.tlc-comfy{display:flex;align-items:center;gap:6px;padding:3px 6px 3px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface-2),var(--tlc-surface-2));font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.tlc-comfy-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.tlc-comfy-ready .tlc-comfy-dot{background:var(--dsw-alias-state-success-primary)}
.tlc-comfy-starting .tlc-comfy-dot,.tlc-comfy-stopping .tlc-comfy-dot{background:var(--dsw-alias-state-warn-primary)}
.tlc-comfy-error .tlc-comfy-dot{background:var(--dsw-alias-state-error-primary)}
.tlc-comfy-btn{border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);border-radius:999px;padding:1px 8px;font-size:12px;line-height:1.5;cursor:pointer}
.tlc-comfy-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.tlc-comfy-btn:disabled{opacity:.5;cursor:default}
.tlc-marquee{position:absolute;z-index:5;border:1px dashed var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);pointer-events:none}
.tlc-selection-bar{gap:8px;padding:6px 8px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 40%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,var(--dsw-alias-bg-layer-2))}
.tlc-selection-count{font-size:12px;font-weight:600;color:var(--dsw-alias-brand-primary);margin-right:2px}
.tlc-card-multi{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}
.tlc-repaint{display:flex;flex-direction:column;gap:6px;margin-top:8px;padding:8px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}
.tlc-repaint-head{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);letter-spacing:.2px}
.tlc-repaint-prompt{min-height:64px;max-height:160px;resize:vertical}
.tlc-repaint-row{display:grid;grid-template-columns:1fr 1fr 64px 64px;gap:6px}
.tlc-repaint-row .tlc-input{height:30px;padding:0 8px;font-size:12px}
.tlc-img2img{display:flex;align-items:center;gap:8px;margin-top:6px;padding-top:6px;border-top:1px dashed var(--dsw-alias-border-l1)}
.tlc-img2img-label{flex:none;font-size:12px;color:var(--dsw-alias-label-secondary)}
.tlc-img2img .tlc-range{flex:1 1 auto;min-width:60px;accent-color:var(--dsw-alias-brand-primary)}
.tlc-img2img-value{flex:none;width:34px;text-align:right;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.tlc-img2img .tlc-button{flex:none}
.tlc-mask-hint{flex:1 1 auto;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tlc-mask-overlay{position:absolute;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:16px;background:color-mix(in srgb,var(--tlc-base) 76%,transparent)}
.tlc-mask-panel{display:flex;flex-direction:column;gap:10px;width:min(760px,100%);max-height:100%;padding:14px;border-radius:14px;border:1px solid var(--dsw-alias-border-l1);background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface-2),var(--tlc-surface-2));box-shadow:0 18px 48px rgba(0,0,0,.45)}
.tlc-mask-head{display:flex;align-items:center;justify-content:space-between;gap:12px;font-weight:600}
.tlc-mask-stage{position:relative;align-self:center;display:inline-block;line-height:0;max-width:100%;border-radius:10px;overflow:hidden;background-color:#000}
.tlc-mask-photo{display:block;max-width:100%;max-height:62vh;width:auto;height:auto;-webkit-user-select:none;user-select:none}
.tlc-mask-canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;touch-action:none}
.tlc-mask-tools{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.tlc-mask-tools label{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.tlc-mask-tools .tlc-range{width:120px;accent-color:var(--dsw-alias-brand-primary)}
.tlc-mask-title{font-weight:600}
.tlc-mask-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.tlc-mask-value{width:28px;text-align:right;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.tlc-button.is-on{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.tlc-menu{position:fixed;z-index:20;min-width:216px;max-width:232px;padding:6px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface-2),var(--tlc-surface-2));box-shadow:0 16px 40px rgba(0,0,0,.32);display:flex;flex-direction:column;gap:1px}
.tlc-menu-head{font-size:11px;color:var(--dsw-alias-label-secondary);padding:4px 8px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tlc-menu-item{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;padding:6px 8px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tlc-menu-item:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent)}
.tlc-menu-item:disabled{opacity:.45;cursor:default}
.tlc-menu-item.is-danger{color:var(--dsw-alias-state-error-primary)}
.tlc-menu-item.is-armed{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 22%,transparent);font-weight:600}
.tlc-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1)}
.tlc-ratio-custom.is-invalid{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
/* 出图期间整站动画暂停：皮肤的动态壁纸别跟 CUDA 抢 GPU。
   只冻结卡片与缩略图，撤销条倒计时和 spinner 必须继续跑（否则删图时看不到倒计时）。 */
body.tlcomfyui-busy .tlc-card,
body.tlcomfyui-busy .tlc-card *,
body.tlcomfyui-busy .tlc-card *::before,
body.tlcomfyui-busy .tlc-card *::after,
body.tlcomfyui-busy .tlc-thumb{animation-play-state:paused !important}
body.tlcomfyui-busy .tlc-undo,
body.tlcomfyui-busy .tlc-undo *,
body.tlcomfyui-busy .tlc-spin{animation-play-state:running !important}
.tlc-input{box-sizing:border-box;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);padding:6px 9px;font:inherit;outline:none}
.tlc-input:focus{border-color:var(--dsw-alias-brand-primary)}
.tlc-prompt{flex:1;resize:vertical;min-height:76px;max-height:220px;line-height:1.45}
.tlc-prompt-aux{display:flex;gap:8px;align-items:flex-start}
.tlc-negative{flex:1;min-height:34px;max-height:88px;resize:vertical;line-height:1.4}
.tlc-optimize{flex:none;white-space:nowrap}
.tlc-small{font-size:12px;padding:4px 8px}
.tlc-optimized{margin:4px 0;padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface),var(--tlc-surface));display:flex;flex-direction:column;gap:6px}
.tlc-optimized-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.tlc-optimized-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.tlc-optimized-field{display:flex;gap:8px;align-items:flex-start}
.tlc-optimized-label{flex:none;width:32px;font-size:12px;color:var(--dsw-alias-label-secondary);padding-top:2px}
.tlc-optimized-text{flex:1;margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);max-height:96px;overflow:auto;white-space:pre-wrap}
.tlc-optimized-actions{display:flex;justify-content:flex-end;gap:6px}
.tlc-optimized-error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);font-size:12px}
.tlc-select{height:30px;max-width:260px;text-overflow:ellipsis}
.tlc-quality{min-width:150px;max-width:190px}
/* ── 引擎切换（本地 ComfyUI / API 直连） ─────────────────────────── */
.tlc-engine-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.tlc-seg{display:inline-flex;align-items:center;height:30px;padding:2px;gap:2px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface-2),var(--tlc-surface-2))}
.tlc-seg-btn{appearance:none;border:0;background:transparent;font:inherit;font-size:12px;line-height:1;height:26px;padding:0 10px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary);transition:background-color .12s cubic-bezier(.2,0,0,1),color .12s cubic-bezier(.2,0,0,1)}
.tlc-seg-btn:hover:not(.is-active):not(:disabled){background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-primary)}
.tlc-seg-btn.is-active{font-weight:600;color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,var(--tlc-base));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,transparent)}
.tlc-seg-btn:disabled{opacity:.45;cursor:default}
.tlc-provider{width:132px}
.tlc-model{min-width:186px;max-width:240px}
.tlc-engine-note{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.tlc-size-hint{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}
.tlc-engine-state{font-size:11px;white-space:nowrap}
.tlc-engine-state.is-warn{color:var(--dsw-alias-state-warn-primary)}
/* —— 删除撤销条 —— */
.tlc-edit-row{display:flex;gap:8px;align-items:flex-end;margin:8px 0 4px}
.tlc-edit-input{flex:1 1 auto;min-height:46px;resize:vertical;font-size:12px;line-height:1.45}
.tlc-undo{position:absolute;left:50%;bottom:56px;transform:translateX(-50%);z-index:30;display:flex;align-items:center;gap:10px;min-height:36px;max-width:min(520px,calc(100% - 32px));padding:6px 8px 6px 12px;overflow:hidden;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface-2),var(--tlc-surface-2));box-shadow:0 10px 30px rgba(0,0,0,.28);font-size:12px;animation:tlc-rise .16s cubic-bezier(.2,0,0,1)}
.tlc-undo-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tlc-undo-btn{flex:none;white-space:nowrap;height:24px;padding:0 10px;border-radius:7px;font:inherit;font-size:12px;font-weight:600;cursor:pointer;color:var(--dsw-alias-brand-primary);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent)}
.tlc-undo-btn:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent)}
.tlc-undo-timer{position:absolute;left:0;bottom:0;height:2px;width:100%;transform-origin:0 100%;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 60%,transparent);animation:tlc-timer 6000ms linear forwards}
@keyframes tlc-rise{from{opacity:0;transform:translate(-50%,6px)}to{opacity:1;transform:translate(-50%,0)}}
@keyframes tlc-timer{from{transform:scaleX(1)}to{transform:scaleX(0)}}
/* —— 空态 —— */
.tlc-empty{position:absolute;left:50%;top:44%;transform:translate(-50%,-50%);z-index:2;display:flex;flex-direction:column;align-items:center;gap:8px;padding:18px 22px;border-radius:12px;border:1px dashed var(--dsw-alias-border-l1);background:color-mix(in srgb,var(--tlc-base) 86%,transparent);text-align:center}
.tlc-empty-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.tlc-empty-hint{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);max-width:280px}
/* —— 键盘焦点环（全站唯一来源） —— */
.tlc-button:focus-visible,.tlc-icon-button:focus-visible,.tlc-seg-btn:focus-visible,.tlc-undo-btn:focus-visible,.tlc-comfy-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.tlc-input:focus-visible,.tlc-select:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent)}
.tlc-card:focus-visible{box-shadow:inset 0 0 0 2px var(--dsw-alias-brand-primary)}
.tlc-number{width:64px;height:30px}
.tlc-field{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.tlc-check input{accent-color:var(--dsw-alias-brand-primary)}
.tlc-button{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer}
.tlc-button:hover:not(:disabled){border-color:var(--dsw-alias-border-l2)}
.tlc-button:disabled{opacity:.55;cursor:default}
/* brand-primary 在部分主题里本身就是浅色，实心填充 + 白字会变成白底白字，
   所以主按钮用「同色描边 + 16% 同色底 + 同色字」，两种主题下都能读 */
.tlc-primary{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,var(--dsw-alias-bg-layer-1));border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600}
.tlc-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,var(--dsw-alias-bg-layer-1))}
.tlc-status{position:absolute;left:14px;bottom:12px;z-index:3;display:flex;align-items:center;gap:8px;max-width:min(640px,calc(100% - 28px));padding:6px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary);font-size:12px;box-shadow:0 6px 18px rgba(0,0,0,.18)}
.tlc-status-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.tlc-status-busy .tlc-status-dot{background:var(--dsw-alias-state-warn-primary)}
.tlc-status-ok .tlc-status-dot{background:var(--dsw-alias-state-success-primary)}
.tlc-status-error .tlc-status-dot{background:var(--dsw-alias-state-error-primary)}
.tlc-status-error{color:var(--dsw-alias-state-error-primary)}
.tlc-detail{position:absolute;top:0;right:0;bottom:0;z-index:4;width:320px;display:flex;flex-direction:column;gap:10px;padding:12px;overflow:auto;border-left:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:-10px 0 28px rgba(0,0,0,.18)}
.tlc-detail-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.tlc-detail-title{font-size:12px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.tlc-detail-image{width:100%;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);display:block}
.tlc-detail-facts{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin:0}
.tlc-detail-facts dt{font-size:11px;color:var(--dsw-alias-label-secondary);margin:0}
.tlc-detail-facts dd{margin:0;font-size:12px;color:var(--dsw-alias-label-primary)}
.tlc-detail-prompt{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}
.tlc-muted{opacity:.7}
.tlc-detail-actions{display:flex;gap:8px;margin-top:auto}

/* 皮肤（如 blue-fantasy）会把 --dsw-alias-bg-layer-* 定义成 rgba(..., calc(1 - var(--dsw-skin-scrim) * .45))：
   scrim 滑杆一拉开，layer-1/2 就是半透明的，单靠它们画底会把桌面壁纸透上来。
   所以统一改成两层画法：先铺一个按主题取的实色底（--tlc-base），
   再把皮肤色（可能带 alpha）以背景图形式叠上去——皮肤换色仍然生效，但底一定不透明。 */
.tlc-root{--tlc-base:#f4f6fb}
body[data-ds-dark-theme] .tlc-root{--tlc-base:#151517}
.tlc-root,.tlc-stage-wrap,.tlc-topbar,.tlc-toolbar{background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface),var(--tlc-surface))}
.tlc-card,.tlc-card-meta,.tlc-card-image,.tlc-input,.tlc-button,.tlc-icon-button,.tlc-detail,.tlc-status{background-color:var(--tlc-base);background-image:linear-gradient(var(--tlc-surface-2),var(--tlc-surface-2))}
.tlc-card-image{background-image:none}

/* 卡片右上角操作条：默认隐身，hover 或选中才出现（不挡预览） */
.tlc-card-tools{position:absolute;top:6px;right:6px;z-index:1;display:flex;gap:4px;opacity:0;transform:translateY(-2px);transition:opacity .12s ease,transform .12s ease;pointer-events:none}
.tlc-card:hover .tlc-card-tools,.tlc-card-selected .tlc-card-tools{opacity:1;transform:none;pointer-events:auto}
.tlc-card-tools .tlc-icon-button{min-width:24px;height:24px;padding:0 4px;border-radius:7px;box-shadow:0 2px 10px rgba(0,0,0,.28)}
.tlc-icon-button.is-danger:hover{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.tlc-icon-button.is-armed,.tlc-button.is-armed{color:#fff;background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.tlc-detail-actions{flex-wrap:wrap;gap:6px}
`

    function ensureStyle() {
      const id = 'tlcomfyui-canvas-style'
      let el = document.getElementById(id)
      if (el) {
        // 模块被热替换时旧样式表还在，直接改写内容，避免改了 CSS 却看不到变化
        if (el.textContent !== CSS) el.textContent = CSS
        return { el, created: false }
      }
      el = document.createElement('style')
      el.id = id
      el.textContent = CSS
      document.head.appendChild(el)
      return { el, created: true }
    }

    // ── 模块定义 ─────────────────────────────────────────────────────────

    // ── 会话输入框里的「生图」开关（composer dock + input dock）────────────────
    //
    // 宿主只加载 exports["./client"] 这一个 bundle（见 dsh-client-modules/lib/index.js:199-209
    // 的 clientExportOf：只读 exports["./client"]，dsh.client 也只解析出单个 decl），
    // 所以第二个文件不会被挂载 —— client-composer.js 的实现被并进这份文件，
    // 由同一个模块的 apply() 调 mountComposer(ctx)。源文件仍保留一份，便于单读、单测。
    function mountComposer(ctx) {
      const React = require('react')
      const h = React.createElement
      const { useState, useEffect, useRef, useCallback } = React

      const API = '/tlcomfyui-canvas'
      const STYLE_ID = 'tlcomfyui-composer-style'
      const PREFS_KEY = 'tlcomfyui-composer.v1'
      const PANEL_ID = 'tlcomfyui'
      const POLL_MS = 1500
      const MAX_RESULTS = 12
      const POLL_MAX_FAILS = 5

      const DEFAULT_RATIOS = [
        { key: '1:1', label: '1:1' },
        { key: '4:3', label: '4:3' },
        { key: '3:4', label: '3:4' },
        { key: '16:9', label: '16:9' },
        { key: '9:16', label: '9:16' },
        { key: '3:2', label: '3:2' },
        { key: '2:3', label: '2:3' },
      ]

      const DEFAULT_QUALITIES = [
        { key: '1k', label: '1K' },
        { key: '2k', label: '2K' },
        { key: '4k', label: '4K' },
        { key: '8k', label: '8K' },
      ]

      const CUSTOM_RATIO = 'custom'

      // ── 图标：全部内联 SVG，stroke 跟随 currentColor ───────────────────────────
      function svg(size, children) {
        return h(
          'svg',
          {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          children,
        )
      }

      const ICONS = {
        spark(size = 14) {
          return svg(size, [
            h('path', { key: 'a', d: 'M12 3.5l1.9 5.1 5.1 1.9-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9z' }),
            h('path', { key: 'b', d: 'M18.5 16.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z' }),
          ])
        },
        image(size = 14) {
          return svg(size, [
            h('rect', { key: 'a', x: 3, y: 4, width: 18, height: 16, rx: 3 }),
            h('circle', { key: 'b', cx: 8.5, cy: 9.5, r: 1.5 }),
            h('path', { key: 'c', d: 'M21 15.5l-4.5-4.5L7 20.5' }),
          ])
        },
        chevron(size = 10) {
          return svg(size, [h('path', { key: 'a', d: 'M6 9l6 6 6-6' })])
        },
        check(size = 12) {
          return svg(size, [h('path', { key: 'a', d: 'M5 12.5l4.5 4.5L19 7.5' })])
        },
        download(size = 14) {
          return svg(size, [
            h('path', { key: 'a', d: 'M12 4v10' }),
            h('path', { key: 'b', d: 'M8 11l4 4 4-4' }),
            h('path', { key: 'c', d: 'M4.5 19.5h15' }),
          ])
        },
        grid(size = 14) {
          return svg(size, [
            h('rect', { key: 'a', x: 4, y: 4, width: 16, height: 16, rx: 3 }),
            h('path', { key: 'b', d: 'M4 10h16' }),
            h('path', { key: 'c', d: 'M10 4v16' }),
          ])
        },
        retry(size = 14) {
          return svg(size, [
            h('path', { key: 'a', d: 'M20 12a8 8 0 1 1-2.4-5.7' }),
            h('path', { key: 'b', d: 'M20 4.5V10h-5.5' }),
          ])
        },
        close(size = 14) {
          return svg(size, [
            h('path', { key: 'a', d: 'M6.5 6.5l11 11' }),
            h('path', { key: 'b', d: 'M17.5 6.5l-11 11' }),
          ])
        },
        sync(size = 14) {
          return svg(size, [
            h('path', { key: 'a', d: 'M4.5 10.5A7.5 7.5 0 0 1 18 6.4' }),
            h('path', { key: 'b', d: 'M19.5 13.5A7.5 7.5 0 0 1 6 17.6' }),
            h('path', { key: 'c', d: 'M18 3v3.4h-3.4' }),
            h('path', { key: 'd', d: 'M6 21v-3.4h3.4' }),
          ])
        },
      }

      // ── 小工具 ────────────────────────────────────────────────────────────────
      function messageOf(err) {
        if (!err) return '未知错误'
        if (typeof err === 'string') return err
        if (err.message) return String(err.message)
        return String(err)
      }

      function asTrimmed(value) {
        return typeof value === 'string' ? value.trim() : ''
      }

      function gcd(a, b) {
        let x = Math.abs(Math.round(a))
        let y = Math.abs(Math.round(b))
        while (y) {
          const t = x % y
          x = y
          y = t
        }
        return x || 1
      }

      // 把 1024x768 这样的自定义尺寸折成最简比例（API 引擎按比例出图，像素由模型决定）
      function ratioFromSize(width, height) {
        const w = Number(width)
        const hh = Number(height)
        if (!Number.isFinite(w) || !Number.isFinite(hh) || w <= 0 || hh <= 0) return ''
        const d = gcd(w, hh)
        return Math.round(w / d) + ':' + Math.round(hh / d)
      }

      function parseWxH(text) {
        const m = /^\s*(\d{2,5})\s*[x×*,:]\s*(\d{2,5})\s*$/i.exec(String(text || ''))
        if (!m) return null
        return { width: Number(m[1]), height: Number(m[2]) }
      }

      function formatSeconds(ms) {
        const n = typeof ms === 'number' && ms > 0 ? ms : 0
        if (!n) return ''
        return n < 1000 ? Math.round(n) + 'ms' : (n / 1000).toFixed(1) + 's'
      }

      async function readJson(res) {
        try {
          return await res.json()
        } catch {
          return null
        }
      }

      function errorTextOf(body, res) {
        if (body) {
          if (typeof body.error === 'string') return body.error + (body.hint ? '（' + body.hint + '）' : '')
          if (body.error && typeof body.error === 'object') return String(body.error.message || body.error.code || '')
          if (body.message) return String(body.message)
        }
        return 'HTTP ' + (res ? res.status : '?')
      }

      // ── 偏好（比例/质量/模型）：跨会话记住上一次的选择 ─────────────────────────
      function readPrefs() {
        try {
          const raw = window.localStorage.getItem(PREFS_KEY)
          if (!raw) return {}
          const parsed = JSON.parse(raw)
          return parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
          return {}
        }
      }

      function writePrefs(patch) {
        try {
          const next = Object.assign(readPrefs(), patch)
          window.localStorage.setItem(PREFS_KEY, JSON.stringify(next))
        } catch {
          /* 隐私模式 / 存储满：记住偏好不是必需功能 */
        }
      }

      // ── 会话态仓库：pill 与结果卡片两个 slot 条目共享 ──────────────────────────
      function emptyState() {
        const prefs = readPrefs()
        return {
          enabled: false,
          config: null,
          configError: '',
          loadingConfig: false,
          providerId: typeof prefs.providerId === 'string' ? prefs.providerId : '',
          modelId: typeof prefs.modelId === 'string' ? prefs.modelId : '',
          ratio: typeof prefs.ratio === 'string' ? prefs.ratio : '1:1',
          customSize: typeof prefs.customSize === 'string' ? prefs.customSize : '',
          quality: typeof prefs.quality === 'string' ? prefs.quality : '2k',
          positive: '',
          negative: '',
          optimize: 'idle', // idle | running | done | unavailable | error
          optimizeNote: '',
          submitting: false,
          job: null, // { id, state, progress, elapsedMs, error }
          pollFails: 0,
          error: '',
          errorRetryable: false,
          lastRequest: null,
          results: [], // 最新的在前
          activeIndex: 0,
          canvasNote: '',
          drawer: true,
        }
      }

      const store = {
        map: new Map(),
        subs: new Map(),
        ensure(key) {
          let state = this.map.get(key)
          if (!state) {
            state = emptyState()
            this.map.set(key, state)
          }
          return state
        },
        peek(key) {
          return this.map.get(key)
        },
        patch(key, patch) {
          const prev = this.ensure(key)
          const next = typeof patch === 'function' ? patch(prev) : Object.assign({}, prev, patch)
          this.map.set(key, next)
          const set = this.subs.get(key)
          if (set) for (const fn of set) fn(next)
          return next
        },
        subscribe(key, fn) {
          let set = this.subs.get(key)
          if (!set) {
            set = new Set()
            this.subs.set(key, set)
          }
          set.add(fn)
          return () => {
            set.delete(fn)
          }
        },
      }

      // ── 宿主 API 探测（全部可选，失败即降级）──────────────────────────────────
      let activeCtx = null

      function serviceOf(name) {
        if (!activeCtx) return null
        try {
          if (typeof activeCtx.get === 'function') {
            const got = activeCtx.get(name)
            if (got) return got
          }
        } catch {
          /* 服务未就绪 */
        }
        try {
          return activeCtx[name] || null
        } catch {
          return null
        }
      }

      // 拿到某个会话的输入框 shell（能读草稿、能改草稿）
      function composerShell(sessionId) {
        if (!sessionId) return null
        const conversation = serviceOf('conversation')
        const hub = conversation && conversation.input
        if (!hub) return null
        try {
          if (typeof hub.shell === 'function') {
            const shell = hub.shell(sessionId)
            if (shell) return shell
          }
        } catch {
          /* 换条路再试 */
        }
        try {
          if (typeof hub.shellFor === 'function') {
            const sessions = serviceOf('sessions')
            const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : null
            if (binding) return hub.shellFor(binding) || null
          }
        } catch {
          /* 放弃：退化到卡片内输入 */
        }
        return null
      }

      // 读输入框纯文本：draftSnapshot 是主路径，snapshot.draft 是兜底
      function readDraft(shell) {
        if (!shell) return ''
        try {
          const snap = shell.draftSnapshot
          if (typeof snap === 'string') return snap
          if (snap && typeof snap.text === 'string') return snap.text
          if (snap && typeof snap.draft === 'string') return snap.draft
        } catch {
          /* 继续兜底 */
        }
        try {
          const live = shell.snapshot
          if (live && typeof live.draft === 'string') return live.draft
        } catch {
          /* 读不到就是读不到 */
        }
        return ''
      }

      function writeDraft(shell, text) {
        if (!shell || typeof text !== 'string') return false
        try {
          if (typeof shell.setDraft === 'function') {
            shell.setDraft(text)
            return true
          }
        } catch {
          /* 再试 insertText */
        }
        try {
          if (typeof shell.insertText === 'function') {
            shell.insertText(text)
            return true
          }
        } catch {
          return false
        }
        return false
      }

      function draftOf(sessionId) {
        const shell = composerShell(sessionId)
        return { shell, text: asTrimmed(readDraft(shell)) }
      }

      // ── 配置归一化 ────────────────────────────────────────────────────────────
      function normalizeModel(model) {
        const id = String((model && model.id) || '')
        return {
          id,
          label: String((model && model.label) || id),
          capText: String((model && model.capText) || ''),
          maxEdge: typeof (model && model.maxEdge) === 'number' ? model.maxEdge : 0,
          supports8k: Boolean(model && model.supports8k),
          // trio：网关只认 1024×1024 / 1024×1536 / 1536×1024，别的尺寸会被换成 1254×1254（画幅也丢）
          sizeMode: String((model && model.sizeMode) || 'unknown'),
        }
      }

      function normalizeConfig(body) {
        // GET /config 的真实形状：{ engines: { api: { providers: [{ id, label, available, keyEnv, models: [...] }] } }, ratios, qualities, optimizeAvailable }
        // 模型字段：{ id, label, capText, maxEdge, supports8k }
        const api = (body && body.engines && body.engines.api) || {}
        let providers = Array.isArray(api.providers)
          ? api.providers
              .filter((p) => p && p.id)
              .map((p) => ({
                id: String(p.id),
                label: String(p.label || p.id),
                available: p.available !== false,
                keyEnv: String(p.keyEnv || ''),
                defaultModel: String(p.defaultModel || ''),
                models: Array.isArray(p.models) ? p.models.map(normalizeModel) : [],
              }))
          : []
        // 老版本 /config 只给扁平的 models 数组：折成一个匿名 provider
        if (!providers.length && Array.isArray(api.models) && api.models.length) {
          providers = [
            {
              id: 'default',
              label: String(api.label || 'API'),
              available: api.available !== false,
              keyEnv: String(api.keyEnv || ''),
              defaultModel: String(api.defaultModel || ''),
              models: api.models.map(normalizeModel),
            },
          ]
        }
        // GET /config 的 ratios 是对象（{ '9:16': '9:16 (Portrait Widescreen)', … }）；
        // 只认数组会让 composer 退回 DEFAULT_RATIOS —— 而 0.20.7 又把 Object.keys(数组) 当键名，
        // 于是下拉里出现了 0..6 这种索引。这里把两种形状都收敛成 [{ key, label }]，标签去掉比例前缀。
        const ratioEntry = (key, label) => {
          const clean = String(label || key).replace(/^\s*\d+\s*:\s*\d+\s*[·:\-—]?\s*/, '').trim()
          return { key: String(key), label: clean || String(key) }
        }
        const ratiosRaw = body && body.ratios
        const ratios =
          Array.isArray(ratiosRaw) && ratiosRaw.length
            ? ratiosRaw.filter((r) => r && r.key).map((r) => ratioEntry(r.key, r.label))
            : ratiosRaw && typeof ratiosRaw === 'object' && Object.keys(ratiosRaw).length
              ? Object.keys(ratiosRaw).map((key) => ratioEntry(key, ratiosRaw[key]))
              : DEFAULT_RATIOS.map((r) => ratioEntry(r.key, r.label))
        const qualities =
          Array.isArray(body && body.qualities) && body.qualities.length
            ? body.qualities
                .filter((q) => q && q.key)
                .map((q) => ({ key: String(q.key), label: String(q.label || q.key), apiOnly: q.apiOnly === true }))
            : DEFAULT_QUALITIES
        return {
          providers,
          ratios,
          qualities,
          defaultQuality: String((body && body.defaultQuality) || '2k'),
          defaultAspectRatio: String((body && body.defaultAspectRatio) || '1:1'),
          optimizeAvailable: !body || body.optimizeAvailable !== false,
          apiAvailable: api.available !== false,
        }
      }

      function findProvider(config, providerId) {
        if (!config) return null
        const list = config.providers || []
        const hit = list.find((p) => p.id === providerId)
        if (hit) return hit
        const withModels = list.filter((p) => p.models && p.models.length)
        return withModels.find((p) => p.available) || withModels[0] || list[0] || null
      }

      function findModel(config, providerId, modelId) {
        const provider = findProvider(config, providerId)
        if (!provider) return null
        return provider.models.find((m) => m.id === modelId) || null
      }

      function effectiveRatio(state) {
        if (state.ratio !== CUSTOM_RATIO) return state.ratio || '1:1'
        const size = parseWxH(state.customSize)
        if (!size) return ''
        return ratioFromSize(size.width, size.height)
      }

      // 8K 只有部分 API 模型支持；不支持时静默降到 4K，并在 UI 上说明
      function effectiveQuality(state, qualityOverride) {
        const wanted = qualityOverride || state.quality || '2k'
        if (wanted !== '8k') return wanted
        const model = findModel(state.config, state.providerId, state.modelId)
        if (model && model.supports8k === false) return '4k'
        return wanted
      }

      // ── 网络层 ────────────────────────────────────────────────────────────────
      async function loadConfig(key) {
        store.patch(key, { loadingConfig: true, configError: '' })
        try {
          const res = await fetch(API + '/config', { headers: { accept: 'application/json' } })
          const body = await readJson(res)
          if (!res.ok) throw new Error(errorTextOf(body, res))
          const config = normalizeConfig(body)
          const prev = store.ensure(key)
          const fallbackProvider = config.providers.find((p) => p.available) || config.providers[0] || null
          const providerId =
            config.providers.some((p) => p.id === prev.providerId) ? prev.providerId : (fallbackProvider && fallbackProvider.id) || ''
          const provider = findProvider(config, providerId)
          const models = (provider && provider.models) || []
          const modelId =
            models.some((m) => m.id === prev.modelId)
              ? prev.modelId
              : (models.find((m) => m.id === (provider && provider.defaultModel)) || models[0] || { id: '' }).id
          const quality = config.qualities.some((q) => q.key === prev.quality) ? prev.quality : config.defaultQuality
          const ratio =
            prev.ratio === CUSTOM_RATIO || config.ratios.some((r) => r.key === prev.ratio) ? prev.ratio : config.defaultAspectRatio
          store.patch(key, { config, loadingConfig: false, configError: '', providerId, modelId, quality, ratio })
        } catch (err) {
          store.patch(key, {
            loadingConfig: false,
            configError: '读取生图配置失败：' + messageOf(err) + '（可以重试）',
          })
        }
      }

      // 提示词优化：成功就回填；503（宿主没有 LLM）按原样使用并标注
      async function optimizePrompt(key) {
        const state = store.ensure(key)
        const source = state.positive || draftOf(key).text
        const prompt = asTrimmed(source)
        if (!prompt) {
          store.patch(key, { optimize: 'idle', optimizeNote: '提示词是空的：先在输入框或下方提示词框里写点什么' })
          return
        }
        store.patch(key, { optimize: 'running', optimizeNote: '正在用宿主 LLM 优化提示词…', positive: prompt })
        try {
          const ratio = effectiveRatio(state) || undefined
          const res = await fetch(API + '/optimize', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt,
              negativePrompt: state.negative || undefined,
              ratio,
              quality: effectiveQuality(state),
            }),
          })
          const body = await readJson(res)
          if (res.status === 503) {
            store.patch(key, {
              optimize: 'unavailable',
              positive: prompt,
              optimizeNote: '优化不可用：宿主没有可用的 LLM，已按原样使用你的提示词',
            })
            return
          }
          if (!res.ok) throw new Error(errorTextOf(body, res))
          const positive = asTrimmed(String(body && (body.positive !== undefined ? body.positive : body.prompt !== undefined ? body.prompt : prompt)))
          const negative = String((body && (body.negative !== undefined ? body.negative : body.negativePrompt)) || state.negative || '')
          const { shell, text } = draftOf(key)
          let filled = false
          if (shell && text && text === prompt) filled = writeDraft(shell, positive)
          const who = body && body.model ? String(body.provider || 'LLM') + ' · ' + String(body.model) : '宿主 LLM'
          store.patch(key, {
            optimize: 'done',
            positive: positive || prompt,
            negative,
            optimizeNote:
              '优化完成（' + who + '）' +
              (shell && text === prompt && !filled ? '；输入框不可写，已填入下方提示词框' : ''),
          })
        } catch (err) {
          store.patch(key, {
            optimize: 'error',
            positive: prompt,
            optimizeNote: '优化失败：' + messageOf(err) + '（已按原样使用提示词）',
          })
        }
      }

      const timers = new Map()

      function stopPolling(key) {
        const timer = timers.get(key)
        if (timer) {
          clearTimeout(timer)
          timers.delete(key)
        }
      }

      function pollJob(key) {
        stopPolling(key)
        const tick = async () => {
          const state = store.peek(key)
          const job = state && state.job
          if (!job || !job.id) {
            timers.delete(key)
            return
          }
          try {
            const res = await fetch(API + '/job?id=' + encodeURIComponent(job.id), { headers: { accept: 'application/json' } })
            const body = await readJson(res)
            if (!res.ok || !body) throw new Error(errorTextOf(body, res))
            if (body.state === 'done' && body.result) {
              timers.delete(key)
              const result = body.result
              const file = String(result.file || '')
              store.patch(key, (prev) => ({
                ...prev,
                job: null,
                pollFails: 0,
                error: '',
                errorRetryable: false,
                activeIndex: 0,
                results: [
                  {
                    file,
                    url: String(result.url || API + '/file/' + encodeURIComponent(file)),
                    width: typeof result.width === 'number' ? result.width : 0,
                    height: typeof result.height === 'number' ? result.height : 0,
                    prompt: String(result.revisedPrompt || result.prompt || prev.positive || ''),
                    model: String(result.model || prev.modelId || ''),
                    provider: String(result.provider || prev.providerId || ''),
                    elapsedMs: typeof body.elapsedMs === 'number' ? body.elapsedMs : typeof result.elapsedMs === 'number' ? result.elapsedMs : 0,
                    ratio: String(result.ratioLabel || prev.ratio || ''),
                    quality: prev.quality,
                    revisedPrompt: String(result.revisedPrompt || ''),
                    requestedSize: String(result.requestedSize || ''),
                    sentSize: String(result.sentSize || ''),
                    degraded: result.degraded && result.degraded.reason ? String(result.degraded.reason) : '',
                  },
                  ...prev.results,
                ].slice(0, MAX_RESULTS),
              }))
              return
            }
            if (body.state === 'failed') {
              timers.delete(key)
              const detail = body.error || {}
              const text = String(detail.message || detail.code || '生成失败')
              store.patch(key, {
                job: { ...job, state: 'failed', error: { message: text, hint: String(detail.hint || '') }, elapsedMs: body.elapsedMs || job.elapsedMs || 0 },
                error: text,
                errorRetryable: true,
                pollFails: 0,
              })
              return
            }
            store.patch(key, {
              job: {
                ...job,
                state: body.state === 'running' ? 'running' : 'queued',
                progress: typeof body.progress === 'number' ? body.progress : job.progress || 0,
                elapsedMs: typeof body.elapsedMs === 'number' ? body.elapsedMs : job.elapsedMs || 0,
              },
              pollFails: 0,
            })
            timers.set(key, setTimeout(tick, POLL_MS))
          } catch (err) {
            const prev = store.ensure(key)
            const fails = (prev.pollFails || 0) + 1
            if (fails >= POLL_MAX_FAILS) {
              timers.delete(key)
              store.patch(key, {
                job: null,
                pollFails: fails,
                error: '查询任务状态失败：' + messageOf(err) + '（任务可能还在跑，可以重试或稍后在画布里看）',
                errorRetryable: true,
              })
              return
            }
            store.patch(key, { pollFails: fails })
            timers.set(key, setTimeout(tick, POLL_MS))
          }
        }
        timers.set(key, setTimeout(tick, POLL_MS))
      }

      async function submitPaint(key, options) {
        const state = store.ensure(key)
        const opts = options || {}
        if (state.submitting || (state.job && (state.job.state === 'queued' || state.job.state === 'running'))) return
        const prompt = asTrimmed(opts.prompt || state.positive || draftOf(key).text)
        if (!prompt) {
          store.patch(key, { error: '提示词为空：先在输入框或下方提示词框写下你想画什么', errorRetryable: false })
          return
        }
        const provider = state.providerId
        const model = state.modelId
        if (!provider || !model) {
          store.patch(key, { error: '还没选好生图模型：先读一次配置，或在下拉里选一个模型', errorRetryable: true })
          return
        }
        const providerInfo = findProvider(state.config, provider)
        if (providerInfo && !providerInfo.available) {
          store.patch(key, {
            error: '提供商「' + providerInfo.label + '」没有配置密钥' + (providerInfo.keyEnv ? '（' + providerInfo.keyEnv + '）' : '') + '，生成已禁用',
            errorRetryable: false,
          })
          return
        }
        const ratio = typeof opts.ratio === 'string' && opts.ratio ? opts.ratio : effectiveRatio(state)
        if (!ratio) {
          store.patch(key, { error: '自定义尺寸格式不对：写成 1024x1024 这样', errorRetryable: false })
          return
        }
        const quality = effectiveQuality(state, opts.quality)
        const negative = typeof opts.negative === 'string' ? opts.negative : state.negative
        const baseBody = {
          prompt,
          negativePrompt: negative || undefined,
          aspectRatio: ratio,
          quality,
          engine: 'api',
          provider,
          model,
        }
        store.patch(key, {
          submitting: true,
          error: '',
          errorRetryable: false,
          optimizeNote: '',
          // 上一次的降级说明属于上一次的请求，新的一次请求开始时清掉
          degradeNote: '',
          degradeFix: null,
          lastRequest: { prompt, negative: negative || '', ratio, quality, provider, model, source: opts.source || '' },
        })
        try {
          let body = baseBody
          if (opts.source) body = Object.assign({}, baseBody, { source: opts.source })
          let res = await fetch(API + '/paint', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          // 后端不认 source 时（纯文生图的实现）退回一次不带 source 的请求，而不是直接把失败甩给用户
          if (res.status === 400 && body.source) {
            body = baseBody
            res = await fetch(API + '/paint', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            })
          }
          const data = await readJson(res)
          if (res.status === 409) {
            store.patch(key, { submitting: false, error: '已有一个任务在跑：等当前这张回来再点生成', errorRetryable: true })
            return
          }
          if (res.status === 503) {
            store.patch(key, {
              submitting: false,
              error: errorTextOf(data, res) + '：这个提供商没有可用的密钥',
              errorRetryable: false,
            })
            return
          }
          if (!res.ok || !data || !data.id) throw new Error(errorTextOf(data, res))
          const degraded = data && data.degraded
          store.patch(key, {
            submitting: false,
            error: '',
            errorRetryable: false,
            degradeNote: degraded && degraded.reason ? String(degraded.reason) : '',
            degradeFix: degraded && degraded.requestedModel && degraded.usedModel ? { from: String(degraded.requestedModel), to: String(degraded.usedModel) } : null,
            job: { id: String(data.id), state: String(data.state || 'queued'), progress: 0, elapsedMs: 0, error: null },
          })
          pollJob(key)
        } catch (err) {
          store.patch(key, {
            submitting: false,
            error: '生成请求失败：' + messageOf(err),
            errorRetryable: true,
          })
        }
      }

      // ── 动作集合：pill 与卡片共用 ─────────────────────────────────────────────
      const actions = {
        toggle(key) {
          const state = store.ensure(key)
          const enabled = !state.enabled
          store.patch(key, { enabled, drawer: enabled, error: enabled ? state.error : '', canvasNote: '' })
          if (!enabled) return
          if (!state.config && !state.loadingConfig) loadConfig(key)
          const draft = draftOf(key)
          if (draft.text) {
            store.patch(key, { positive: draft.text })
            optimizePrompt(key)
          }
        },
        close(key) {
          store.patch(key, { enabled: false, drawer: false, error: '', canvasNote: '' })
        },
        reloadConfig(key) {
          loadConfig(key)
        },
        optimize(key) {
          optimizePrompt(key)
        },
        async fire(key) {
          const before = store.ensure(key)
          if (before.submitting) return
          if (before.job && (before.job.state === 'queued' || before.job.state === 'running')) return
          const draft = draftOf(key)
          const text = asTrimmed(before.positive || (draft && draft.text))
          if (!text) return
          store.patch(key, { positive: text, error: '' })
          await optimizePrompt(key)
          const after = store.ensure(key)
          await submitPaint(key, { prompt: asTrimmed(after.positive) || text })
        },
        syncDraft(key) {
          const draft = draftOf(key)
          if (!draft.text) {
            store.patch(key, { optimizeNote: '输入框里没有文字可读入' })
            return
          }
          store.patch(key, { positive: draft.text, optimizeNote: '已读入输入框文本' })
        },
        setField(key, field, value) {
          store.patch(key, { [field]: value })
          if (field === 'ratio' || field === 'quality' || field === 'customSize' || field === 'providerId' || field === 'modelId') {
            writePrefs({ [field]: value })
          }
        },
        selectModel(key, providerId, modelId) {
          const state = store.ensure(key)
          const model = findModel(state.config, providerId, modelId)
          const patch = { providerId, modelId }
          if (state.quality === '8k' && model && model.supports8k === false) patch.quality = '4k'
          store.patch(key, patch)
          writePrefs({ providerId, modelId, quality: patch.quality || state.quality })
        },
        generate(key) {
          const state = store.ensure(key)
          submitPaint(key, {
            prompt: state.positive || draftOf(key).text,
            negative: state.negative,
          })
        },
        rework(key, promptText, file) {
          submitPaint(key, { prompt: promptText, source: file })
        },
        retry(key) {
          const state = store.ensure(key)
          const last = state.lastRequest
          if (!last) {
            actions.generate(key)
            return
          }
          submitPaint(key, {
            prompt: last.prompt,
            negative: last.negative,
            ratio: last.ratio,
            quality: last.quality,
            source: last.source,
          })
        },
        openInCanvas(key, file) {
          const layout = serviceOf('layout')
          let opened = false
          try {
            if (layout && typeof layout.selectPanel === 'function') {
              layout.selectPanel(PANEL_ID)
              opened = true
            }
          } catch {
            opened = false
          }
          if (!opened) {
            try {
              window.open(API + '/file/' + encodeURIComponent(file), '_blank', 'noopener')
            } catch {
              /* 弹窗被拦：下面的 note 会说明 */
            }
          }
          store.patch(key, {
            canvasNote: opened ? '已在侧栏画布中切换过去，最新的图会在刷新后出现在画布上' : '宿主没有暴露画布服务，改成新标签页打开了原图',
          })
        },
      }

      // ── 样式（只读宿主 token）──────────────────────────────────────────────────
      const CSS = `
  .tlcx-wrap{display:inline-flex;align-items:center;gap:6px;position:relative}
  .tlcx-inline{display:inline-flex;align-items:center;gap:6px}
.tlcx-inline:empty{display:none}
.tlcx-pick{position:relative;display:inline-flex;align-items:center;gap:3px;height:26px;padding:0 4px;border:0!important;border-radius:6px;background:transparent!important;box-shadow:none!important;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;white-space:nowrap}
.tlcx-pick:hover{color:var(--dsw-alias-label-primary)}
.tlcx-pick:focus-within{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)!important}
.tlcx-pick-label{pointer-events:none}
.tlcx-pick svg{position:static;flex:none;opacity:.55;pointer-events:none}
.tlcx-size-input{width:82px;height:26px;padding:0 6px;border:0!important;border-bottom:1px solid var(--dsw-alias-border-l1)!important;border-radius:0;background:transparent!important;box-shadow:none!important;color:var(--dsw-alias-label-primary);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;outline:none}
.tlcx-size-input:focus{border-bottom-color:var(--dsw-alias-brand-primary)!important}
.tlcx-card-slim{gap:6px;padding:8px 10px}
.tlcx-card-slim .tlcx-image{max-height:280px;object-fit:contain}
/* 开关打开后：正反向提示词与设置面板全部收起，只留进度与成图 */
.tlcx-pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1)!important;background:transparent!important;box-shadow:none!important;color:var(--dsw-alias-label-secondary);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;white-space:nowrap}
  .tlcx-pill:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
  .tlcx-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
  .tlcx-pill.is-on{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,var(--dsw-alias-border-l1))!important}
  .tlcx-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
  .tlcx-pill.is-on .tlcx-dot{background:var(--dsw-alias-brand-primary)}
  .tlcx-pill.is-busy .tlcx-dot{background:var(--dsw-alias-state-warn-primary);animation:tlcx-pulse 1.1s ease-in-out infinite}
  .tlcx-pill.is-error .tlcx-dot{background:var(--dsw-alias-state-error-primary)}
  @keyframes tlcx-pulse{0%,100%{opacity:1}50%{opacity:.35}}
  .tlcx-card{display:flex;flex-direction:column;gap:10px;margin:0 auto 10px;width:100%;max-width:820px;padding:10px 12px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:12px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;box-sizing:border-box}
  .tlcx-head{display:flex;align-items:center;gap:8px}
  .tlcx-title{display:flex;align-items:center;gap:6px;font-weight:600;color:var(--dsw-alias-label-primary)}
  .tlcx-spacer{flex:1}
  .tlcx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
  .tlcx-field{display:flex;flex-direction:column;gap:4px;min-width:0}
  .tlcx-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
  .tlcx-input,.tlcx-select,.tlcx-area{width:100%;box-sizing:border-box;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:12px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:6px 8px}
  .tlcx-area{resize:vertical;min-height:62px}
  .tlcx-input:focus,.tlcx-select:focus,.tlcx-area:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
  .tlcx-input:disabled,.tlcx-select:disabled,.tlcx-area:disabled{opacity:.6}
  .tlcx-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .tlcx-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:12px/1 system-ui,-apple-system,"Segoe UI",sans-serif;cursor:pointer;text-decoration:none}
  .tlcx-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l2)}
  .tlcx-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
  .tlcx-btn:disabled{opacity:.5;cursor:not-allowed}
  .tlcx-btn-primary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:#fff}
  .tlcx-btn-primary:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
  .tlcx-hint{font-size:11px;color:var(--dsw-alias-label-secondary)}
  .tlcx-error{color:var(--dsw-alias-state-error-primary)}
  .tlcx-warn{color:var(--dsw-alias-state-warning-primary,#c98a1b)}
  .tlcx-view{position:relative;display:flex;justify-content:center;border-radius:10px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}
  .tlcx-image{display:block;max-width:100%;max-height:420px;object-fit:contain}
  .tlcx-meta{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary)}
  .tlcx-meta b{font-weight:600;color:var(--dsw-alias-label-primary)}
  .tlcx-thumbs{display:flex;gap:6px;flex-wrap:wrap}
  .tlcx-thumb{width:48px;height:48px;padding:0;border-radius:8px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);cursor:pointer}
  .tlcx-thumb.is-active{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary)}
  .tlcx-thumb img{width:100%;height:100%;object-fit:cover;display:block}
  .tlcx-progress{position:relative;height:3px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent);overflow:hidden}
  .tlcx-progress span{position:absolute;inset:0 auto 0 0;background:var(--dsw-alias-brand-primary);transition:width .25s linear}
  .tlcx-spin{animation:tlcx-spin 1s linear infinite}
  @keyframes tlcx-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}
  .tlcx-panel-line{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
  `

      function ensureStyle() {
        if (typeof document === 'undefined') return
        let el = document.getElementById(STYLE_ID)
        if (!el) {
          el = document.createElement('style')
          el.id = STYLE_ID
          document.head.appendChild(el)
        }
        if (el.textContent !== CSS) el.textContent = CSS
      }

      // ── React 侧：按 sessionId 订阅 store ─────────────────────────────────────
      function useSession(key) {
        const [state, setState] = useState(() => store.ensure(key))
        useEffect(() => {
          setState(store.ensure(key))
          const off = store.subscribe(key, setState)
          return off
        }, [key])
        return state
      }

      // ── pill（conversation.composer.dock）──────────────────────────────────────
      function ImageGenPill(props) {
        const key = props && props.sessionId ? String(props.sessionId) : 'anon'
        const state = useSession(key)
        const busy = state.submitting || (state.job && (state.job.state === 'queued' || state.job.state === 'running'))
        const failed = Boolean(state.error)
        const className =
          'tlcx-pill' + (state.enabled ? ' is-on' : '') + (busy ? ' is-busy' : '') + (!busy && failed && state.enabled ? ' is-error' : '')
        const label = busy ? '生图中' : '生图'
        return h(
          'span',
          {
            className: 'tlcx-wrap',
            style: { display: 'inline-flex', alignItems: 'center', gap: '6px', position: 'relative' },
          },
          h(
            'button',
            {
              type: 'button',
              className,
              role: 'switch',
              'aria-checked': state.enabled,
              'aria-label': '生图开关',
              title: state.enabled ? '关闭生图：收起提示词与尺寸设置' : '开启生图：优化输入框里的提示词并准备出图',
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                height: '28px',
                padding: '0 9px',
                margin: 0,
                border:
                  '1px solid ' +
                  (state.enabled
                    ? 'color-mix(in srgb, var(--dsw-alias-brand-primary, #4f8cff) 45%, var(--dsw-alias-border-l1, rgba(255,255,255,.14)))'
                    : 'var(--dsw-alias-border-l1, rgba(255,255,255,.14))'),
                borderRadius: '999px',
                background: 'transparent',
                boxShadow: 'none',
                appearance: 'none',
                WebkitAppearance: 'none',
                color: state.enabled
                  ? 'var(--dsw-alias-brand-primary, #4f8cff)'
                  : 'var(--dsw-alias-label-secondary, rgba(235,238,245,.62))',
                font: 'inherit',
                fontSize: '12px',
                lineHeight: '1',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              },
              onClick: () => actions.toggle(key),
            },
            h('span', {
              className: 'tlcx-dot',
              'aria-hidden': 'true',
              style: {
                width: '6px',
                height: '6px',
                borderRadius: '999px',
                flex: 'none',
                background: state.enabled
                  ? 'var(--dsw-alias-brand-primary, #4f8cff)'
                  : 'var(--dsw-alias-label-secondary, rgba(235,238,245,.28))',
              },
            }),
            ICONS.image(13),
            h('span', null, label),
          ),
        )
      }

      // ── 工具条里的尺寸 / 比例 / 模型（和「生图」按钮同一行）──────────────────
      // 工具条容器的定位：宿主类名不稳定（实测 composer 根是 GRgSLq_root，没有 InputBar），
      // 所以先按类名猜，再退化成「带 textbox/contenteditable 的祖先」。隐藏 scope 与 Enter 守卫共用这一份。
      const composerRoot = (node) => {
        if (!node) return null
        const byClass = node.closest('[class*="InputBar"]')
        if (byClass) return byClass
        let el = node
        for (let i = 0; i < 10 && el; i += 1) {
          if (el !== node && el.querySelector('[role="textbox"],[contenteditable="true"]')) return el
          el = el.parentElement
        }
        return null
      }
      function ImageGenControls(props) {
        const key = props && props.sessionId ? String(props.sessionId) : 'anon'
        const state = useSession(key)
        const hostRef = useRef(null)
        const [openPick, setOpenPick] = useState('')

// 自绘下拉：菜单落在 hostRef 内部，点菜单项不算「外部」；点空白或 Esc 收起。
        useEffect(() => {
          if (!openPick) return undefined
          const onDown = (event) => {
            const node = hostRef.current
            if (node && event.target && node.contains(event.target)) return
            setOpenPick('')
          }
          const onKey = (event) => { if (event.key === 'Escape') setOpenPick('') }
          window.addEventListener('pointerdown', onDown, true)
          window.addEventListener('keydown', onKey, true)
          return () => {
            window.removeEventListener('pointerdown', onDown, true)
            window.removeEventListener('keydown', onKey, true)
          }
        }, [openPick])


        useEffect(() => {
          if (!state.enabled) return undefined
          const hidden = new Set()
          const KEYS = ['完全权限', '自动继续', 'AI 控制电脑', '召唤专家', '专家团', '专家']
          const norm = (s) => String(s || '').replace(/\s+/g, '')
          const hide = (el, node) => {
            if (!el || el === node || el.contains(node) || node.contains(el)) return
            if (el.querySelector('input,textarea,select')) return
            hidden.add(el)
            if (el.style.display !== 'none') el.style.display = 'none'
          }
          const apply = () => {
            const node = hostRef.current
            if (!node) return
            const bar = composerRoot(node)
            if (!bar) return
            bar.querySelectorAll('button,[role="button"],[role="switch"]').forEach((el) => {
              if (el.getBoundingClientRect().height > 40) return
              const name = norm(el.getAttribute('aria-label') || '') + norm(el.textContent)
              if (!name) return
              if (!KEYS.some((k) => name.indexOf(k) >= 0)) return
              hide(el, node)
            })
            bar.querySelectorAll('span,p').forEach((el) => {
              if (el.childElementCount) return
              if (el.getBoundingClientRect().height > 40) return
              const text = norm(el.textContent)
              if (!text || KEYS.indexOf(text) < 0) return
              hide(el, node)
            })
          }
          apply()
          const observer = new MutationObserver(() => apply())
          const self = hostRef.current
          const scope0 = composerRoot(self)
          if (scope0) observer.observe(scope0, { childList: true, subtree: true })
          const timer = setInterval(apply, 400)
          return () => {
            clearInterval(timer)
            observer.disconnect()
            hidden.forEach((el) => { el.style.display = '' })
          }
        }, [state.enabled])

        // 模型：不再单独给下拉，用 provider 默认模型（原生选择器选生图模型时也认）
        useEffect(() => {
          if (!state.enabled || !state.config) return undefined
          const provider = findProvider(state.config, state.providerId)
          const models = (provider && provider.models) || []
          if (models.length === 0) return undefined
          const current = state.modelId
          if (current && models.some((item) => item.id === current)) return undefined
          const next = (provider && provider.defaultModel) || (models[0] && models[0].id) || ''
          if (next && next !== current) actions.setField(key, 'modelId', next)
          return undefined
        }, [state.enabled, state.config, state.providerId, state.modelId, key])

        useEffect(() => {
          if (!state.enabled) return undefined
          const onKey = (event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
            const target = event.target
            if (!target || typeof target.closest !== 'function') return
            if (!composerRoot(target)) return
            event.preventDefault()
            event.stopPropagation()
            actions.fire(key)
          }
          window.addEventListener('keydown', onKey, true)
          return () => window.removeEventListener('keydown', onKey, true)
        }, [state.enabled, key])

        if (!state.enabled) return h('span', { ref: hostRef, className: 'tlcx-inline' })
        const config = state.config
        const qualities = ((config && config.qualities) || DEFAULT_QUALITIES).filter((item) => !item.apiOnly || item.key === '8k')
        const presetKeys = config && config.ratios ? Object.keys(config.ratios) : DEFAULT_RATIOS.map((item) => item.key)
        const nowModel = findModel(config, state.providerId, state.modelId)
        // 视觉一律走行内样式：宿主给 composer 里的 select/button 挂了类选择器（0.20.6 实测把 transparent 盖掉），
        // 而插件注入的 <style> 在部分会话上下文里根本没进作用域（0.20.7 实测 opacity:0 完全没生效，
        // 屏幕上同时出现「自绘文字 + 原生 select 框」两份）。所以不再和宿主抢样式：
        // 不用原生 select（OS 控件的箭头和底色本来也压不住），改成自绘按钮 + 自绘菜单，颜色全部写成行内 style。
        const S = {
          muted: 'var(--dsw-alias-label-secondary, rgba(235,238,245,.62))',
          strong: 'var(--dsw-alias-label-primary, #eef1f7)',
          line: 'var(--dsw-alias-border-l1, rgba(255,255,255,.14))',
          brand: 'var(--dsw-alias-brand-primary, #4f8cff)',
          rise: 'var(--dsw-alias-bg-elevated, #23252b)',
        }
        const ratioLabel = (item) => {
          const raw = String((item && item.label) || (item && item.key) || item || '')
          const token = raw.match(/\d+\s*:\s*\d+/)
          if (token) return token[0].replace(/\s+/g, '')
          const byKey = String((item && item.key) || item || '').match(/\d+\s*:\s*\d+/)
          if (byKey) return byKey[0].replace(/\s+/g, '')
          return raw || '1:1'
        }
        const ratioEntries = () => {
          const ratios = config && config.ratios
          if (Array.isArray(ratios)) {
            return ratios.map((item, index) => ({
              value: String((item && item.key) || item || index + 1),
              label: /^\d+$/.test(ratioLabel(item)) && DEFAULT_RATIOS[index] ? ratioLabel(DEFAULT_RATIOS[index]) : ratioLabel(item),
            }))
          }
          if (ratios && typeof ratios === 'object') {
            return Object.keys(ratios).map((item) => ({
              value: String(item),
              label: ratioLabel({ key: item, label: ratios[item] }),
            }))
          }
          return DEFAULT_RATIOS.map((item) => ({ value: item.key, label: ratioLabel(item) }))
        }
        const pick = (id, label, value, options, field) => {
          const picked = options.find((item) => item.value === value) || options[0] || { label: '' }
          const open = openPick === id
          return h(
            'span',
            { key: id, className: 'tlcx-pick', style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
            [
              h(
                'button',
                {
                  key: 'btn',
                  type: 'button',
                  className: 'tlcx-pick-btn',
                  title: label + '：' + picked.label,
                  'aria-label': label + '，当前 ' + picked.label,
                  'aria-haspopup': 'listbox',
                  'aria-expanded': open ? 'true' : 'false',
                  onClick: (event) => {
                    if (open) {
                      setOpenPick('')
                      return
                    }
                    setOpenPick(id)
                  },
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '3px',
                    height: '26px',
                    margin: 0,
                    padding: '0 2px',
                    border: '0',
                    outline: 'none',
                    borderRadius: '6px',
                    background: 'transparent',
                    boxShadow: 'none',
                    appearance: 'none',
                    WebkitAppearance: 'none',
                    color: open ? S.strong : S.muted,
                    font: 'inherit',
                    fontSize: '12px',
                    lineHeight: '1',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  },
                },
                [
                  h('span', { key: 'label', className: 'tlcx-pick-label', style: { pointerEvents: 'none' } }, picked.label),
                  ICONS.chevron(9),
                ],
              ),
              open
                ? h(
                    'span',
                    {
                      key: 'menu',
                      role: 'listbox',
                      className: 'tlcx-menu',
                      style: {
                        position: 'absolute',
                        zIndex: '2147483000',
                        left: '0',
                        bottom: 'calc(100% + 6px)',
                        minWidth: '128px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '2px',
                        padding: '4px',
                        border: '1px solid ' + S.line,
                        borderRadius: '10px',
                        background: S.rise,
                        boxShadow: '0 14px 34px rgba(0,0,0,.45)',
                      },
                    },
                    options.map((item) => {
                      const active = item.value === value
                      return h(
                        'button',
                        {
                          key: item.value,
                          type: 'button',
                          role: 'option',
                          'aria-selected': active ? 'true' : 'false',
                          onClick: (event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            setOpenPick('')
                            actions.setField(key, field, item.value)
                          },
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '10px',
                            width: '100%',
                            height: '26px',
                            padding: '0 8px',
                            border: '0',
                            borderRadius: '6px',
                            background: active ? 'color-mix(in srgb, ' + S.brand + ' 20%, transparent)' : 'transparent',
                            color: active ? S.strong : S.muted,
                            font: 'inherit',
                            fontSize: '12px',
                            textAlign: 'left',
                            cursor: 'pointer',
                            whiteSpace: 'nowrap',
                          },
                        },
                        [h('span', { key: 'text' }, item.label), active ? ICONS.check(11) : null],
                      )
                    }),
                  )
                : null,
            ],
          )
        }
        return h('span', {
          ref: hostRef,
          className: 'tlcx-inline',
          style: { display: 'inline-flex', alignItems: 'center', gap: '4px', position: 'relative' },
        }, [
          pick('size', nowModel ? '尺寸档 · ' + (nowModel.label || nowModel.id) : '尺寸档', state.quality, qualities.map((item) => ({ value: item.key, label: item.label || item.key })), 'quality'),
          pick('ratio', '画面比例', state.ratio, ratioEntries().concat([{ value: CUSTOM_RATIO, label: '自定义' }]), 'ratio'),
          state.ratio === CUSTOM_RATIO
            ? h('input', {
                key: 'custom',
                className: 'tlcx-size-input',
                value: state.customSize || '',
                placeholder: '1024x1024',
                spellCheck: false,
                'aria-label': '自定义尺寸',
                onChange: (event) => actions.setField(key, 'customSize', event.target.value),
                style: {
                  width: '78px',
                  height: '26px',
                  padding: '0 4px',
                  margin: 0,
                  border: '0',
                  borderBottom: '1px solid ' + S.line,
                  borderRadius: 0,
                  background: 'transparent',
                  boxShadow: 'none',
                  color: S.strong,
                  font: 'inherit',
                  fontSize: '12px',
                  outline: 'none',
                },
              })
            : null,
        ])
      }


      // ── 结果卡片 + 设置面板（conversation.input.dock）─────────────────────────
      function ImageGenDock(props) {
        const key = props && props.sessionId ? String(props.sessionId) : 'anon'
        const state = useSession(key)
        const [rework, setRework] = useState('')

        // 打开即拉配置；配置里没有可用提供商时不再反复重试
        useEffect(() => {
          if (!state.enabled) return
          if (state.config || state.loadingConfig || state.configError) return
          loadConfig(key)
        }, [state.enabled, state.config, state.loadingConfig, state.configError, key])

        // 组件卸载时别把轮询计时器留在后台
        useEffect(() => () => stopPolling(key), [key])

        if (!state.enabled) return null

        const config = state.config
        const provider = findProvider(config, state.providerId)
        const model = findModel(config, state.providerId, state.modelId)
        const noKey = Boolean(provider && !provider.available)
        const noConfig = !config && !state.loadingConfig
        const ratio = effectiveRatio(state)
        const ratioInvalid = state.ratio === CUSTOM_RATIO && !ratio
        const quality = effectiveQuality(state)
        const downgraded8k = state.quality === '8k' && quality !== '8k'
        const job = state.job
        const running = Boolean(state.submitting || (job && (job.state === 'queued' || job.state === 'running')))
        const results = state.results || []
        const activeIndex = Math.min(state.activeIndex || 0, Math.max(results.length - 1, 0))
        const active = results[activeIndex] || null
        const qualityOptions = (config ? config.qualities : DEFAULT_QUALITIES).filter((q) => !q.apiOnly || q.key === '8k')
        const ratioOptions = (config ? config.ratios : DEFAULT_RATIOS).concat([{ key: CUSTOM_RATIO, label: '自定义 WxH' }])

        const header = h(
          'div',
          { className: 'tlcx-head', key: 'head' },
          h('span', { className: 'tlcx-title' }, ICONS.spark(14), h('span', null, '生图')),
          h('span', { className: 'tlcx-hint' }, running ? '正在出图…' : model ? model.label : '未选择模型'),
          h('span', { className: 'tlcx-spacer' }),
          h(
            'button',
            { type: 'button', className: 'tlcx-btn', onClick: () => actions.close(key), title: '关闭生图，恢复原来的输入框' },
            ICONS.close(13),
            h('span', null, '关闭'),
          ),
        )

        // 提示词两栏：正向（多行）+ 反向（单行）
        const promptBlock = h(
          'div',
          { className: 'tlcx-field', key: 'prompt' },
          h(
            'div',
            { className: 'tlcx-panel-line' },
            h('span', { className: 'tlcx-label' }, '正向提示词'),
            h(
              'button',
              { type: 'button', className: 'tlcx-btn', onClick: () => actions.syncDraft(key), title: '把输入框里的文字读进这里' },
              ICONS.sync(12),
              h('span', null, '读入输入框'),
            ),
            h(
              'button',
              { type: 'button', className: 'tlcx-btn', onClick: () => actions.optimize(key), disabled: state.optimize === 'running' },
              h('span', { className: state.optimize === 'running' ? 'tlcx-spin' : undefined }, ICONS.spark(12)),
              h('span', null, state.optimize === 'running' ? '优化中' : '优化'),
            ),
          ),
          h('textarea', {
            className: 'tlcx-area',
            value: state.positive,
            placeholder: '在这里写下想画什么；开启开关时也会自动带入输入框里的文字',
            spellCheck: false,
            onChange: (e) => actions.setField(key, 'positive', e.target.value),
          }),
        )

        const negativeBlock = h(
          'div',
          { className: 'tlcx-field', key: 'negative' },
          h('span', { className: 'tlcx-label' }, '反向提示词'),
          h('input', {
            className: 'tlcx-input',
            value: state.negative,
            placeholder: '不想出现的东西（可留空）',
            spellCheck: false,
            onChange: (e) => actions.setField(key, 'negative', e.target.value),
          }),
        )

        const ratioBlock = h(
          'div',
          { className: 'tlcx-field', key: 'ratio' },
          h('span', { className: 'tlcx-label' }, '尺寸 / 比例'),
          h(
            'select',
            {
              className: 'tlcx-select',
              value: state.ratio,
              onChange: (e) => actions.setField(key, 'ratio', e.target.value),
            },
            ratioOptions.map((r) => h('option', { key: r.key, value: r.key }, r.key === CUSTOM_RATIO ? r.label : r.label + '（' + r.key + '）')),
          ),
          state.ratio === CUSTOM_RATIO
            ? h('input', {
                className: 'tlcx-input',
                value: state.customSize,
                placeholder: '例如 1024x1536',
                spellCheck: false,
                onChange: (e) => actions.setField(key, 'customSize', e.target.value),
              })
            : null,
          ratioInvalid ? h('span', { className: 'tlcx-hint tlcx-error' }, '写成 1024x1024 这样') : null,
          state.ratio === CUSTOM_RATIO && ratio ? h('span', { className: 'tlcx-hint' }, '折算比例 ' + ratio) : null,
        )

        const qualityBlock = h(
          'div',
          { className: 'tlcx-field', key: 'quality' },
          h('span', { className: 'tlcx-label' }, '清晰度'),
          h(
            'select',
            {
              className: 'tlcx-select',
              value: state.quality,
              onChange: (e) => actions.setField(key, 'quality', e.target.value),
            },
            qualityOptions.map((q) => h('option', { key: q.key, value: q.key }, q.label)),
          ),
          downgraded8k ? h('span', { className: 'tlcx-hint' }, '当前模型不支持 8K，按 4K 出图') : null,
          model && model.capText ? h('span', { className: 'tlcx-hint' }, model.capText) : null,
        )

        const modelBlock = h(
          'div',
          { className: 'tlcx-field', key: 'model', style: { gridColumn: '1 / -1' } },
          h('span', { className: 'tlcx-label' }, '生图模型'),
          h(
            'select',
            {
              className: 'tlcx-select',
              value: state.providerId + '\u0000' + state.modelId,
              onChange: (e) => {
                const parts = String(e.target.value).split('\u0000')
                actions.selectModel(key, parts[0] || '', parts[1] || '')
              },
            },
            (config ? config.providers : []).map((p) =>
              h(
                'optgroup',
                { key: p.id, label: p.label + (p.available ? '' : '（未配置密钥）') },
                p.models.map((m) =>
                  h(
                    'option',
                    { key: p.id + '|' + m.id, value: p.id + '\u0000' + m.id, disabled: !p.available },
                    m.label + (m.capText ? ' · ' + m.capText : ''),
                  ),
                ),
              ),
            ),
          ),
          noConfig ? h('span', { className: 'tlcx-hint' }, state.loadingConfig ? '正在读取配置…' : '还没读到配置') : null,
        )

        const actionRow = h(
          'div',
          { className: 'tlcx-row', key: 'actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'tlcx-btn tlcx-btn-primary',
              disabled: running || noKey || noConfig || ratioInvalid,
              onClick: () => actions.generate(key),
              title: noKey ? '该提供商没有配置密钥' : '按当前提示词与尺寸出图',
            },
            h('span', { className: running ? 'tlcx-spin' : undefined }, ICONS.spark(13)),
            h('span', null, running ? '生成中' : '生成'),
          ),
          h(
            'button',
            { type: 'button', className: 'tlcx-btn', onClick: () => actions.reloadConfig(key), disabled: state.loadingConfig },
            ICONS.retry(13),
            h('span', null, '刷新配置'),
          ),
          state.optimizeNote ? h('span', { className: 'tlcx-hint' }, state.optimizeNote) : null,
        )

        const hints = []
        if (state.loadingConfig) hints.push(h('span', { className: 'tlcx-hint', key: 'loading' }, '正在读取生图配置…'))
        if (state.configError)
          hints.push(
            h(
              'span',
              { className: 'tlcx-hint tlcx-error', key: 'cfgerr' },
              state.configError,
              ' ',
              h('button', { type: 'button', className: 'tlcx-btn', onClick: () => actions.reloadConfig(key) }, ICONS.retry(12), h('span', null, '重试')),
            ),
          )
        if (noKey)
          hints.push(
            h(
              'span',
              { className: 'tlcx-hint tlcx-error', key: 'nokey' },
              '提供商「' + provider.label + '」没有配置密钥' + (provider.keyEnv ? '（' + provider.keyEnv + '）' : '') + '，生成按钮已禁用',
            ),
          )
        if (config && !config.providers.some((p) => p.available) && !noKey)
          hints.push(h('span', { className: 'tlcx-hint tlcx-error', key: 'noany' }, '所有 API 提供商都没有密钥，先去设置里填一个再回来'))

        const progressCard = running
          ? h(
              'div',
              { className: 'tlcx-field', key: 'progress' },
              h('div', { className: 'tlcx-progress' }, h('span', { style: { width: Math.max(4, Math.min(100, job && job.progress ? job.progress : 8)) + '%' } })),
              h(
                'span',
                { className: 'tlcx-hint' },
                (job && job.state === 'queued' ? '排队中' : '生成中') +
                  (job && job.elapsedMs ? ' · 已用 ' + formatSeconds(job.elapsedMs) : '') +
                  (job && job.progress ? ' · ' + Math.round(job.progress) + '%' : ''),
              ),
            )
          : null

        const errorCard = state.error
          ? h(
              'div',
              { className: 'tlcx-row', key: 'error' },
              h('span', { className: 'tlcx-hint tlcx-error' }, state.error),
              state.errorRetryable ? h('button', { type: 'button', className: 'tlcx-btn', onClick: () => actions.retry(key) }, ICONS.retry(12), h('span', null, '重试')) : null,
            )
          : null

        // 能力降级说明：用户选的尺寸/型号没被网关满足时，把「选了什么、实际是什么、为什么」写在卡片里
        const degradeCard = state.degradeNote
          ? h(
              'div',
              { className: 'tlcx-row', key: 'degrade' },
              h('span', { className: 'tlcx-hint tlcx-warn' }, state.degradeNote),
              state.degradeFix && state.degradeFix.to && state.degradeFix.to !== state.modelId
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'tlcx-btn',
                      title: '把模型换成能出这个尺寸的同族型号',
                      onClick: () => actions.selectModel(key, state.providerId, state.degradeFix.to),
                    },
                    '换 ' + state.degradeFix.to,
                  )
                : null,
            )
          : null

        const resultCard = active
          ? h(
              'div',
              { key: 'result', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h(
                'div',
                { className: 'tlcx-view' },
                h('img', {
                  className: 'tlcx-image',
                  src: active.url,
                  alt: '生图结果',
                  loading: 'lazy',
                }),
              ),
              h(
                'div',
                { className: 'tlcx-meta' },
                active.width && active.height ? h('span', null, '尺寸 ', h('b', null, active.width + '×' + active.height)) : null,
                active.model ? h('span', null, '模型 ', h('b', null, active.model)) : null,
                active.ratio ? h('span', null, '比例 ', h('b', null, active.ratio)) : null,
                active.elapsedMs ? h('span', null, '耗时 ', h('b', null, formatSeconds(active.elapsedMs))) : null,
                active.file ? h('span', null, '文件 ', h('b', null, active.file)) : null,
              ),
              active.prompt ? h('span', { className: 'tlcx-hint' }, active.prompt) : null,
              h(
                'div',
                { className: 'tlcx-row' },
                h(
                  'a',
                  {
                    className: 'tlcx-btn',
                    href: API + '/file/' + encodeURIComponent(active.file) + '?download=1',
                    download: active.file,
                    title: '下载原图',
                  },
                  ICONS.download(13),
                  h('span', null, '下载'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'tlcx-btn', onClick: () => actions.openInCanvas(key, active.file), title: '在侧栏画布里打开这张图' },
                  ICONS.grid(13),
                  h('span', null, '在画布中打开'),
                ),
                state.canvasNote ? h('span', { className: 'tlcx-hint' }, state.canvasNote) : null,
              ),
              h(
                'div',
                { className: 'tlcx-row' },
                h('input', {
                  className: 'tlcx-input',
                  style: { flex: '1 1 220px', width: 'auto' },
                  value: rework,
                  placeholder: '继续修改：写下这次要怎么改（例如「把背景换成雨夜的霓虹街道」）',
                  spellCheck: false,
                  onChange: (e) => setRework(e.target.value),
                  onKeyDown: (e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && rework.trim()) {
                      actions.rework(key, rework.trim(), active.file)
                    }
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tlcx-btn',
                    disabled: running || !rework.trim(),
                    onClick: () => actions.rework(key, rework.trim(), active.file),
                  },
                  ICONS.spark(13),
                  h('span', null, '继续修改'),
                ),
              ),
              results.length > 1
                ? h(
                    'div',
                    { className: 'tlcx-thumbs' },
                    results.map((item, index) =>
                      h(
                        'button',
                        {
                          key: item.file + '#' + index,
                          type: 'button',
                          className: 'tlcx-thumb' + (index === activeIndex ? ' is-active' : ''),
                          onClick: () => actions.setField(key, 'activeIndex', index),
                          title: item.file,
                        },
                        h('img', { src: item.url, alt: '', loading: 'lazy' }),
                      ),
                    ),
                  )
                : null,
            )
          : null

        // 设置项都在输入框工具条那一行，这里只留进度与成图（不重复暴露提示词）
        const showCard = Boolean(running || state.error || active || noKey || state.configError)
        if (!showCard) return null
        return h(
          'div',
          { className: 'tlcx-card tlcx-card-slim', 'data-tlcx': 'imagegen' },
          h(
            'div',
            { className: 'tlcx-head', key: 'head' },
            h('span', { className: 'tlcx-title' }, ICONS.spark(14), h('span', null, '生图')),
            h('span', { className: 'tlcx-hint' }, running ? '正在出图…' : active ? active.width + '×' + active.height : state.error ? '上次没成功' : '待生成'),
            h('span', { className: 'tlcx-spacer' }),
            h('button', { type: 'button', className: 'tlcx-btn', onClick: () => actions.close(key), title: '关闭生图，恢复原来的输入框' }, ICONS.close(13), h('span', null, '关闭')),
          ),
          progressCard,
          errorCard,
          degradeCard,
          resultCard,
        )
      }

      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return
      // 工具条行（和「完全权限 / 自动继续 / 模型选择器」同一行）
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'tlcomfyui-imagegen',
            order: 40,
            inject: (sessionId) => ({ sessionId }),
          },
          ImageGenPill,
        ),
      )
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.left',
            id: 'tlcomfyui-imagegen-controls',
            order: 41,
            inject: (sessionId) => ({ sessionId }),
          },
          ImageGenControls,
        ),
      )
      // 结果只留进度与成图
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'tlcomfyui-imagegen-card',
            order: 120,
            inject: (sessionId) => ({ sessionId }),
          },
          ImageGenDock,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = ensureStyle()
        const off = ctx.effect(() => () => {
          if (style.created && style.el.parentNode) style.el.parentNode.removeChild(style.el)
        })

        // 会话内的生图开关与结果卡（composer 两个 slot）
        mountComposer(ctx)

        // 侧栏入口：id 必须与 main 的 key 一致，侧栏才地址得到这块面板
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 60,
              label: '画布',
            },
            function CanvasEntryIcon(props) {
              return h(
                'span',
                {
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: props.size,
                    height: props.size,
                    color: props.active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                  },
                },
                h(IconPanel, { size: props.size, active: props.active }),
              )
            },
          ),
        )

        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID, order: 60 }, CanvasPanel),
        )

        return off
      },
    }
  },
})
