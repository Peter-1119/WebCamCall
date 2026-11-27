/**
 * zxing-wasm 的灰階直通讀取器（Worker 內用）。
 *
 * 為什麼不用 `readBarcodes(ImageData)`：它每次呼叫都會
 * 1. 在 JS 把 RGBA 轉成灰階（**新配置**一個 w×h 的 Uint8Array）
 * 2. `_malloc(w×h)` → 複製進 WASM heap → 解碼 → `_free`
 *
 * 也就是「每次解碼都重新配置 WASM heap buffer」（CLAUDE.md 反模式），而點陣路徑一幀會呼叫好幾次
 * （aux、每個變體、每個候選），而且我們手上本來就有灰階，卻要先轉回 RGBA 再讓它轉回灰階。
 *
 * 這裡直接呼叫底層 `readBarcodesFromPixmap(ptr, w, h, options)`（它吃的就是 8-bit 灰階），
 * heap buffer 只在需要更大時才重新配置。options 的編碼用 zxing-wasm **公開匯出**的列舉表重建，
 * 與 `readBarcodes` 內部的轉換一致（等價性由 zxing-pixmap.integration.test.ts 驗證）。
 *
 * 綁定的是 zxing-wasm 3.1.x 的 `ZXingReaderModule` 介面（package.json 鎖定精確版本）；升級時要重跑等價性測試。
 */
import {
  BINARIZERS,
  CHARACTER_SETS,
  CONTENT_TYPES,
  defaultReaderOptions,
  EAN_ADD_ON_SYMBOLS,
  encodeFormats,
  TEXT_MODES,
} from 'zxing-wasm/reader'
import type { ReaderOptions, ReadResult, ZXingReaderModule } from 'zxing-wasm/reader'

type ZXingOptions = Parameters<ZXingReaderModule['readBarcodesFromPixmap']>[3]

/** 用到的 Emscripten 模組成員（@types/emscripten 不在 core 的 tsconfig types 裡，只宣告需要的部分）。 */
interface HeapModule {
  _malloc(size: number): number
  _free(ptr: number): void
  readonly HEAPU8: Uint8Array
  readBarcodesFromPixmap: ZXingReaderModule['readBarcodesFromPixmap']
}

/** 與 zxing-wasm 內部 `readBarcodes` 相同的 options 編碼。 */
export function encodeReaderOptions(options: ReaderOptions): ZXingOptions {
  const o = { ...defaultReaderOptions, ...options }
  return {
    ...o,
    formats: encodeFormats(o.formats),
    binarizer: BINARIZERS.indexOf(o.binarizer),
    eanAddOnSymbol: EAN_ADD_ON_SYMBOLS.indexOf(o.eanAddOnSymbol),
    textMode: TEXT_MODES.indexOf(o.textMode),
    characterSet: o.characterSet === ('UnicodeBig' as typeof o.characterSet) ? CHARACTER_SETS.indexOf('UTF16BE') : CHARACTER_SETS.indexOf(o.characterSet),
    tryCode39ExtendedMode: o.tryCode39ExtendedMode ?? true,
  } as unknown as ZXingOptions
}

/** RGBA → 灰階，與 zxing-wasm 內部完全相同的係數與捨入（(306R + 601G + 117B + 512) >> 10）。 */
function rgbaToGrayInto(rgba: Uint8ClampedArray | Uint8Array, out: Uint8Array, n: number): void {
  for (let i = 0, j = 0; i < n; i++, j += 4) out[i] = (306 * rgba[j]! + 601 * rgba[j + 1]! + 117 * rgba[j + 2]! + 512) >> 10
}

/** RGBA → `max(R, G, B)`：黑墨在任何彩色底上都是「最暗」，彩色底至少有一個通道亮（見 color.ts）。 */
function rgbaToMaxInto(rgba: Uint8ClampedArray | Uint8Array, out: Uint8Array, n: number): void {
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = rgba[j]!
    const g = rgba[j + 1]!
    const b = rgba[j + 2]!
    const m = r > g ? r : g
    out[i] = m > b ? m : b
  }
}

/**
 * 同一趟同時寫兩份灰階：`zx` 用 zxing 的係數（解碼結果與 `readBarcodes(ImageData)` 逐位元相同），
 * `morph` 用 morphology.ts `rgbaToGray` 的係數（點陣前處理的調校基準）。
 */
function rgbaToGrayBoth(rgba: Uint8ClampedArray | Uint8Array, zx: Uint8Array, morph: Uint8Array, n: number): void {
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = rgba[j]!
    const g = rgba[j + 1]!
    const b = rgba[j + 2]!
    zx[i] = (306 * r + 601 * g + 117 * b + 512) >> 10
    morph[i] = (r * 77 + g * 150 + b * 29) >> 8
  }
}

