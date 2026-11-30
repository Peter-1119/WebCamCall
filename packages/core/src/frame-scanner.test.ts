import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecodeOutput, DecoderPort, DecodeRequest } from './decoder/port'
import type { GrabbedFrame } from './camera/frame-grabber'
import { createDecoderError } from './errors'
import { rectToQuad } from './geometry'
import type { FrameScanSource } from './types'

// 解碼器與 grabber 換成可控的假貨（與 scanner.test.ts 相同手法）
const decodeMock = vi.fn<(frame: GrabbedFrame, req: DecodeRequest) => Promise<DecodeOutput>>()
const disposeMock = vi.fn(async () => {})
vi.mock('./decoder/select', () => ({
  selectBackend: vi.fn(async () => 'wasm'),
  createDecoderPort: vi.fn(async (): Promise<DecoderPort> => ({ backend: 'wasm', decode: (f, r) => decodeMock(f, r), dispose: disposeMock })),
}))
const grabCalls: { crop: { x: number; y: number; width: number; height: number }; targetWidth: number }[] = []
vi.mock('./camera/frame-grabber', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./camera/frame-grabber')>()),
  createFrameGrabber: () => ({
    grab: vi.fn(async (_v: unknown, crop: { x: number; y: number; width: number; height: number }, targetWidth: number, timestamp: number) => {
      grabCalls.push({ crop, targetWidth })
      const scale = targetWidth > 0 ? targetWidth / crop.width : 1
      return { bitmap: { close: vi.fn(), width: Math.round(crop.width * scale), height: Math.round(crop.height * scale) }, crop, scale, imageSize: { width: 1080, height: 1920 }, frameId: grabCalls.length, timestamp }
    }),
    dispose: vi.fn(),
  }),
}))

import { createFrameScanner } from './frame-scanner'

const empty: DecodeOutput = { results: [], located: [], decodeMs: 1 }
const hit = (text: string): DecodeOutput => ({
  results: [{ text, format: 'qr_code', quad: rectToQuad({ x: 500, y: 900, width: 80, height: 80 }), rawBytes: null }],
  located: [],
  decodeMs: 2,
})
/** 假的來源：只要有尺寸（frameSourceSize 用 width/height） */
const canvasLike = (width = 1080, height = 1920) => ({ width, height }) as unknown as FrameScanSource

beforeEach(() => {
  decodeMock.mockReset()
  disposeMock.mockClear()
  grabCalls.length = 0
})

