// QR 即時掃描逐幀模擬：靜態場景（照片 / 合成）每個連續送 N 幀，鏡射 src/frame-pipeline.ts 的非點陣流程——
// ScaleController（階梯 / 候選放大 / 放大級）+ ColorCycler（灰階輪替）+ 與 wasm-worker.ts 相同的 zxing 選項。
// 量每個場景：命中幀數、首次命中幀、「連續 2 幀」確認（= debounceFrames 2 後真的會發 decoded）。
//
// 用法：node scripts/sim-qr.mjs [--photos <png...> | --photos-dir <dir> | --sequence <framesDir>] [--synthetic] [--frames 30]
//       [--color auto|luminance|max] [--upscale 0|2|3] [--roi x,y,w,h] [--verbose]
// 照片會先縮到 1080 寬（= iPad 後鏡頭 1080p 串流）當成「相機幀」。改 src/frame-pipeline.ts 的流程要同步改這裡。
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PNG } from 'pngjs'

const coreDir = resolve(import.meta.dirname, '../packages/core')
const rq = createRequire(join(coreDir, 'package.json'))
const { prepareZXingModule, readBarcodes } = await import(pathToFileURL(rq.resolve('zxing-wasm/reader')).href)
const QRCode = (await import(pathToFileURL(rq.resolve('qrcode')).href)).default
const core = await import(pathToFileURL(join(coreDir, 'dist/index.js')).href)
const { createScaleController, createColorCycler, DEFAULT_DECODE_SCALE } = core
await prepareZXingModule({ overrides: { wasmBinary: readFileSync(rq.resolve('zxing-wasm/reader/zxing_reader.wasm')) }, fireImmediately: true })

const args = process.argv.slice(2)
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 ? args[i + 1] : d
}
const list = (n) => {
  const i = args.indexOf(`--${n}`)
  if (i < 0) return []
  const out = []
  for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j++) out.push(args[j])
  return out
}
const FRAMES = Number(opt('frames', '30'))
const colorMode = opt('color', 'auto')
const upscale = Number(opt('upscale', String(DEFAULT_DECODE_SCALE.upscale ?? 0)))
const upscaleArg = args.includes('--upscale')
const verbose = args.includes('--verbose')
const roiArg = opt('roi', null)
const roi = roiArg ? (([x, y, width, height]) => ({ x, y, width, height }))(roiArg.split(',').map(Number)) : null
const decodeScale = { ...DEFAULT_DECODE_SCALE, ...(upscaleArg ? { upscale } : {}) }

// ---------- 影像（RGBA） ----------
function loadPng(path) {
  const png = PNG.sync.read(readFileSync(path))
  return { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height }
}
/** RGBA 裁切 + 縮放：縮小用區域平均（≈ drawImage 縮小），放大用雙線性（≈ imageSmoothing 放大）。 */
function cropResize(img, crop, tw, th) {
  const { data, width: W, height: H } = img
  const out = new Uint8ClampedArray(tw * th * 4)
  const sx = crop.width / tw
  const sy = crop.height / th
  if (sx >= 1 && sy >= 1) {
    for (let y = 0; y < th; y++) {
      const y0 = crop.y + y * sy
      const y1 = y0 + sy
      for (let x = 0; x < tw; x++) {
        const x0 = crop.x + x * sx
        const x1 = x0 + sx
        let r = 0, g = 0, b = 0, c = 0
        for (let yy = Math.floor(y0); yy < Math.min(H, Math.ceil(y1)); yy++)
          for (let xx = Math.floor(x0); xx < Math.min(W, Math.ceil(x1)); xx++) {
            const i = (yy * W + xx) * 4
            r += data[i]; g += data[i + 1]; b += data[i + 2]; c++
          }
        const o = (y * tw + x) * 4
        out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = 255
      }
    }
    return out
  }
  for (let y = 0; y < th; y++) {
    const fy0 = Math.min(H - 1, Math.max(0, crop.y + (y + 0.5) * sy - 0.5))
    const y0 = Math.floor(fy0), y1 = Math.min(H - 1, y0 + 1), fy = fy0 - y0
    for (let x = 0; x < tw; x++) {
      const fx0 = Math.min(W - 1, Math.max(0, crop.x + (x + 0.5) * sx - 0.5))
      const x0 = Math.floor(fx0), x1 = Math.min(W - 1, x0 + 1), fx = fx0 - x0
      const o = (y * tw + x) * 4
      for (let c = 0; c < 3; c++) {
        const a = data[(y0 * W + x0) * 4 + c] * (1 - fx) + data[(y0 * W + x1) * 4 + c] * fx
        const b = data[(y1 * W + x0) * 4 + c] * (1 - fx) + data[(y1 * W + x1) * 4 + c] * fx
        out[o + c] = a * (1 - fy) + b * fy
      }
      out[o + 3] = 255
    }
  }
  return out
}
/**
 * 灰階，展開成 RGBA 灰（readBarcodes 會轉回同一個值）。`luminance` / `max` 與 zxing-pixmap.ts 相同；
 * 其餘是實驗模式（--max-as <mode> 讓 ColorCycler 的 'max' 改用它）：
 * - `lumcomp`：亮度 + 低頻色彩補償 = Y + maxfilter_r(max(R,G,B) − Y)。細節全來自 Y（不受 4:2:0 影響），
 *   補償只取色彩的低頻，讓彩色底（青 / 黃）跟白底一樣亮
 */
