// 小 QR（遠距、模組 < 2 px）逐幀分析：即時階梯各級能不能解、zxing 有沒有候選、裁切後上採樣的效果。
//
// 前置：影片抽幀成 PNG（15fps）+ labels.json（每幀標籤框 [x,y,w,h]，原始影像座標；oracle 用）。
// 用法：node scripts/qr-small.mjs <framesDir> [--every 1] [--up 1,2,3] [--interp bilinear|nearest|bicubic]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PNG } from 'pngjs'

const coreDir = resolve(import.meta.dirname, '../packages/core')
const rq = createRequire(join(coreDir, 'package.json'))
const { prepareZXingModule, readBarcodes } = await import(pathToFileURL(rq.resolve('zxing-wasm/reader')).href)
const core = await import(pathToFileURL(join(coreDir, 'dist/index.js')).href)
const { rgbaToGray, grayToRgba } = core
await prepareZXingModule({ overrides: { wasmBinary: readFileSync(rq.resolve('zxing-wasm/reader/zxing_reader.wasm')) }, fireImmediately: true })

const args = process.argv.slice(2)
const dir = args[0]
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 ? args[i + 1] : d
}
const every = Number(opt('every', '1'))
const ups = opt('up', '1,2,3').split(',').map(Number)
const labelsPath = join(dir, 'labels.json')
const labels = existsSync(labelsPath) ? JSON.parse(readFileSync(labelsPath, 'utf8')) : {}
const files = readdirSync(dir).filter((f) => f.endsWith('.png')).sort().filter((_, i) => i % every === 0)

const zx = (tryHarder) => ({ formats: ['QRCode'], tryHarder, tryRotate: true, tryInvert: true, tryDownscale: false, returnErrors: true, maxNumberOfSymbols: 255 })
const read = async (g, w, h, tryHarder) => readBarcodes({ data: grayToRgba(g), width: w, height: h }, zx(tryHarder))

/** 區域平均縮小（模擬 drawImage 縮放） */
function shrink(g, w, h, tw) {
  if (tw >= w) return { g, w, h, s: 1 }
  const s = tw / w
  const th = Math.round(h * s)
  const out = new Uint8Array(tw * th)
  const inv = 1 / s
  for (let y = 0; y < th; y++)
    for (let x = 0; x < tw; x++) {
      let acc = 0
      let c = 0
      for (let yy = Math.floor(y * inv); yy < Math.min(h, Math.ceil((y + 1) * inv)); yy++)
        for (let xx = Math.floor(x * inv); xx < Math.min(w, Math.ceil((x + 1) * inv)); xx++) {
          acc += g[yy * w + xx]
          c++
        }
      out[y * tw + x] = acc / c
    }
  return { g: out, w: tw, h: th, s }
}

/** 裁切 + 上採樣（雙線性），模擬 drawImage(video, sx,sy,sw,sh, 0,0, sw*f, sh*f) 的平滑縮放 */
function cropUp(g, w, h, r, f) {
  const tw = Math.round(r.width * f)
  const th = Math.round(r.height * f)
  const out = new Uint8Array(tw * th)
  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, Math.max(0, r.y + (y + 0.5) / f - 0.5))
    const y0 = Math.floor(sy)
    const y1 = Math.min(h - 1, y0 + 1)
    const fy = sy - y0
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(w - 1, Math.max(0, r.x + (x + 0.5) / f - 0.5))
      const x0 = Math.floor(sx)
      const x1 = Math.min(w - 1, x0 + 1)
      const fx = sx - x0
      const a = g[y0 * w + x0] * (1 - fx) + g[y0 * w + x1] * fx
      const b = g[y1 * w + x0] * (1 - fx) + g[y1 * w + x1] * fx
      out[y * tw + x] = Math.round(a * (1 - fy) + b * fy)
    }
  }
  return { g: out, w: tw, h: th }
}