describe('createFrameScanner', () => {
  it('scan → scanned：results 是這一幀、decoded 依 debounce、座標是來源影像座標', async () => {
    const fs = await createFrameScanner({ formats: ['qr_code'], debounceFrames: 2 })
    decodeMock.mockResolvedValue(hit('A'))
    const r1 = await fs.scan(canvasLike(), { timestamp: 10 })
    expect(r1.kind).toBe('scanned')
    if (r1.kind !== 'scanned') return
    expect(r1.results.map((x) => x.text)).toEqual(['A'])
    expect(r1.decoded).toEqual([]) // 第 1 幀：debounce 進行中
    expect(r1.candidates.some((c) => c.text === 'A' && c.progress?.seen === 1)).toBe(true)
    expect(r1.results[0]!.quad[0]).toEqual({ x: 500, y: 900 })
    expect(r1.results[0]!.imageSize).toEqual({ width: 1080, height: 1920 })
    expect(r1.timestamp).toBe(10)
    const r2 = await fs.scan(canvasLike())
    expect(r2.kind === 'scanned' && r2.decoded.map((x) => x.text)).toEqual(['A'])
  })

  it('背壓：上一次還沒結束時回 skipped: busy（不排隊）', async () => {
    const fs = await createFrameScanner()
    let release!: (v: DecodeOutput) => void
    decodeMock.mockImplementationOnce(() => new Promise((r) => (release = r)))
    const p1 = fs.scan(canvasLike())
    await vi.waitFor(() => expect(decodeMock).toHaveBeenCalledTimes(1))
    expect(await fs.scan(canvasLike())).toEqual({ kind: 'skipped', reason: 'busy' })
    release(empty)
    expect((await p1).kind).toBe('scanned')
    decodeMock.mockResolvedValue(empty)
    expect((await fs.scan(canvasLike())).kind).toBe('scanned') // 結束後可再送
  })

  it('來源沒有畫面（0×0）回 skipped: no-frame，不呼叫解碼器', async () => {
    const fs = await createFrameScanner()
    expect(await fs.scan(canvasLike(0, 0))).toEqual({ kind: 'skipped', reason: 'no-frame' })
    expect(decodeMock).not.toHaveBeenCalled()
  })

  it('掃描途中 dispose：進行中的 scan 回 skipped: disposed；之後一律 disposed；dispose 可重入', async () => {
    const fs = await createFrameScanner()
    decodeMock.mockImplementationOnce(() => new Promise((_res, rej) => setTimeout(() => rej(createDecoderError('decoder-crashed', 'wasm', true, 'disposed')), 5)))
    const p1 = fs.scan(canvasLike())
    await fs.dispose()
    await fs.dispose()
    expect(await p1).toEqual({ kind: 'skipped', reason: 'disposed' })
    expect(await fs.scan(canvasLike())).toEqual({ kind: 'skipped', reason: 'disposed' })
    expect(disposeMock).toHaveBeenCalledTimes(1)
  })

  it('reset 途中的結果被丟掉、不推進狀態（debounce 不會因此計數）', async () => {
    const fs = await createFrameScanner({ debounceFrames: 2 })
    let release!: (v: DecodeOutput) => void
    decodeMock.mockImplementationOnce(() => new Promise((r) => (release = r)))
    const p1 = fs.scan(canvasLike())
    await vi.waitFor(() => expect(decodeMock).toHaveBeenCalledTimes(1))
    fs.reset()
    release(hit('A'))
    expect(await p1).toEqual({ kind: 'skipped', reason: 'disposed' })
    decodeMock.mockResolvedValue(hit('A'))
    const r = await fs.scan(canvasLike())
    expect(r.kind === 'scanned' && r.decoded).toEqual([]) // 被丟掉的那一幀沒算進 debounce
  })

  it('同一幀重複送（定格）：跨幀狀態照常推進——沒結果時階梯升級', async () => {
    const fs = await createFrameScanner({ decodeScale: { escalateAfterFrames: 2 }, roi: null })
    decodeMock.mockResolvedValue(empty)
    const still = canvasLike()
    for (let i = 0; i < 8; i++) await fs.scan(still)
    const widths = grabCalls.map((c) => c.targetWidth)
    expect(widths.slice(0, 2)).toEqual([640, 640]) // base
    expect(widths[2]).toBe(960) // 升級
    expect(new Set(widths).size).toBeGreaterThan(2) // 之後還有全解析度 / 放大級
  })

  it('同一幀重複送：灰階在亮度 / max 之間輪替（colorMode auto）', async () => {
    const fs = await createFrameScanner()
    decodeMock.mockResolvedValue(empty)
    for (let i = 0; i < 4; i++) await fs.scan(canvasLike())
    expect(decodeMock.mock.calls.map(([, req]) => req.gray ?? 'luminance')).toEqual(['luminance', 'max', 'luminance', 'max'])
  })

  it('Worker 掛掉：reject decoder-crashed', async () => {
    const fs = await createFrameScanner()
    decodeMock.mockRejectedValueOnce(createDecoderError('decoder-crashed', 'wasm', true, 'boom'))
    await expect(fs.scan(canvasLike())).rejects.toMatchObject({ code: 'decoder-crashed' })
  })

  it('updateOptions({ roi })：下一幀改用新的裁切', async () => {
    const fs = await createFrameScanner({ roi: null })
    decodeMock.mockResolvedValue(empty)
    await fs.scan(canvasLike())
    expect(grabCalls.at(-1)!.crop).toEqual({ x: 0, y: 0, width: 1080, height: 1920 })
    fs.updateOptions({ roi: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 } })
    await fs.scan(canvasLike())
    expect(grabCalls.at(-1)!.crop).toEqual({ x: 540, y: 960, width: 540, height: 960 })
  })

  it('multi：解出 A、B 只找到位置 → 之後對 B 放大，B 只在另一種灰階解得出時也能解出（不卡在 A 的設定）', async () => {
    const fs = await createFrameScanner({ formats: ['qr_code'], multi: true, debounceFrames: 2, roi: null })
    const qa = rectToQuad({ x: 100, y: 900, width: 100, height: 100 })
    const qb = rectToQuad({ x: 800, y: 900, width: 100, height: 100 })
    // 模擬：整幀只解得出 A（亮度），B 找到位置；B 只有在「放大 + max」時解得出
    decodeMock.mockImplementation(async (frame, req) => {
      const zoomOnB = frame.crop.x > 600 && frame.crop.width < 400
      if (zoomOnB) {
        return req.gray === 'max'
          ? { results: [{ text: 'B', format: 'qr_code', quad: qb, rawBytes: null }], located: [], decodeMs: 1 }
          : { results: [], located: [qb], locatedFormats: ['qr_code'], decodeMs: 1 }
      }
      return req.gray === 'max'
        ? { results: [], located: [qa, qb], locatedFormats: ['qr_code', 'qr_code'], decodeMs: 1 }
        : { results: [{ text: 'A', format: 'qr_code', quad: qa, rawBytes: null }], located: [qb], locatedFormats: ['qr_code'], decodeMs: 1 }
    })
    const seen = new Set<string>()
    const decoded = new Set<string>()
    for (let i = 0; i < 20; i++) {
      const r = await fs.scan(canvasLike())
      if (r.kind !== 'scanned') continue
      for (const x of r.results) seen.add(x.text)
      for (const x of r.decoded) decoded.add(x.text)
    }
    expect([...seen].sort()).toEqual(['A', 'B'])
    expect([...decoded].sort()).toEqual(['A', 'B']) // debounce 也湊得到：放大幀不會把 A 的計數清掉、B 的續放大沿用 max
  })

  it('multi：B 在「解得出 A 的設定」下連位置都找不到 → 解出的碼確認後繼續探索（升級 / 換灰階），B 也解得出', async () => {
    const fs = await createFrameScanner({ formats: ['qr_code'], multi: true, debounceFrames: 0, rescanDelayMs: 0, roi: null, decodeScale: { escalateAfterFrames: 2 } })
    const qa = rectToQuad({ x: 100, y: 900, width: 100, height: 100 })
    const qb = rectToQuad({ x: 800, y: 900, width: 100, height: 100 })
    // A：只在 base（640）+ 亮度解得出；B：只在 1280 + max 解得出，其他設定下 B 連 located 都沒有
    decodeMock.mockImplementation(async (frame, req) => {
      const w = Math.round(frame.crop.width * frame.scale)
      const results = []
      if (w === 640 && (req.gray ?? 'luminance') === 'luminance') results.push({ text: 'A', format: 'qr_code' as const, quad: qa, rawBytes: null })
      if (w === 1280 && req.gray === 'max') results.push({ text: 'B', format: 'qr_code' as const, quad: qb, rawBytes: null })
      return { results, located: [], decodeMs: 1 }
    })
    const seen = new Set<string>()
    for (let i = 0; i < 40; i++) {
      const r = await fs.scan(canvasLike(2000, 3000))
      if (r.kind === 'scanned') for (const x of r.results) seen.add(x.text)
    }
    expect([...seen].sort()).toEqual(['A', 'B'])
  })

  it('單碼模式不受影響：解出後鎖定（不探索）', async () => {
    const fs = await createFrameScanner({ formats: ['qr_code'], multi: false, debounceFrames: 0, rescanDelayMs: 0, roi: null })
    decodeMock.mockResolvedValue(hit('A'))
    for (let i = 0; i < 12; i++) await fs.scan(canvasLike())
    const widths = new Set(grabCalls.map((c) => c.targetWidth))
    expect(widths).toEqual(new Set([640])) // 一直停在 base
  })

  it('multi 探索有時限：沒有新的碼超過 ~40 幀後回到鎖定（不再換尺度）', async () => {
    const fs = await createFrameScanner({ formats: ['qr_code'], multi: true, debounceFrames: 0, rescanDelayMs: 0, roi: null, decodeScale: { escalateAfterFrames: 2 } })
    decodeMock.mockResolvedValue(hit('A')) // A 在任何設定下都解得出
    for (let i = 0; i < 120; i++) await fs.scan(canvasLike(2000, 3000))
    const late = grabCalls.slice(-20).map((c) => c.targetWidth)
    expect(new Set(late).size).toBe(1) // 最後 20 幀停在同一級
  })

  it('lowPass：只在原尺寸 / 放大的幀要求平滑（base 縮小幀不做）', async () => {
    const fs = await createFrameScanner({ roi: null, decodeScale: { escalateAfterFrames: 1 } })
    decodeMock.mockResolvedValue(empty)
    for (let i = 0; i < 4; i++) await fs.scan(canvasLike())
    const blur = decodeMock.mock.calls.map(([frame, req]) => [Math.round(frame.scale * 100) / 100, !!req.blur])
    for (const [scale, b] of blur) expect(b).toBe((scale as number) >= 0.9)
  })
})