const COMP_R = Number(opt('comp-r', '4'))
function toGrayRgba(rgba, mode, w, h) {
  const n = rgba.length >> 2
  const o = new Uint8ClampedArray(rgba.length)
  if (mode === 'lumcomp') {
    const y = new Float32Array(n), d = new Float32Array(n)
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2]
      y[i] = (306 * r + 601 * g + 117 * b + 512) / 1024
      d[i] = Math.max(r, g, b) - y[i]
    }
    // 可分離 max 濾波（naive，實驗用）
    const t = new Float32Array(n), R = COMP_R
    for (let yy = 0; yy < h; yy++) for (let x = 0; x < w; x++) { let m = 0; for (let k = Math.max(0, x - R); k <= Math.min(w - 1, x + R); k++) m = Math.max(m, d[yy * w + k]); t[yy * w + x] = m }
    for (let yy = 0; yy < h; yy++) for (let x = 0; x < w; x++) { let m = 0; for (let k = Math.max(0, yy - R); k <= Math.min(h - 1, yy + R); k++) m = Math.max(m, t[k * w + x]); const v = y[yy * w + x] + m; const j = (yy * w + x) * 4; o[j] = o[j + 1] = o[j + 2] = v; o[j + 3] = 255 }
    return o
  }
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2]
    const v = mode === 'max' ? Math.max(r, g, b) : mode === 'b' ? b : mode === 'g' ? g : (306 * r + 601 * g + 117 * b + 512) >> 10
    o[j] = o[j + 1] = o[j + 2] = v
    o[j + 3] = 255
  }
  return o
}

/**
 * 模擬 MediaStream / 相機的 YUV 4:2:0：RGB → Y（全解析度）+ Cb/Cr（2×2 平均）→ RGB（BT.601 full range）。
 * 每個 MediaStreamTrack 的幀都是這樣（iPad 相機原生 NV12），色彩只有一半解析度。
 */
function yuv420(img) {
  const { data, width: W, height: H } = img
  const out = new Uint8ClampedArray(data.length)
  const Y = new Float32Array(W * H), Cb = new Float32Array(W * H), Cr = new Float32Array(W * H)
  for (let i = 0, j = 0; i < W * H; i++, j += 4) {
    const r = data[j], g = data[j + 1], b = data[j + 2]
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b
    Cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b
    Cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b
  }
  for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
    const idx = [y * W + x, y * W + Math.min(W - 1, x + 1), Math.min(H - 1, y + 1) * W + x, Math.min(H - 1, y + 1) * W + Math.min(W - 1, x + 1)]
    const cb = (Cb[idx[0]] + Cb[idx[1]] + Cb[idx[2]] + Cb[idx[3]]) / 4, cr = (Cr[idx[0]] + Cr[idx[1]] + Cr[idx[2]] + Cr[idx[3]]) / 4
    for (const i of new Set(idx)) {
      const j = i * 4
      out[j] = Y[i] + 1.402 * cr
      out[j + 1] = Y[i] - 0.344136 * cb - 0.714136 * cr
      out[j + 2] = Y[i] + 1.772 * cb
      out[j + 3] = 255
    }
  }
  return { ...img, data: out }
}
const useYuv = args.includes('--yuv420')
/**
 * 實驗：低通（box blur，半徑 BLUR）抹掉拍螢幕時的像素網格（screen-door / moiré）。
 * --blur-alt：只在奇數幀做（與原圖交替），看「多一個變體」而非「全換」的效果。
 */
