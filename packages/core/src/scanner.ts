import { createCameraController } from './camera/controller'
import type { OpenedCamera } from './camera/controller'
import { nextCamera } from './camera/devices'
import { createFrameSource } from './camera/frame-source'
import type { FrameMeta, FrameSource } from './camera/frame-source'
import type { DecoderPort } from './decoder/port'
import { createDecoderPort, selectBackend } from './decoder/select'
import { createEmitter } from './emitter'
import { createScannerError, isScannerError } from './errors'
import { createFramePipeline } from './frame-pipeline'
import { resolveOptions } from './options'
import { createStateMachine } from './state-machine'
import type {
  CameraTarget,
  CreateScanner,
  DecodedResult,
  DecoderBackend,
  HotUpdatableOptions,
  ResolvedScannerOptions,
  ScanEvent,
  Scanner,
  ScannerError,
} from './types'

export { isWholeFrameHit } from './frame-pipeline'

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const i = Math.min(sorted.length - 1, Math.floor(p * sorted.length))
  return sorted[i] ?? 0
}

/**
 * 掃描器門面：把狀態機、相機、幀來源、每幀流程（frame-pipeline.ts）、事件接起來。
 * 每幀怎麼裁、怎麼解、怎麼確認都在 pipeline；這裡只負責生命週期與事件。
 */
