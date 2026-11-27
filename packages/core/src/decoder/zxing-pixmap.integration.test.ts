// @vitest-environment node
/**
 * 灰階直通讀取器（zxing-pixmap.ts）必須與 zxing-wasm 的 `readBarcodes(ImageData)` **逐欄一致**：
 * 我們重建了它的 options 編碼與結果轉換，升級 zxing-wasm 時這個測試會抓到介面變動。
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import QRCode from 'qrcode'
import { beforeAll, describe, expect, it } from 'vitest'
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader'
import type { ReaderOptions, ReadResult, ZXingReaderModule } from 'zxing-wasm/reader'
import { rgbaToGray } from './morphology'
import { boxBlur3, createPixmapReader, encodeReaderOptions } from './zxing-pixmap'

const require = createRequire(import.meta.url)
let zxing: ZXingReaderModule

beforeAll(async () => {
  zxing = await prepareZXingModule({ overrides: { wasmBinary: readFileSync(require.resolve('zxing-wasm/reader/zxing_reader.wasm')) }, fireImmediately: true })
}, 60000)

/** 白底、彩色雜訊背景上畫 QR（雜訊讓 RGBA→灰階的係數差異會反映在結果上）。 */
function scene(texts: string[], width = 420, height = 300) {
  const data = new Uint8ClampedArray(width * height * 4)
  let s = 12345
  for (let i = 0; i < width * height; i++) {
    s = (s * 1103515245 + 12345) >>> 0
    data[i * 4] = 200 + ((s >>> 8) & 55)
    data[i * 4 + 1] = 200 + ((s >>> 16) & 55)
    data[i * 4 + 2] = 180 + ((s >>> 24) & 75)
    data[i * 4 + 3] = 255
  }
  texts.forEach((text, k) => {
    const qr = QRCode.create(text, { errorCorrectionLevel: 'M' })
    const n = qr.modules.size
    const scale = 4
    const ox = 20 + k * 200
    const oy = 40
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        if (!qr.modules.get(y, x)) continue
        for (let dy = 0; dy < scale; dy++)
          for (let dx = 0; dx < scale; dx++) {
            const i = ((oy + y * scale + dy) * width + ox + x * scale + dx) * 4
            data[i] = 20
            data[i + 1] = 30
            data[i + 2] = 60
          }
      }
  })
  return { data, width, height }
}

const pick = (r: ReadResult) => ({ isValid: r.isValid, text: r.text, format: r.format, position: r.position, bytes: Array.from(r.bytes), contentType: r.contentType, orientation: r.orientation, error: r.error })

const OPTIONS: ReaderOptions[] = [
  { formats: ['QRCode'], tryHarder: false, tryRotate: true, tryInvert: true, tryDownscale: false, returnErrors: true, maxNumberOfSymbols: 4 },
  { formats: ['QRCode', 'DataMatrix', 'Code128'], tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: false, returnErrors: true, maxNumberOfSymbols: 255 },
]

describe('zxing-pixmap：與 readBarcodes(ImageData) 一致', () => {
  for (const [i, opts] of OPTIONS.entries()) {
    it(`RGBA 路徑（options #${i}）`, async () => {
      const reader = createPixmapReader(zxing)
      const img = scene(['HELLO-1', 'WORLD-22'])
      const expected = await readBarcodes(img as unknown as ImageData, opts)
      expect(expected.filter((r) => r.isValid).length).toBeGreaterThan(0)
      const gray = new Uint8Array(img.width * img.height)
      expect(reader.readRgba(img.data, img.width, img.height, encodeReaderOptions(opts)).map(pick)).toEqual(expected.map(pick))
      // 順便留一份點陣用灰階：解碼結果不受影響，且那份灰階 = rgbaToGray（點陣調校用的係數）
      expect(reader.readRgba(img.data, img.width, img.height, encodeReaderOptions(opts), gray).map(pick)).toEqual(expected.map(pick))
      expect(Array.from(gray)).toEqual(Array.from(rgbaToGray(img.data)))
      reader.dispose()
    })
  }

  it('灰階路徑 = 灰階轉回 RGBA 後的 readBarcodes', async () => {
    const reader = createPixmapReader(zxing)
    const img = scene(['GRAY-PATH'])
    const gray = rgbaToGray(img.data)
    const rgba = new Uint8ClampedArray(gray.length * 4)
    for (let i = 0; i < gray.length; i++) rgba.set([gray[i]!, gray[i]!, gray[i]!, 255], i * 4)
    const expected = await readBarcodes({ data: rgba, width: img.width, height: img.height } as unknown as ImageData, OPTIONS[0]!)
    expect(expected.some((r) => r.isValid && r.text === 'GRAY-PATH')).toBe(true)
    expect(reader.readGray(gray, img.width, img.height, encodeReaderOptions(OPTIONS[0]!)).map(pick)).toEqual(expected.map(pick))
    reader.dispose()
  })

  it('heap buffer 在尺寸變大 / 變小之間重用，結果不受殘留像素影響', async () => {
    const reader = createPixmapReader(zxing)
    const enc = encodeReaderOptions(OPTIONS[0]!)
    const big = scene(['BIG-ONE'], 600, 400)
    const small = scene(['SMALL'], 220, 200)
    for (let k = 0; k < 3; k++) {
      expect(reader.readRgba(big.data, big.width, big.height, enc).find((r) => r.isValid)?.text).toBe('BIG-ONE')
      expect(reader.readRgba(small.data, small.width, small.height, enc).find((r) => r.isValid)?.text).toBe('SMALL')
    }
    reader.dispose()
  })
})

describe('boxBlur3（lowPass）', () => {
  it('與參考實作（3×3 平均、邊界 clamp、四捨五入）逐像素一致', () => {
    for (const [w, h] of [[1, 1], [1, 5], [5, 1], [7, 4], [33, 21]] as const) {
      const g = new Uint8Array(w * h)
      let s = w * 31 + h
      for (let i = 0; i < g.length; i++) g[i] = (s = (s * 1103515245 + 12345) >>> 0) >>> 24
      const at = (x: number, y: number) => g[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))]!
      const expected = Array.from({ length: w * h }, (_, i) => {
        const x = i % w
        const y = (i - x) / w
        let acc = 0
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) acc += at(x + dx, y + dy)
        return Math.round(acc / 9)
      })
      const out = g.slice()
      boxBlur3(out, w, h, new Uint16Array(w * h))
      expect(Array.from(out)).toEqual(expected)
    }
  })

  it('readRgba(blur) 解得出一般 QR（平滑不破壞 4 px/模組的碼）', () => {
    const reader = createPixmapReader(zxing)
    const img = scene(['BLUR-OK'])
    expect(reader.readRgba(img.data, img.width, img.height, encodeReaderOptions(OPTIONS[0]!), undefined, 'luminance', true).some((r) => r.isValid && r.text === 'BLUR-OK')).toBe(true)
    reader.dispose()
  })
})