// 預設與 core 的 lowPass: true 相同（半徑 1、縮放比 ≥ 0.9 的幀）；--no-lowpass 關閉
const BLUR = args.includes('--no-lowpass') ? 0 : Number(opt('blur', '1'))
const BLUR_ALT = args.includes('--blur-alt')
/** 只在解碼影像縮放比 ≥ 這個值時模糊（縮小時的區域平均本身就是低通）。 */
const BLUR_MIN_SCALE = Number(opt('blur-min-scale', '0.9'))
function boxBlurRgba(rgba, w, h, r) {
  const n = w * h, a = new Float32Array(n), t = new Float32Array(n)
  for (let i = 0; i < n; i++) a[i] = rgba[i * 4]
  for (let y = 0; y < h; y++) { let acc = 0; const row = y * w
    for (let x = -r; x <= r; x++) acc += a[row + Math.min(w - 1, Math.max(0, x))]
    for (let x = 0; x < w; x++) { t[row + x] = acc / (2 * r + 1); acc += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)] } }
  const o = new Uint8ClampedArray(rgba.length)
  for (let x = 0; x < w; x++) { let acc = 0
    for (let y = -r; y <= r; y++) acc += t[Math.min(h - 1, Math.max(0, y)) * w + x]
    for (let y = 0; y < h; y++) { const v = acc / (2 * r + 1), j = (y * w + x) * 4; o[j] = o[j + 1] = o[j + 2] = v; o[j + 3] = 255
      acc += t[Math.min(h - 1, y + r + 1) * w + x] - t[Math.max(0, y - r) * w + x] } }
  return o
}
const maxAs = opt('max-as', 'max')

// ---------- 場景 ----------
function toCameraFrame(img) {
  if (img.width <= 1080) return useYuv ? yuv420(img) : img
  const tw = 1080
  const th = Math.round((img.height * tw) / img.width)
  const f = { data: cropResize(img, { x: 0, y: 0, width: img.width, height: img.height }, tw, th), width: tw, height: th }
  return useYuv ? yuv420(f) : f
}
let seed = 7
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32)
/** 1080×1440 的幀：木紋底 + 標籤（底色 bg）+ QR（墨色 ink），每模組 m px，模糊 σ≈0.8，雜訊。 */
function synthetic(text, m, ink, bg, around) {
  const W = 1080, H = 1440
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' })
  const N = qr.modules.size
  const f = new Float32Array(W * H * 3)
  for (let i = 0; i < W * H; i++) { const t = (Math.sin(i * 0.0007) + 1) * 10; f[i * 3] = around[0] + t; f[i * 3 + 1] = around[1] + t; f[i * 3 + 2] = around[2] + t }
  const side = (N + 2) * m // 標籤只留 1 模組邊（照片的實際情況）
  const ox = Math.round(W / 2 - side / 2 + (rnd() - 0.5) * 40), oy = Math.round(H / 2 - side / 2 + (rnd() - 0.5) * 40)
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const u = Math.floor(x / m) - 1, v = Math.floor(y / m) - 1
    const dark = u >= 0 && v >= 0 && u < N && v < N && qr.modules.get(v, u)
    const c = dark ? ink : bg
    const i = ((oy + y) * W + ox + x) * 3
    f[i] = c[0]; f[i + 1] = c[1]; f[i + 2] = c[2]
  }
  // 3×3 近似高斯模糊 + 雜訊
  const data = new Uint8ClampedArray(W * H * 4)
  const k = [1, 2, 1]
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let a = 0, s = 0
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const yy = Math.min(H - 1, Math.max(0, y + j)), xx = Math.min(W - 1, Math.max(0, x + i))
      const w = k[i + 1] * k[j + 1]; a += f[(yy * W + xx) * 3 + c] * w; s += w
    }
    data[(y * W + x) * 4 + c] = a / s + (rnd() - 0.5) * 10
  }
  for (let i = 0; i < W * H; i++) data[i * 4 + 3] = 255
  return { data, width: W, height: H, expect: text }
}

