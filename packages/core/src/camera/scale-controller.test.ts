import { describe, expect, it } from 'vitest'
import { rectToQuad } from '../geometry'
import { DEFAULT_DECODE_SCALE } from '../options'
import { createScaleController } from './scale-controller'

const image = { width: 1920, height: 1080 }
// 基準情境不開放大級（放大級另有專門測試）
const opts = { ...DEFAULT_DECODE_SCALE, escalateAfterFrames: 3, upscale: 0 }

describe('scale controller', () => {
  it('starts at base with full-frame crop when roi is null', () => {
    const sc = createScaleController(opts, null)
    const p = sc.plan(image)
    expect(p.level).toBe('base')
    expect(p.crop).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
    expect(p.targetWidth).toBe(640)
  })

  it('crops to roi', () => {
    const sc = createScaleController(opts, { x: 0.25, y: 0.25, width: 0.5, height: 0.5 })
    expect(sc.plan(image).crop).toEqual({ x: 480, y: 270, width: 960, height: 540 })
  })

  it('escalates through the ladder after N misses and wraps around', () => {
    const sc = createScaleController(opts, null)
    const widths: number[] = []
    for (let i = 0; i < 13; i++) {
      widths.push(sc.plan(image).targetWidth)
      sc.report('none', image)
    }
    // 3 幀 base(640) → 3 幀 960 → 3 幀 1280 → 3 幀 full(0) → 回到 640
    expect(widths).toEqual([640, 640, 640, 960, 960, 960, 1280, 1280, 1280, 0, 0, 0, 640])
  })

  it('never upscales: target wider than crop means no scaling', () => {
    const sc = createScaleController({ ...opts, base: 4000 }, null)
    expect(sc.plan(image).targetWidth).toBe(0)
  })

  it('decoded resets the miss counter and stays at the current level', () => {
    const sc = createScaleController(opts, null)
    sc.report('none', image)
    sc.report('none', image)
    sc.report('none', image) // → level 1
    expect(sc.level).toBe(1)
    sc.report('decoded', image)
    sc.report('none', image)
    sc.report('none', image)
    expect(sc.level).toBe(1) // 還差一幀才升級
  })

  it('located → next frame is a full-resolution zoom around the quad, then back to the ladder', () => {
    const sc = createScaleController(opts, null)
    const quad = rectToQuad({ x: 900, y: 500, width: 100, height: 100 })
    sc.report('located', image, quad)
    const zoom = sc.plan(image)
    expect(zoom.level).toBe('zoom')
    expect(zoom.targetWidth).toBe(0)
    // 外擴 50%：每邊各 25px
    expect(zoom.crop).toEqual({ x: 875, y: 475, width: 150, height: 150 })
    const next = sc.plan(image)
    expect(next.level).toBe('base')
  })

  it('a zoom frame that only re-locates the candidate does not queue another zoom (no livelock)', () => {
    const sc = createScaleController(opts, null)
    const quad = rectToQuad({ x: 900, y: 500, width: 100, height: 100 })
    const levels: (string | number)[] = []
    // 每一幀（含放大幀）都回報「找到位置但解不出」：原本會變成每幀都是放大幀，階梯永遠升不上去
    for (let i = 0; i < 12; i++) {
      levels.push(sc.plan(image).level)
      sc.report('located', image, quad)
    }
    expect(levels.filter((l) => l === 'zoom').length).toBeLessThanOrEqual(6)
    expect(levels.some((l) => typeof l === 'number')).toBe(true) // 階梯有往上升
    expect(levels.slice(0, 4)).toEqual(['base', 'zoom', 'base', 'zoom']) // 整幀與放大交替，不是連續放大
  })

  it('upscale: 階梯最後多一級，ROI 中央 1/f 區塊放大 f 倍', () => {
    const sc = createScaleController({ ...opts, upscale: 2 }, { x: 0, y: 0, width: 1, height: 1 })
    const levels: (string | number)[] = []
    let up: ReturnType<typeof sc.plan> | undefined
    for (let i = 0; i < 15; i++) {
      const p = sc.plan(image)
      levels.push(p.level)
      if (p.level === 'up') up = p
      sc.report('none', image)
    }
    expect(levels.slice(0, 15)).toEqual(['base', 'base', 'base', 1, 1, 1, 2, 2, 2, 3, 3, 3, 'up', 'up', 'up'])
    expect(up!.crop).toEqual({ x: 480, y: 270, width: 960, height: 540 })
    expect(up!.targetWidth).toBe(1920)
  })

  it('upscale: 寬而矮的 ROI 上，放大區每邊至少 400 px（不超過 ROI）', () => {
    const portrait = { width: 1080, height: 1440 }
    const sc = createScaleController({ ...opts, upscale: 3, ladder: [] }, { x: 0.1, y: 0.3, width: 0.8, height: 0.4 })
    let up: ReturnType<typeof sc.plan> | undefined
    for (let i = 0; i < 10 && !up; i++) {
      const p = sc.plan(portrait)
      if (p.level === 'up') up = p
      sc.report('none', portrait)
    }
    // ROI 864×576：中央 1/3 只有 288×192 → 拉到 400×400
    expect(up!.crop).toEqual({ x: 340, y: 520, width: 400, height: 400 })
    expect(up!.targetWidth).toBe(1200)
  })

  it('upscale: 候選放大裁切也放大；zoomUpscale=false（點陣模式）維持原尺寸', () => {
    const quad = rectToQuad({ x: 900, y: 500, width: 100, height: 100 })
    const a = createScaleController({ ...opts, upscale: 3 }, null)
    a.report('located', image, quad)
    const za = a.plan(image)
    expect(za.level).toBe('zoom')
    expect(za.targetWidth).toBe(450) // 150 × 3
    const b = createScaleController({ ...opts, upscale: 3 }, null, { trackFrames: 10, zoomUpscale: false })
    b.report('located', image, quad)
    expect(b.plan(image).targetWidth).toBe(0)
  })

  it('混掃：每個候選各自決定要不要放大（QR 放大、DM 原尺寸），解出後繼續放大時沿用', () => {
    const quad = rectToQuad({ x: 900, y: 500, width: 100, height: 100 })
    // 點陣模式的建構方式：預設不放大
    const sc = createScaleController({ ...opts, upscale: 3 }, null, { trackFrames: 10, zoomUpscale: false, skipSameWidth: false })
    sc.report('located', image, quad, undefined, false, true) // QR 候選
    const z1 = sc.plan(image)
    expect(z1.targetWidth).toBe(450)
    sc.report('decoded', image, quad) // 放大幀解出 → 繼續放大，且沿用「要放大」
    expect(sc.plan(image).targetWidth).toBe(450)
    sc.report('none', image)
    sc.plan(image) // 回到整幀
    sc.report('located', image, quad, undefined, false, false) // DM 候選
    expect(sc.plan(image).targetWidth).toBe(0)
    sc.report('none', image, undefined, [{ x: 100, y: 100, width: 80, height: 80 }]) // 點密度候選一律原尺寸
    expect(sc.plan(image).targetWidth).toBe(0)
  })

  it('upDwellFrames：放大級只停 N 幀就往下（混掃縮短，避免吃掉 DM 的發現幀）', () => {
    const narrow = { width: 1080, height: 1920 }
    const sc = createScaleController({ ...opts, upscale: 3 }, null, { upDwellFrames: 1 })
    const levels: (string | number)[] = []
    for (let i = 0; i < 11; i++) {
      levels.push(sc.plan(narrow).level)
      sc.report('none', narrow)
    }
    expect(levels).toEqual(['base', 'base', 'base', 1, 1, 1, 2, 2, 2, 'up', 'base'])
  })

  it('相容 0.2.x：第三個參數傳數字 = trackFrames', () => {
    const sc = createScaleController(opts, null, 2)
    sc.report('decoded', image, rectToQuad({ x: 900, y: 500, width: 100, height: 100 }))
    expect(sc.tracking).toBe(true)
  })

  it('multi：decoded 但還有沒解出的候選（leftover）→ 下一幀起逐一放大；放大幀自己的 leftover 不再排', () => {
    const sc = createScaleController({ ...opts, upscale: 3 }, null)
    const a = rectToQuad({ x: 100, y: 500, width: 100, height: 100 })
    const b = rectToQuad({ x: 900, y: 500, width: 100, height: 100 })
    sc.report('decoded', image, a, undefined, false, true, [{ quad: b, upscale: true }])
    const z = sc.plan(image)
    expect(z.level).toBe('zoom')
    expect(z.crop.x).toBeGreaterThan(800) // 放大的是 B，不是 A
    expect(z.targetWidth).toBe(450)
    // 放大幀回報 decoded + leftover：只續放大自己（湊 debounce），不再排 leftover
    sc.report('decoded', image, b, undefined, false, true, [{ quad: a, upscale: true }])
    const z2 = sc.plan(image)
    expect(z2.level).toBe('zoom')
    expect(z2.crop.x).toBeGreaterThan(800)
    sc.report('none', image)
    expect(sc.plan(image).level).toBe('base')
  })

  it('沒有 leftover 的 decoded 行為不變（單碼模式）', () => {
    const sc = createScaleController({ ...opts, upscale: 3 }, null)
    sc.report('decoded', image, rectToQuad({ x: 100, y: 500, width: 100, height: 100 }))
    expect(sc.plan(image).level).toBe('base')
  })

  it('upscale 0：沒有放大級，候選裁切原尺寸', () => {
    const sc = createScaleController({ ...opts, upscale: 0 }, null)
    sc.report('located', image, rectToQuad({ x: 900, y: 500, width: 100, height: 100 }))
    expect(sc.plan(image).targetWidth).toBe(0)
    for (let i = 0; i < 30; i++) {
      expect(sc.plan(image).level).not.toBe('up')
      sc.report('none', image)
    }
  })

  it('放大幀解出 → 下一幀繼續放大同一處（debounce 才湊得到連續幀）；解不出就回到階梯', () => {
    const sc = createScaleController(opts, null)
    const quad = rectToQuad({ x: 900, y: 500, width: 100, height: 100 })
    sc.report('located', image, quad) // 整幀找到位置
    expect(sc.plan(image).level).toBe('zoom')
    sc.report('decoded', image, quad) // 放大幀解出
    expect(sc.plan(image).level).toBe('zoom') // 繼續放大
    sc.report('decoded', image, quad)
    expect(sc.plan(image).level).toBe('zoom')
    sc.report('none', image) // 碼離開
    expect(sc.plan(image).level).toBe('base')
    sc.report('decoded', image, quad) // 整幀解出不排放大
    expect(sc.plan(image).level).toBe('base')
  })

  it('跳過實際輸出寬度相同的級距（1080 寬的幀上 1280 = 全解析度）', () => {
    const narrow = { width: 1080, height: 1920 }
    const sc = createScaleController({ ...opts, upscale: 2 }, null)
    const levels: (string | number)[] = []
    for (let i = 0; i < 13; i++) {
      levels.push(sc.plan(narrow).level)
      sc.report('none', narrow)
    }
    // base(640) → 1(960) → 2(1280 = 全解析度) → 跳過 3(0) → up → 回到 base
    expect(levels).toEqual(['base', 'base', 'base', 1, 1, 1, 2, 2, 2, 'up', 'up', 'up', 'base'])
  })

  it('zoom crop is clamped to the roi', () => {
    const sc = createScaleController(opts, { x: 0.5, y: 0.5, width: 0.5, height: 0.5 })
    sc.report('located', image, rectToQuad({ x: 960, y: 540, width: 40, height: 40 }))
    const z = sc.plan(image)
    expect(z.crop.x).toBe(960)
    expect(z.crop.y).toBe(540)
  })

  it('zoomToCandidate: false ignores located quads', () => {
    const sc = createScaleController({ ...opts, zoomToCandidate: false }, null)
    sc.report('located', image, rectToQuad({ x: 0, y: 0, width: 10, height: 10 }))
    expect(sc.plan(image).level).toBe('base')
  })

  it('empty ladder never escalates', () => {
    const sc = createScaleController({ ...opts, ladder: [] }, null)
    for (let i = 0; i < 20; i++) sc.report('none', image)
    expect(sc.level).toBe(0)
  })

  it('candidates from dot-cluster locating are queued as zoom crops (max 3)', () => {
    const sc = createScaleController(opts, null)
    const cands = [1, 2, 3, 4].map((i) => ({ x: i * 100, y: 100, width: 160, height: 160 }))
    sc.report('none', image, undefined, cands)
    const levels = [sc.plan(image), sc.plan(image), sc.plan(image), sc.plan(image)].map((p) => p.level)
    expect(levels).toEqual(['zoom', 'zoom', 'zoom', 'base'])
  })

  it('tracking: after a hit every plan carries an aux crop around it until N aux misses', () => {
    const sc = createScaleController(opts, null, { trackFrames: 2 })
    expect(sc.plan(image).aux).toBeUndefined()
    sc.report('decoded', image, rectToQuad({ x: 900, y: 500, width: 60, height: 60 }))
    const p = sc.plan(image)
    expect(sc.tracking).toBe(true)
    expect(p.level).toBe('base') // 主幀照常走階梯
    expect(p.aux).toBeDefined()
    expect(p.aux!.symbolWidth).toBe(60)
    // 至少 160 px、置中、在畫面內
    expect(p.aux!.crop.width).toBe(160)
    expect(p.aux!.crop.x).toBe(850)
    expect(p.aux!.crop.y).toBe(450)
    sc.report('none', image, undefined, undefined, true)
    expect(sc.tracking).toBe(true)
    sc.report('none', image, undefined, undefined, true)
    expect(sc.tracking).toBe(false)
    expect(sc.plan(image).aux).toBeUndefined()
  })

  it('tracking is off when trackFrames is 0 (default: non-dotted scanning is unchanged)', () => {
    const sc = createScaleController(opts, null)
    sc.report('decoded', image, rectToQuad({ x: 900, y: 500, width: 60, height: 60 }))
    expect(sc.tracking).toBe(false)
    expect(sc.plan(image).aux).toBeUndefined()
  })

  it('aux crop is clamped inside the roi', () => {
    const sc = createScaleController(opts, { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }, { trackFrames: 5 })
    sc.report('located', image, rectToQuad({ x: 1880, y: 1040, width: 30, height: 30 }))
    const aux = sc.plan(image).aux!
    expect(aux.crop.x + aux.crop.width).toBeLessThanOrEqual(1920)
    expect(aux.crop.y + aux.crop.height).toBeLessThanOrEqual(1080)
  })
})