const levels = [640, 960, 0]
const stat = {
  live: Object.fromEntries(levels.map((l) => [l, { frames: 0, codes: 0, located: 0, ms: 0 }])),
  oracle: Object.fromEntries(ups.map((u) => [u, { labels: 0, ms: 0 }])),
  labels: 0,
  locatedFull: 0,
  locatedFullHitUp: 0,
}
const texts = new Set()
const timeline = []
for (const f of files) {
  const png = PNG.sync.read(readFileSync(join(dir, f)))
  const W = png.width
  const H = png.height
  const gray = rgbaToGray(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length))
  let liveAny = false
  let fullLocated = []
  for (const l of levels) {
    const lv = l ? shrink(gray, W, H, l) : { g: gray, w: W, h: H, s: 1 }
    const t = performance.now()
    const res = await read(lv.g, lv.w, lv.h, l !== 640)
    stat.live[l].ms += performance.now() - t
    const ok = res.filter((r) => r.isValid)
    const loc = res.filter((r) => !r.isValid)
    if (ok.length) {
      stat.live[l].frames++
      liveAny = true
    }
    stat.live[l].codes += ok.length
    if (loc.length) stat.live[l].located++
    for (const r of ok) texts.add(r.text)
    if (l === 0) fullLocated = loc
  }
  // oracle：每個標籤框外擴 30% 裁切，上採樣 ×f
  let oracleBest = 0
  const boxes = labels[f] ?? []
  for (const [x, y, w, h] of boxes) {
    stat.labels++
    const pad = 0.3 * Math.max(w, h)
    const r = { x: Math.max(0, Math.round(x - pad)), y: Math.max(0, Math.round(y - pad)), width: 0, height: 0 }
    r.width = Math.min(W, Math.round(x + w + pad)) - r.x
    r.height = Math.min(H, Math.round(y + h + pad)) - r.y
    let hitAt = 0
    for (const u of ups) {
      const c = cropUp(gray, W, H, r, u)
      const t = performance.now()
      const ok = (await read(c.g, c.w, c.h, true)).filter((q) => q.isValid)
      stat.oracle[u].ms += performance.now() - t
      if (ok.length) {
        stat.oracle[u].labels++
        for (const q of ok) texts.add(q.text)
        if (!hitAt) hitAt = u
      }
    }
    oracleBest = Math.max(oracleBest, hitAt ? 1 : 0)
  }
  // zxing 在全解析度給的「找到位置但解不出」候選：裁切 ×2 後能不能翻盤（= 候選放大加上採樣）
  if (fullLocated.length) {
    stat.locatedFull++
    for (const q of fullLocated) {
      const p = q.position
      const xs = [p.topLeft.x, p.topRight.x, p.bottomRight.x, p.bottomLeft.x]
      const ys = [p.topLeft.y, p.topRight.y, p.bottomRight.y, p.bottomLeft.y]
      const bw = Math.max(...xs) - Math.min(...xs)
      const bh = Math.max(...ys) - Math.min(...ys)
      const r = { x: Math.max(0, Math.round(Math.min(...xs) - bw * 0.5)), y: Math.max(0, Math.round(Math.min(...ys) - bh * 0.5)) }
      r.width = Math.min(W, Math.round(Math.max(...xs) + bw * 0.5)) - r.x
      r.height = Math.min(H, Math.round(Math.max(...ys) + bh * 0.5)) - r.y
      if (r.width < 8 || r.height < 8) continue
      const c = cropUp(gray, W, H, r, 2)
      if ((await read(c.g, c.w, c.h, true)).some((z) => z.isValid)) {
        stat.locatedFullHitUp++
        break
      }
    }
  }
  timeline.push(liveAny ? '█' : oracleBest ? '▒' : '·')
}

const n = files.length
console.log(`frames ${n}   labels ${stat.labels}   texts ${[...texts].join(' | ')}`)
console.log('即時（整幀，QR only）：')
for (const l of levels) {
  const s = stat.live[l]
  console.log(`  ${String(l || 'full').padEnd(5)} 解出幀 ${String(s.frames).padStart(4)} (${((s.frames / n) * 100).toFixed(1)}%)  碼 ${String(s.codes).padStart(4)}  有候選(located) ${String(s.located).padStart(4)}  ${(s.ms / n).toFixed(1)} ms/幀`)
}
console.log(`  全解析度有候選的幀 ${stat.locatedFull}，候選裁切 ×2 後解出 ${stat.locatedFullHitUp}`)
console.log('oracle（標籤框裁切 + 上採樣）：')
for (const u of ups) console.log(`  ×${u}  解出標籤 ${String(stat.oracle[u].labels).padStart(4)} / ${stat.labels} (${((stat.oracle[u].labels / Math.max(1, stat.labels)) * 100).toFixed(1)}%)  ${(stat.oracle[u].ms / Math.max(1, stat.labels)).toFixed(1)} ms/標籤`)
console.log('timeline（1 字 = 1 幀×every；█ 即時有解、▒ 只有 oracle 解得出、· 都沒有）：')
for (let i = 0; i < timeline.length; i += 100) console.log('  ' + timeline.slice(i, i + 100).join(''))