/**
 * 3×3 box blur（就地）：先水平再垂直的整數平均，邊界 clamp。`tmp` 長度 ≥ w×h（Uint16，存水平和）。
 * 用途：拍螢幕時抹掉比 QR 模組還細的像素網格（screen-door / moiré），見 scanner.ts 的 lowPass。
 */
export function boxBlur3(g: Uint8Array, w: number, h: number, tmp: Uint16Array): void {
  for (let y = 0; y < h; y++) {
    const r = y * w
    if (w === 1) { tmp[r] = g[r]! * 3; continue }
    tmp[r] = g[r]! * 2 + g[r + 1]!
    for (let x = 1; x < w - 1; x++) tmp[r + x] = g[r + x - 1]! + g[r + x]! + g[r + x + 1]!
    tmp[r + w - 1] = g[r + w - 2]! + g[r + w - 1]! * 2
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const up = tmp[(y > 0 ? y - 1 : 0) * w + x]!
      const mid = tmp[y * w + x]!
      const dn = tmp[(y < h - 1 ? y + 1 : h - 1) * w + x]!
      g[y * w + x] = ((up + mid + dn) * 7282 + 32768) >> 16 // ÷ 9（7282 / 65536 ≈ 1/9）
    }
  }
}

export interface PixmapReader {
  /** 解 `gray`（w×h 灰階）。同步：模組已載入，不需要 await。 */
  readGray(gray: Uint8Array, width: number, height: number, options: ZXingOptions): ReadResult[]
  /**
   * 解 RGBA：直接轉灰階寫進 heap（不經過中間陣列）。
   * `grayOut` 有給就在同一趟順便產生點陣前處理用的灰階（`rgbaToGray` 的係數，與 heap 那份可能差 ±1）。
   */
  readRgba(rgba: Uint8ClampedArray, width: number, height: number, options: ZXingOptions, grayOut?: Uint8Array, mode?: 'luminance' | 'max', blur?: boolean): ReadResult[]
  dispose(): void
}

export function createPixmapReader(zxing: ZXingReaderModule): PixmapReader {
  const module = zxing as unknown as HeapModule
  let ptr = 0
  let capacity = 0
  let blurTmp: Uint16Array | undefined

  function ensure(n: number): void {
    if (n <= capacity) return
    if (ptr) module._free(ptr)
    // 多留 1/8，避免尺寸微幅變動（裁切）時反覆重配
    const size = n + (n >> 3)
    ptr = module._malloc(size)
    if (!ptr) {
      capacity = 0
      throw new Error(`Failed to allocate ${size} bytes in WASM memory`)
    }
    capacity = size
  }

  function run(width: number, height: number, options: ZXingOptions): ReadResult[] {
    const vec = module.readBarcodesFromPixmap(ptr, width, height, options)
    const out: ReadResult[] = []
    try {
      for (let i = 0; i < vec.size(); i++) {
        const r = vec.get(i)
        if (!r) continue
        out.push({ ...r, orientation: r.rotation, contentType: CONTENT_TYPES[r.contentType as unknown as number] } as unknown as ReadResult)
      }
    } finally {
      // embind 的 vector 是 C++ 物件，不 delete 會留在 heap 上（zxing-wasm 自己的 readBarcodes 沒有釋放）
      ;(vec as unknown as { delete?: () => void }).delete?.()
    }
    return out
  }

  return {
    readGray(gray, width, height, options) {
      const n = width * height
      ensure(n)
      // HEAPU8 在 memory grow 後會換成新的 view：每次都重新取
      module.HEAPU8.set(n === gray.length ? gray : gray.subarray(0, n), ptr)
      return run(width, height, options)
    },
    readRgba(rgba, width, height, options, grayOut, mode = 'luminance', blur = false) {
      const n = width * height
      ensure(n)
      const heap = module.HEAPU8.subarray(ptr, ptr + n)
      if (mode === 'max') {
        rgbaToMaxInto(rgba, heap, n)
        // 點陣前處理一律用亮度（調校基準），另算一份
        if (grayOut) for (let i = 0, j = 0; i < n; i++, j += 4) grayOut[i] = (rgba[j]! * 77 + rgba[j + 1]! * 150 + rgba[j + 2]! * 29) >> 8
      } else if (grayOut) rgbaToGrayBoth(rgba, heap, grayOut, n)
      else rgbaToGrayInto(rgba, heap, n)
      // 只動送給 zxing 的那份（heap）；點陣前處理的 grayOut 不受影響
      if (blur) {
        if (!blurTmp || blurTmp.length < n) blurTmp = new Uint16Array(n)
        boxBlur3(heap, width, height, blurTmp)
      }
      return run(width, height, options)
    },
    dispose() {
      if (ptr) module._free(ptr)
      ptr = 0
      capacity = 0
    },
  }
}