export const createScanner: CreateScanner = (video, options = {}) => {
  let opts: ResolvedScannerOptions = resolveOptions(options)
  const emitter = createEmitter()
  const emit = (e: ScanEvent) => emitter.emit(e)
  const sm = createStateMachine(emit)
  const pipeline = createFramePipeline(() => opts)

  let camera: OpenedCamera | null = null
  let backend: DecoderBackend | null = null
  let port: DecoderPort | null = null
  let source: FrameSource | null = null
  let startPromise: Promise<void> | null = null
  /** 每次 start / stop 遞增；await 之後對不上就代表已被 stop()，靜默收工。 */
  let generation = 0
  let statsTimer: ReturnType<typeof setInterval> | null = null
  let decodeTimes: number[] = []

  const cameraCtrl = createCameraController((e) => {
    if (e.type === 'camera') {
      const trackChanged = camera !== null && camera.track !== e.camera.track
      camera = e.camera
      emit({ type: 'camera', camera: e.camera.info, capabilities: e.camera.capabilities, settings: e.camera.settings })
      // track 換了（自動恢復）而我們正在掃：重建幀來源。
      // iOS 上 detachVideo() 的 video.load() 會作廢 pending 的 rVFC，舊的迴圈鏈會悄悄斷掉。
      if (trackChanged && source && sm.is('scanning', 'paused')) {
        const wasPaused = sm.is('paused')
        const s = attachSource()
        if (wasPaused) s.pause()
      }
    } else {
      // 自動恢復失敗：這是不可恢復的執行期錯誤
      void fail(e.error)
    }
  })

  /** 暖機中的解碼器：stop() 後保留，start() 重用；dispose() / 解碼器出錯才丟掉。 */
  let warmPort: { backend: DecoderBackend; port: DecoderPort } | null = null

  async function releaseResources(keepDecoder: boolean) {
    stopStats()
    source?.stop()
    source = null
    const p = port
    const b = backend
    port = null
    backend = null
    await cameraCtrl.close()
    camera = null
    if (p) {
      if (keepDecoder && b) warmPort = { backend: b, port: p }
      else await p.dispose()
    }
    if (!keepDecoder && warmPort) {
      await warmPort.port.dispose()
      warmPort = null
    }
    pipeline.reset()
  }

  async function fail(error: ScannerError) {
    generation++
    // 解碼器出錯就不留；其他錯誤（相機）保留暖機的解碼器
    await releaseResources(error.code !== 'decoder-crashed' && error.code !== 'decoder-init-failed')
    if (sm.can('failed')) sm.transition('failed', 'stop')
    emit({ type: 'error', error })
  }

  // ---- 掃描迴圈 ----------------------------------------------------------

  async function onFrame(meta: FrameMeta) {
    const p = port
    if (!p || video.videoWidth === 0) return
    const myGen = generation
    let frame: Awaited<ReturnType<typeof pipeline.process>>
    try {
      frame = await pipeline.process(p, video, meta.timestamp, () => myGen === generation)
    } catch (err) {
      if (myGen !== generation) return
      if (isScannerError(err) && err.code === 'decoder-crashed') void fail(err)
      return // 其他單幀錯誤（grab 失敗等）跳過即可
    }
    if (!frame) return
    const { frameId, imageSize } = frame
    decodeTimes.push(frame.decodeMs)

    for (const quad of frame.located) {
      emit({ type: 'candidate', candidate: { quad, imageSize, frameId, timestamp: meta.timestamp } })
    }
    for (const { symbol, progress } of frame.pending) {
      emit({
        type: 'candidate',
        candidate: { quad: symbol.quad, format: symbol.format, text: symbol.text, progress, imageSize, frameId, timestamp: meta.timestamp },
      })
    }
    for (const s of frame.decoded) {
      const result: DecodedResult = {
        text: s.text,
        format: s.format,
        quad: s.quad,
        rawBytes: s.rawBytes,
        imageSize,
        frameId,
        timestamp: meta.timestamp,
        backend: p.backend,
      }
      emit({ type: 'decoded', result })
    }
  }

  function startStats() {
    if (!opts.emitStats || statsTimer) return
    statsTimer = setInterval(() => {
      const src = source
      if (!src) return
      const sorted = [...decodeTimes].sort((a, b) => a - b)
      emit({
        type: 'stats',
        stats: {
          fps: src.stats.delivered,
          decodeMs: { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) },
          droppedFrames: src.stats.dropped,
        },
      })
      decodeTimes = []
      src.resetStats()
    }, 1000)
  }

  function stopStats() {
    if (statsTimer) clearInterval(statsTimer)
    statsTimer = null
    decodeTimes = []
  }

  function attachSource(): FrameSource {
    source?.stop()
    const s = createFrameSource(video, onFrame, opts.targetFps)
    source = s
    s.start()
    startStats()
    return s
  }

  // ---- 生命週期 ----------------------------------------------------------

  async function run(myGen: number): Promise<void> {
    const aborted = () => myGen !== generation
    try {
      sm.transition('requesting-permission', 'start')

      // 解碼器初始化（wasm 要下載 ~1 MB）與相機權限並行；相機失敗時解碼器的 rejection 要接住。
      // 上次 stop() 留下的暖機解碼器直接重用，第二次 start 只剩相機時間。
      const decoderP = warmPort
        ? Promise.resolve(warmPort)
        : selectBackend(opts.backend, opts.formats).then(async (b) => {
            const p = await createDecoderPort(b, opts.formats, opts.wasm)
            return { backend: b, port: p }
          })
      warmPort = null
      decoderP.catch(() => {})

      await cameraCtrl.open(video, opts.camera)
      if (aborted()) return
      sm.transition('starting', 'start')

      const d = await decoderP
      if (aborted()) {
        warmPort = d // 被 stop() 中斷：留著下次用
        return
      }
      backend = d.backend
      port = d.port

      attachSource()
      sm.transition('scanning', 'start')
    } catch (err) {
      if (aborted()) return
      const error = isScannerError(err) ? err : createScannerError('camera-failed', { cause: err })
      await fail(error)
      throw error
    }
  }

  const scanner: Scanner = {
    get state() {
      return sm.state
    },
    get options() {
      return opts
    },
    get backend() {
      return backend
    },
    get camera() {
      return camera?.info ?? null
    },
    get capabilities() {
      return camera?.capabilities ?? null
    },
    get settings() {
      return camera?.settings ?? null
    },

    start() {
      if (startPromise) return startPromise
      if (sm.is('scanning', 'paused')) return Promise.resolve()
      sm.assert('start', 'idle', 'stopped', 'failed')
      const myGen = ++generation
      startPromise = run(myGen).finally(() => {
        startPromise = null
      })
      return startPromise
    },

    async stop() {
      if (sm.is('idle', 'stopped')) return
      generation++
      await releaseResources(true)
      if (sm.can('stopped')) sm.transition('stopped', 'stop')
    },

    async dispose() {
      generation++
      await releaseResources(false)
      if (sm.can('stopped')) sm.transition('stopped', 'stop')
    },

    pause() {
      sm.assert('pause', 'scanning')
      source?.pause()
      sm.transition('paused', 'pause')
    },

    resume() {
      sm.assert('resume', 'paused')
      source?.resume()
      sm.transition('scanning', 'resume')
    },

    listCameras() {
      return cameraCtrl.listCameras()
    },

    async switchCamera(target: CameraTarget) {
      sm.assert('switchCamera', 'scanning', 'paused')
      const wasPaused = sm.is('paused')
      const myGen = generation

      let deviceId: string | undefined
      if (typeof target === 'string' && target !== 'next') {
        deviceId = target
      } else {
        const list = await cameraCtrl.listCameras()
        if (target === 'next') {
          deviceId = nextCamera(list, camera?.info ?? null)?.deviceId
        } else {
          deviceId = list.find((c) => c.facing === target.facingMode)?.deviceId
        }
        if (!deviceId) throw createScannerError('no-camera')
      }
      if (myGen !== generation) return

      sm.transition('starting', 'switchCamera')
      source?.stop()
      source = null
      try {
        await cameraCtrl.open(video, opts.camera, deviceId)
      } catch (err) {
        if (myGen !== generation) return
        const error = isScannerError(err) ? err : createScannerError('camera-failed', { cause: err })
        await fail(error)
        throw error
      }
      if (myGen !== generation) return
      pipeline.resetForNewCamera()
      const s = attachSource()
      sm.transition('scanning', 'switchCamera')
      if (wasPaused) {
        s.pause()
        sm.transition('paused', 'pause')
      }
    },

    async setTorch(on) {
      sm.assert('setTorch', 'scanning', 'paused')
      await cameraCtrl.setTorch(on)
    },

    async setZoom(value) {
      sm.assert('setZoom', 'scanning', 'paused')
      await cameraCtrl.setZoom(value)
    },

    updateOptions(patch: HotUpdatableOptions) {
      const next: ResolvedScannerOptions = {
        ...opts,
        ...(patch.formats !== undefined ? { formats: patch.formats } : {}),
        ...(patch.roi !== undefined ? { roi: patch.roi } : {}),
        ...(patch.targetFps !== undefined ? { targetFps: patch.targetFps } : {}),
        ...(patch.debounceFrames !== undefined ? { debounceFrames: patch.debounceFrames } : {}),
        ...(patch.rescanDelayMs !== undefined ? { rescanDelayMs: patch.rescanDelayMs } : {}),
        ...(patch.multi !== undefined ? { multi: patch.multi } : {}),
        ...(patch.decodeScale !== undefined ? { decodeScale: { ...opts.decodeScale, ...patch.decodeScale } } : {}),
        ...(patch.dotted !== undefined ? { dotted: patch.dotted } : {}),
        ...(patch.colorMode !== undefined ? { colorMode: patch.colorMode } : {}),
        ...(patch.lowPass !== undefined ? { lowPass: patch.lowPass } : {}),
      }
      const prev = opts
      opts = next
      pipeline.optionsChanged(prev)
      source?.setTargetFps(opts.targetFps)
    },

    on(type, listener) {
      return emitter.on(type, listener)
    },

    subscribe(listener) {
      return emitter.subscribe(listener)
    },
  }

  return scanner
}
