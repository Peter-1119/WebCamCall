// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { __filters, dilateDots, hatFilter, stretchContrast } from './morphology'
import type { MorphScratch } from './morphology'

/** 參考實作：逐像素掃視窗 [i−r, i+r]，邊界 clamp（只取影像內）。 */
function refH(src: Uint8Array, w: number, h: number, r: number, useMin: boolean): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = useMin ? 255 : 0
      for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) m = useMin ? Math.min(m, src[y * w + i]!) : Math.max(m, src[y * w + i]!)
      out[y * w + x] = m
    }
  return out
}
function refV(src: Uint8Array, w: number, h: number, r: number, useMin: boolean): Uint8Array {
  const out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let m = useMin ? 255 : 0
      for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) m = useMin ? Math.min(m, src[j * w + x]!) : Math.max(m, src[j * w + x]!)
      out[y * w + x] = m
    }
  return out
}

function noise(n: number, seed: number): Uint8Array {
  const a = new Uint8Array(n)
  let s = seed >>> 0 || 1
  for (let i = 0; i < n; i++) {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    a[i] = s >>> 24
  }
  return a
}

const scratch = (n: number): MorphScratch => ({ a: new Uint8Array(n), b: new Uint8Array(n), g: new Uint8Array(n), h: new Uint8Array(n) })
const SIZES: [number, number][] = [[1, 1], [2, 3], [5, 4], [7, 9], [16, 16], [33, 21], [64, 40], [161, 37]]

describe('一維 min / max 濾波（所有實作分支都與參考一致，含邊界）', () => {
  for (const [w, h] of SIZES)
    for (const r of [1, 2, 3, 4, 6, 8])
      for (const useMin of [true, false]) {
        it(`${w}×${h} r=${r} ${useMin ? 'min' : 'max'}`, () => {
          const src = noise(w * h, w * 131 + h * 7 + r)
          const s = scratch(w * h)
          const dst = new Uint8Array(w * h)
          __filters.filterHorizontal(src, dst, w, h, r, useMin, s)
          expect(Array.from(dst)).toEqual(Array.from(refH(src, w, h, r, useMin)))
          __filters.vanHerkH(src, dst, w, h, r, useMin, s.g!, s.h!)
          expect(Array.from(dst)).toEqual(Array.from(refH(src, w, h, r, useMin)))
          __filters.filterVertical(src, dst, w, h, r, useMin, s)
          expect(Array.from(dst)).toEqual(Array.from(refV(src, w, h, r, useMin)))
          __filters.vanHerkV(src, dst, w, h, r, useMin, s.g!, s.h!)
          expect(Array.from(dst)).toEqual(Array.from(refV(src, w, h, r, useMin)))
        })
      }
})

describe('dilateDots / hatFilter 與參考組合一致', () => {
  it('dilate（無 hat）= stretch → H → V', () => {
    const w = 64
    const h = 40
    const g = noise(w * h, 99)
    for (const variant of [{ kernel: 3, polarity: 'dark' as const }, { kernel: 9, polarity: 'light' as const }]) {
      const r = variant.kernel >> 1
      const useMin = variant.polarity === 'dark'
      const expected = refV(refH(stretchContrast(g.slice()), w, h, r, useMin), w, h, r, useMin)
      expect(Array.from(dilateDots(g, w, h, variant))).toEqual(Array.from(expected))
    }
  })

  it('hatFilter 的 dark / light 輸出與參考公式一致', () => {
    const w = 33
    const h = 21
    const g = noise(w * h, 7)
    for (const polarity of ['dark', 'light'] as const) {
      const r = 3
      const dark = polarity === 'dark'
      const first = refV(refH(g, w, h, r, !dark), w, h, r, !dark)
      const filtered = refV(refH(first, w, h, r, dark), w, h, r, dark)
      const d = Array.from(g, (v, i) => (dark ? filtered[i]! - v : v - filtered[i]!))
      const max = Math.max(1, ...d)
      const expected = d.map((x) => {
        const v = Math.round(x * (255 / max))
        return dark ? 255 - v : v
      })
      const out = hatFilter(g.slice(), w, h, r, polarity, scratch(w * h))
      expect(Array.from(out)).toEqual(expected)
    }
  })
})
