import { createDecoderPort, selectBackend } from './decoder/select'
import { isScannerError } from './errors'
import { createFramePipeline } from './frame-pipeline'
import type { PipelineFrame, PipelineOptions } from './frame-pipeline'
import { resolveOptions } from './options'
import type { Candidate, CreateFrameScanner, DecodedResult, DecoderBackend, FrameScanner, FrameScannerHotOptions, FrameScanResult } from './types'

const SKIPPED_BUSY: FrameScanResult = { kind: 'skipped', reason: 'busy' }
const SKIPPED_NO_FRAME: FrameScanResult = { kind: 'skipped', reason: 'no-frame' }
const SKIPPED_DISPOSED: FrameScanResult = { kind: 'skipped', reason: 'disposed' }

/**
 * 逐幀掃描器：相機與排程由 App 管理，每幀流程與 `createScanner` 共用 `frame-pipeline.ts`。
 * 介面與語意見 `types/scanner.ts` 的 {@link FrameScanner}。
 */
export const createFrameScanner: CreateFrameScanner = async (options = {}) => {
  const resolved = resolveOptions(options)
  let opts: PipelineOptions = {
    formats: resolved.formats,
    multi: resolved.multi,
    roi: resolved.roi,
    decodeScale: resolved.decodeScale,
    dotted: resolved.dotted,
    colorMode: resolved.colorMode,
    lowPass: resolved.lowPass,
    debounceFrames: resolved.debounceFrames,
    rescanDelayMs: resolved.rescanDelayMs,
  }
  const backend: DecoderBackend = await selectBackend(resolved.backend, resolved.formats)
  const port = await createDecoderPort(backend, resolved.formats, resolved.wasm)
  const pipeline = createFramePipeline(() => opts)

  let busy = false
  let disposed = false
  /** reset / dispose 時遞增：進行中的 scan 回來時對不上就丟掉結果、不更新狀態。 */
  let generation = 0

  function toResult(frame: PipelineFrame): FrameScanResult {
    const { frameId, imageSize, timestamp } = frame
    const asResult = (s: PipelineFrame['results'][number]): DecodedResult => ({
      text: s.text,
      format: s.format,
      quad: s.quad,
      rawBytes: s.rawBytes,
      imageSize,
      frameId,
      timestamp,
      backend,
    })
    const candidates: Candidate[] = [
      ...frame.located.map((quad): Candidate => ({ quad, imageSize, frameId, timestamp })),
      ...frame.pending.map(({ symbol, progress }): Candidate => ({ quad: symbol.quad, format: symbol.format, text: symbol.text, progress, imageSize, frameId, timestamp })),
    ]
    return {
      kind: 'scanned',
      frameId,
      imageSize,
      timestamp,
      results: frame.results.map(asResult),
      decoded: frame.decoded.map(asResult),
      candidates,
      decodeMs: frame.decodeMs,
    }
  }

  const scanner: FrameScanner = {
    backend,

    async scan(source, scanOptions = {}) {
      if (disposed) return SKIPPED_DISPOSED
      if (busy) return SKIPPED_BUSY
      busy = true
      const myGen = generation
      const current = () => myGen === generation && !disposed
      try {
        const frame = await pipeline.process(port, source, scanOptions.timestamp ?? performance.now(), current)
        if (!current()) return SKIPPED_DISPOSED
        return frame ? toResult(frame) : SKIPPED_NO_FRAME
      } catch (err) {
        if (!current()) return SKIPPED_DISPOSED
        // Worker 掛掉：照實 reject（之後每次都會失敗，App 要 dispose 再建）
        if (isScannerError(err) && err.code === 'decoder-crashed') throw err
        // 其他單幀錯誤（drawImage 失敗、來源尺寸壞掉等）：當成這一幀沒結果
        return SKIPPED_NO_FRAME
      } finally {
        busy = false
      }
    },

    updateOptions(patch: FrameScannerHotOptions) {
      const prev = opts
      opts = {
        ...opts,
        ...(patch.formats !== undefined ? { formats: patch.formats } : {}),
        ...(patch.multi !== undefined ? { multi: patch.multi } : {}),
        ...(patch.roi !== undefined ? { roi: patch.roi } : {}),
        ...(patch.decodeScale !== undefined ? { decodeScale: { ...opts.decodeScale, ...patch.decodeScale } } : {}),
        ...(patch.debounceFrames !== undefined ? { debounceFrames: patch.debounceFrames } : {}),
        ...(patch.rescanDelayMs !== undefined ? { rescanDelayMs: patch.rescanDelayMs } : {}),
        ...(patch.dotted !== undefined ? { dotted: patch.dotted } : {}),
        ...(patch.colorMode !== undefined ? { colorMode: patch.colorMode } : {}),
        ...(patch.lowPass !== undefined ? { lowPass: patch.lowPass } : {}),
      }
      pipeline.optionsChanged(prev)
    },

    reset() {
      generation++
      pipeline.reset()
    },

    async dispose() {
      if (disposed) return
      disposed = true
      generation++
      pipeline.dispose()
      await port.dispose()
    },
  }
  return scanner
}
