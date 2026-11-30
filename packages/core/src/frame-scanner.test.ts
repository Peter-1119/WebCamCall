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

  it('lowPass：只在原尺寸 / 放大的幀要求平滑（base 縮小幀不做）', async () => {
    const fs = await createFrameScanner({ roi: null, decodeScale: { escalateAfterFrames: 1 } })
    decodeMock.mockResolvedValue(empty)
    for (let i = 0; i < 4; i++) await fs.scan(canvasLike())
    const blur = decodeMock.mock.calls.map(([frame, req]) => [Math.round(frame.scale * 100) / 100, !!req.blur])
    for (const [scale, b] of blur) expect(b).toBe((scale as number) >= 0.9)
  })
})