const scenes = []
for (const p of list('photos')) scenes.push({ name: p.split(/[\\/]/).pop(), img: toCameraFrame(loadPng(p)) })
const pd = opt('photos-dir', null)
if (pd) for (const f of readdirSync(pd).filter((x) => x.toLowerCase().endsWith('.png')).sort()) scenes.push({ name: f, img: toCameraFrame(loadPng(join(pd, f))) })
// 連續幀（影片抽幀）：一個場景、狀態延續，每 tick 讀下一張（逐張載入，不全放記憶體）
const seqDir = opt('sequence', null)
if (seqDir) {
  const files = readdirSync(seqDir).filter((x) => x.toLowerCase().endsWith('.png')).sort().map((f) => join(seqDir, f))
  scenes.push({ name: `sequence(${files.length})`, files })
}
if (args.includes('--synthetic')) {
  const WHITE = [235, 235, 230], WOOD = [200, 170, 120], YELLOW = [228, 196, 19]
  const combos = [
    ['black/white', [25, 25, 25], WHITE, WOOD],
    ['blue-ink/white', [20, 60, 200], WHITE, WOOD],
    ['red-ink/white', [200, 30, 30], WHITE, WOOD],
    ['black/cyan@yellow', [12, 41, 55], [22, 162, 203], YELLOW],
    ['black/yellow', [25, 25, 25], [240, 210, 40], WOOD],
  ]
  for (const [name, ink, bg, around] of combos) for (const m of [2.5, 3, 4, 6]) scenes.push({ name: `${name} m${m}`, img: synthetic(`SIM-${name}-${m}`, m, ink, bg, around) })
}
if (!scenes.length) {
  console.error('usage: node scripts/sim-qr.mjs [--photos a.png b.png] [--photos-dir dir] [--synthetic] [--frames 30] [--color auto|luminance|max] [--upscale 0|2|3]')
  process.exit(1)
}

