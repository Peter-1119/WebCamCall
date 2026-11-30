import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecodeOutput, DecoderPort, DecodeRequest } from './decoder/port'
import type { GrabbedFrame } from './camera/frame-grabber'
import { createDecoderError } from './errors'

const decodeMock = vi.fn<(frame: GrabbedFrame, req: DecodeRequest) => Promise<DecodeOutput>>()
const disposeMock = vi.fn(async () => {})
vi.mock('./decoder/select', () => ({
  selectBackend: vi.fn(async () => 'wasm'),
  createDecoderPort: vi.fn(async (): Promise<DecoderPort> => ({
    backend: 'wasm',
    decode: (f, r) => {
      f.bitmap.close()
      return decodeMock(f, r)
    },
    dispose: disposeMock,
  })),
}))

import { createDecoder } from './decoder'

const empty: DecodeOutput = { results: [], located: [], decodeMs: 1 }
const fakeBitmap = (width: number, height: number) => ({ width, height, close: vi.fn() })

beforeEach(() => {
  decodeMock.mockReset()
  disposeMock.mockClear()
  // happy-dom 沒有 createImageBitmap：回傳有尺寸的假 bitmap
  vi.stubGlobal('createImageBitmap', vi.fn(async (src: { width: number; height: number }, ...rest: unknown[]) => {
    const o = rest.find((x) => typeof x === 'object' && x !== null) as { resizeWidth?: number; resizeHeight?: number } | undefined
    const w = typeof rest[2] === 'number' ? (rest[2] as number) : src.width
    const h = typeof rest[3] === 'number' ? (rest[3] as number) : src.height
    return fakeBitmap(o?.resizeWidth ?? w, o?.resizeHeight ?? h)
  }))
})
afterEach(() => vi.unstubAllGlobals())

describe('createDecoder', () => {
  it('解碼途中 dispose()：resolve 空陣列，不 reject（0.3.0 會 reject decoder-crashed）', async () => {
    const d = await createDecoder({ formats: ['qr_code'] })
    decodeMock.mockImplementation(() => new Promise((_res, rej) => setTimeout(() => rej(createDecoderError('decoder-crashed', 'wasm', true, 'disposed')), 5)))
    const p = d.decode(fakeBitmap(1080, 1920) as unknown as ImageBitmap)
    await d.dispose()
    await expect(p).resolves.toEqual([])
    await expect(d.decode(fakeBitmap(100, 100) as unknown as ImageBitmap)).resolves.toEqual([])
  })

  it('沒有 dispose 時，Worker 掛掉照樣 reject', async () => {
    const d = await createDecoder({ formats: ['qr_code'] })
    decodeMock.mockRejectedValue(createDecoderError('decoder-crashed', 'wasm', true, 'boom'))
    await expect(d.decode(fakeBitmap(640, 480) as unknown as ImageBitmap)).rejects.toMatchObject({ code: 'decoder-crashed' })
  })

  it('colorMode：auto 每一級試亮度與 max；luminance 只試亮度', async () => {
    decodeMock.mockResolvedValue(empty)
    const auto = await createDecoder({ formats: ['qr_code'] })
    await auto.decode(fakeBitmap(640, 480) as unknown as ImageBitmap)
    const autoGrays = decodeMock.mock.calls.map(([, r]) => r.gray ?? 'luminance')
    expect(autoGrays).toContain('max')
    decodeMock.mockClear()
    const lum = await createDecoder({ formats: ['qr_code'], colorMode: 'luminance' })
    await lum.decode(fakeBitmap(640, 480) as unknown as ImageBitmap)
    expect(decodeMock.mock.calls.every(([, r]) => r.gray === undefined)).toBe(true)
    expect(decodeMock.mock.calls.length).toBeLessThan(autoGrays.length)
  })

  it('傳入的 bitmap 仍歸呼叫端：decode 不會 close 它', async () => {
    decodeMock.mockResolvedValue(empty)
    const d = await createDecoder({ formats: ['qr_code'] })
    const mine = fakeBitmap(640, 480)
    await d.decode(mine as unknown as ImageBitmap)
    expect(mine.close).not.toHaveBeenCalled()
  })
})