// ---------- 模擬 ----------
const zx = (tryHarder) => ({ formats: ['QRCode'], tryHarder, tryRotate: true, tryInvert: true, tryDownscale: false, returnErrors: true, maxNumberOfSymbols: 4 })
const totals = { scenes: 0, anyHit: 0, confirmed: 0, hitFrames: 0, ms: 0, frames: 0, firstSum: 0 }
const rows = []
for (const sc of scenes) {
  const nFrames = sc.files ? sc.files.length : FRAMES
  let img = sc.img ?? toCameraFrame(loadPng(sc.files[0]))
  const size = { width: img.width, height: img.height }
  let gap = 0, maxGap = 0, confirms = 0, timeline = ''
  // --no-skip：模擬混掃（QR + DM）的點陣模式階梯——不跳過重複級距（scanner.ts makeScale）
  // --mixed：模擬混掃（QR + DM）的階梯（scanner.ts makeScale）——不跳過重複級距、放大級只停 2 幀
  const mixedMode = args.includes('--mixed') || args.includes('--no-skip')
  const scale = createScaleController(decodeScale, roi, mixedMode ? { skipSameWidth: false, upDwellFrames: Number(opt('up-dwell', '2')) } : {})
  const color = createColorCycler(() => colorMode)
  let hits = 0, first = -1, confirmedAt = -1, prevText = null
  const levels = {}
  for (let fi = 0; fi < nFrames; fi++) {
    if (sc.files && fi > 0) img = toCameraFrame(loadPng(sc.files[fi]))
    const plan = scale.plan(size)
    // 與 scanner.ts 相同：候選放大幀沿用找到候選那一幀的灰階
    const gray = plan.level === 'zoom' ? color.current : color.next()
    const s = plan.targetWidth > 0 ? plan.targetWidth / plan.crop.width : 1
    const tw = Math.max(1, Math.round(plan.crop.width * s)), th = Math.max(1, Math.round(plan.crop.height * s))
    const t0 = performance.now()
    const rgba = cropResize(img, plan.crop, tw, th)
    let grayImg = toGrayRgba(rgba, gray === 'max' ? maxAs : gray, tw, th)
    if (BLUR > 0 && (!BLUR_ALT || fi % 2 === 1) && tw / plan.crop.width >= BLUR_MIN_SCALE) grayImg = boxBlurRgba(grayImg, tw, th, BLUR)
    const res = await readBarcodes({ data: grayImg, width: tw, height: th }, zx(plan.level !== 'base'))
    totals.ms += performance.now() - t0
    totals.frames++
    const sx = tw / plan.crop.width
    const quad = (r) => [r.position.topLeft, r.position.topRight, r.position.bottomRight, r.position.bottomLeft].map((p) => ({ x: plan.crop.x + p.x / sx, y: plan.crop.y + p.y / sx }))
    const ok = res.filter((r) => r.isValid && (!img.expect || r.text === img.expect))
    const loc = res.filter((r) => !r.isValid)
    if (process.env.TRACE && sc.name.startsWith(process.env.TRACE)) console.log(fi, plan.level, gray, 'ok', ok.length, 'loc', loc.length, 'all', res.map((r) => r.isValid + ':' + r.text).join(','))
    color.report(gray, ok.length > 0)
    if (ok.length) scale.report('decoded', size, quad(ok[0]))
    else if (loc.length) scale.report('located', size, quad(loc[0]))
    else scale.report('none', size)
    const text = ok[0]?.text ?? null
    if (ok.length) {
      hits++
      if (first < 0) first = fi
      const lv = `${plan.level}${gray === 'max' ? '/max' : ''}`
      levels[lv] = (levels[lv] ?? 0) + 1
    }
    if (text && text === prevText && confirmedAt < 0) confirmedAt = fi
    if (text && text === prevText) confirms++
    gap = text ? 0 : gap + 1
    maxGap = Math.max(maxGap, gap)
    timeline += ok.length ? '█' : loc.length ? '░' : '·'
    prevText = text
  }
  totals.scenes++
  if (hits) totals.anyHit++
  if (confirmedAt >= 0) totals.confirmed++
  totals.hitFrames += hits
  if (confirmedAt >= 0) totals.firstSum += confirmedAt
  if (sc.files) {
    rows.push(`${sc.name}: 命中幀 ${hits}/${nFrames} (${((hits / nFrames) * 100).toFixed(1)}%)  首次 ${first}  首次確認 ${confirmedAt}  連續2幀確認次數 ${confirms}  最長空窗 ${maxGap} 幀 (${(maxGap / 15).toFixed(1)} s)  ${JSON.stringify(levels)}`)
    for (let i = 0; i < timeline.length; i += 100) rows.push('  ' + timeline.slice(i, i + 100))
  }
  rows.push(`${sc.name.padEnd(26)} hits ${String(hits).padStart(2)}/${nFrames}  first ${first < 0 ? '  -' : String(first).padStart(3)}  confirmed ${confirmedAt < 0 ? '  -' : String(confirmedAt).padStart(3)}  ${JSON.stringify(levels)}`)
}
if (verbose) console.log(rows.join('\n'))
console.log(
  `color=${colorMode} upscale=${upscale} lowpass=${BLUR ? `r${BLUR}@${BLUR_MIN_SCALE}` : 'off'}  scenes ${totals.scenes}  confirmed ${totals.confirmed}  any-hit ${totals.anyHit}  hit-frames ${totals.hitFrames}/${totals.frames}` +
    `  mean confirm frame ${totals.confirmed ? (totals.firstSum / totals.confirmed).toFixed(1) : '-'}  ${(totals.ms / totals.frames).toFixed(1)} ms/幀(Node)`,
)
