/**
 * wasm 解碼 Worker。獨立 entry，build 時把 zxing-wasm 的 JS glue 一起 bundle 進來
 * （module worker 不能 import bare specifier）。`.wasm` 檔由 `wasmUrl` 或 zxing-wasm 預設的 CDN 提供。
 *
 * 每幀熱路徑：
 * - OffscreenCanvas 重用，只在尺寸改變時重設
 * - `drawImage(bitmap)` + `getImageData()`：唯一的 GPU→CPU 讀回，已離開主執行緒
 * - RGBA → 灰階**直接寫進重用的 WASM heap buffer**，再呼叫 zxing 的灰階入口（見 zxing-pixmap.ts）；
 *   不走 `readBarcodes(ImageData)`——它每次呼叫都新配置灰階陣列並 malloc / free heap
 * - 點陣變體在灰階上做完直接寫進 heap，不再轉回 RGBA
 * - 結果的 `bytes` buffer transfer 回主執行緒
 */
import { prepareZXingModule, purgeZXingModule } from 'zxing-wasm/reader'
import type { ReaderOptions, ReadResult } from 'zxing-wasm/reader'
import { dilateDots, locateDotClusters } from './morphology'
import type { DotCluster, DottedVariant, MorphScratch } from './morphology'
import type { DecodeSource, RawResult, WorkerRequest, WorkerResponse } from './protocol'
import { resolveWasmFile } from './protocol'
import { createPixmapReader, encodeReaderOptions } from './zxing-pixmap'
import type { PixmapReader } from './zxing-pixmap'

type EncodedOptions = ReturnType<typeof encodeReaderOptions>

// 不引入 webworker lib（會與 DOM lib 衝突），只宣告用到的部分
interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void
  close(): void
}
const scope = self as unknown as WorkerScope

// 主幀與 aux 裁切各一組 canvas（尺寸不同，共用會每幀重設 backing store）
interface CanvasSlot {
  canvas: OffscreenCanvas | null
  ctx: OffscreenCanvasRenderingContext2D | null
}
const mainSlot: CanvasSlot = { canvas: null, ctx: null }
const auxSlot: CanvasSlot = { canvas: null, ctx: null }

/** WASM 模組載入後建立；heap buffer 在這裡重用。 */
let reader: PixmapReader | null = null

// 點陣膨脹用的重用 buffer（避免每幀配置）
let grayBuf: Uint8Array | undefined
let morphScratch: MorphScratch | undefined

interface Rgba {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
}

function toRgba(source: DecodeSource, slot: CanvasSlot = mainSlot): Rgba {
  if (source.kind === 'pixels') {
    return { data: new Uint8ClampedArray(source.data), width: source.width, height: source.height }
  }
  const { bitmap } = source
  const w = bitmap.width
  const h = bitmap.height
  if (!slot.canvas) {
    slot.canvas = new OffscreenCanvas(w, h)
    slot.ctx = slot.canvas.getContext('2d', { alpha: false, willReadFrequently: true })
  }
  if (slot.canvas.width !== w || slot.canvas.height !== h) {
    slot.canvas.width = w
    slot.canvas.height = h
  }
  slot.ctx!.drawImage(bitmap, 0, 0)
  bitmap.close()
  return slot.ctx!.getImageData(0, 0, w, h)
}

function toRaw(r: ReadResult): RawResult {
  const p = r.position
  return {
    text: r.text,
    format: r.format,
    isValid: r.isValid,
    topLeft: { x: p.topLeft.x, y: p.topLeft.y },
    topRight: { x: p.topRight.x, y: p.topRight.y },
    bottomRight: { x: p.bottomRight.x, y: p.bottomRight.y },
    bottomLeft: { x: p.bottomLeft.x, y: p.bottomLeft.y },
    bytes: r.isValid && r.bytes.length > 0 ? r.bytes : null,
  }
}

/**
 * wasm 檔的位置，依序嘗試：
 * 1. 呼叫端指定的 `wasmUrl`
 * 2. **與這個 worker 檔同目錄的 `zxing_reader.wasm`**（core 0.1.2+ 的 dist 內附；
 *    Vite / webpack 打包 worker 時會連帶把它當資源打進去，使用者零設定）
 * 3. zxing-wasm 預設的 jsDelivr CDN（有外網的環境才會成功）
 */
function candidateWasmFiles(wasmUrl: string | undefined): Array<string | undefined> {
  const explicit = resolveWasmFile(wasmUrl, 'zxing_reader.wasm')
  if (explicit) return [explicit]
  let sibling: string | undefined
  try {
    // 必須維持字面寫法，bundler 才會把 wasm 當資源處理
    sibling = new URL('./zxing_reader.wasm', import.meta.url).href
  } catch {
    sibling = undefined
  }
  return [sibling, undefined] // undefined = CDN 預設
}

async function tryPrepare(file: string | undefined) {
  return prepareZXingModule({
    overrides: file
      ? { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? file : prefix + path) }
      : {},
    fireImmediately: true,
  })
}

async function handleInit(wasmUrl: string | undefined) {
  const tried: string[] = []
  let lastErr: unknown
  for (const file of candidateWasmFiles(wasmUrl)) {
    const label = file ?? 'default CDN'
    try {
      const zxing = await tryPrepare(file)
      reader = createPixmapReader(zxing)
      if (!file && tried.length) {
        // 開發者警告（非使用者文案）：能跑但靠的是外網 CDN，內網部署會失敗。
        // Vite 專案請 `import wasmUrl from '@cclemon/scanner-core/zxing_reader.wasm?url'` 傳進 wasmUrl。
        console.warn(`[scanner] zxing_reader.wasm not found at ${tried.join(', ')}; fell back to CDN. Set options.wasm.wasmUrl for offline deployments.`)
      }
      scope.postMessage({ type: 'ready' })
      return
    } catch (err) {
      lastErr = err
      tried.push(label)
      purgeZXingModule() // 清掉失敗的實例才能換位置重試
    }
  }
  scope.postMessage({
    type: 'init-error',
    message: `${lastErr instanceof Error ? lastErr.message : String(lastErr)} [wasm tried: ${tried.join(' → ')}; set options.wasm.wasmUrl to self-host]`,
  })
}

/** 候選裁切用的小 buffer（尺寸隨候選變，重用） */
let cropGray: Uint8Array | undefined
let cropScratch: MorphScratch | undefined

/**
 * 對每個候選以 `side` 邊長從 `gray` 裁一塊，原圖 + 各變體依序解；命中就把座標加回裁切位移後回傳。
 * 裁切很小（~160²），每個變體 < 5 ms；`deadline` 到就停。
 */
function decodeCandidates(
  zx: PixmapReader,
  gray: Uint8Array,
  width: number,
  height: number,
  candidates: readonly DotCluster[],
  side: number,
  variants: readonly DottedVariant[],
  options: EncodedOptions,
  deadline: number,
): { results: ReadResult[]; variant?: DottedVariant } | null {
  const s = Math.min(side, width, height)
  const n = s * s
  if (!cropGray || cropGray.length !== n) {
    cropGray = new Uint8Array(n)
    cropScratch = { a: new Uint8Array(n), b: new Uint8Array(n) }
  }
  for (const c of candidates) {
    const x0 = Math.min(Math.max(0, Math.round(c.cx - s / 2)), width - s)
    const y0 = Math.min(Math.max(0, Math.round(c.cy - s / 2)), height - s)
    for (let y = 0; y < s; y++) cropGray.set(gray.subarray((y0 + y) * width + x0, (y0 + y) * width + x0 + s), y * s)
    const tryRead = (g: Uint8Array) => zx.readGray(g, s, s, options).filter((r) => r.isValid)
    const offset = (r: ReadResult): ReadResult => ({
      ...r,
      position: {
        topLeft: { x: r.position.topLeft.x + x0, y: r.position.topLeft.y + y0 },
        topRight: { x: r.position.topRight.x + x0, y: r.position.topRight.y + y0 },
        bottomRight: { x: r.position.bottomRight.x + x0, y: r.position.bottomRight.y + y0 },
        bottomLeft: { x: r.position.bottomLeft.x + x0, y: r.position.bottomLeft.y + y0 },
      },
    })
    let ok = tryRead(cropGray)
    if (ok.length) return { results: ok.map(offset) }
    for (const variant of variants) {
      if (performance.now() > deadline) return null
      ok = tryRead(dilateDots(cropGray, s, s, variant, cropScratch))
      if (ok.length) return { results: ok.map(offset), variant }
    }
  }
  return null
}

/** aux 裁切用的重用 buffer */
let auxGray: Uint8Array | undefined
let auxScratch: MorphScratch | undefined

async function handleDecode(req: Extract<WorkerRequest, { type: 'decode' }>) {
  try {
    const zx = reader
    if (!zx) throw new Error('decoder not initialised')
    const options: ReaderOptions = {
      formats: [...req.formats] as NonNullable<ReaderOptions['formats']>,
      tryHarder: req.tryHarder,
      tryRotate: true,
      tryInvert: true,
      // 縮放由主執行緒的 decodeScale 階梯負責，不讓 zxing 自己再縮一次
      tryDownscale: false,
      // 要「找到位置但解不出」的結果，餵給候選放大
      returnErrors: true,
      // 點陣模式下放寬候選數：PCB 上大量方形焊墊會搶走「第一個候選」
      maxNumberOfSymbols: req.dotted ? Math.max(req.maxSymbols, 4) : req.maxSymbols,
    }
    // 一次請求內 options 只編碼一次（aux、主幀、每個變體、每個候選共用）
    const enc = encodeReaderOptions(options)
    const t0 = performance.now()

    // 追蹤裁切（aux）先解：很小（~160²），原圖 + 帽濾波變體，命中就不碰主幀（主幀 bitmap 仍要 close）
    if (req.aux) {
      const auxImage = toRgba(req.aux.source, auxSlot)
      const n = auxImage.width * auxImage.height
      if (!auxGray || auxGray.length !== n) auxGray = new Uint8Array(n)
      // 灰階在寫進 heap 的同一趟產生，變體直接用它
      let hit = zx.readRgba(auxImage.data, auxImage.width, auxImage.height, enc, auxGray).filter((r) => r.isValid)
      let variant: DottedVariant | undefined
      if (!hit.length) {
        if (!auxScratch || auxScratch.a.length !== n) auxScratch = { a: new Uint8Array(n), b: new Uint8Array(n) }
        const deadline = performance.now() + req.aux.maxMs
        for (const v of req.aux.variants) {
          if (performance.now() > deadline) break
          hit = zx.readGray(dilateDots(auxGray, auxImage.width, auxImage.height, v, auxScratch), auxImage.width, auxImage.height, enc).filter((r) => r.isValid)
          if (hit.length) {
            variant = v
            break
          }
        }
      }
      if (hit.length) {
        if (req.source.kind === 'bitmap') req.source.bitmap.close()
        const results = hit.map(toRaw)
        const transfer: Transferable[] = []
        for (const r of results) if (r.bytes) transfer.push(r.bytes.buffer)
        scope.postMessage({ type: 'result', id: req.id, results, decodeMs: performance.now() - t0, dottedHit: !!variant, ...(variant ? { dottedVariant: variant } : {}), fromAux: true }, transfer)
        return
      }
    }

    const image = toRgba(req.source)
    const n = image.width * image.height
    // 點陣 / 定位要用灰階：寫進 heap 時順便留一份；一般 QR / 1D 直接寫進 heap，不留
    const needGray = !!(req.dotted?.length || req.locate)
    if (needGray && (!grayBuf || grayBuf.length !== n)) grayBuf = new Uint8Array(n)
    let raw = zx.readRgba(image.data, image.width, image.height, enc, needGray ? grayBuf : undefined, req.gray ?? 'luminance', req.blur === true)
    let dottedHit = false

    // 點陣式（DPM）第二次嘗試：正常解不出時，膨脹圓點成方塊再解。
    // 可能有多個變體（拍照模式一次傳全部）：逐一膨脹 → 解，成功即停。
    let dottedVariant: DottedVariant | undefined
    if (req.dotted?.length && !raw.some((r) => r.isValid)) {
      if (!morphScratch || morphScratch.a.length !== n) morphScratch = { a: new Uint8Array(n), b: new Uint8Array(n) }
      for (const variant of req.dotted) {
        if (req.maxMs !== undefined && performance.now() - t0 > req.maxMs) break
        const second = zx.readGray(dilateDots(grayBuf!, image.width, image.height, variant, morphScratch), image.width, image.height, enc)
        if (second.some((r) => r.isValid)) {
          raw = second
          dottedHit = true
          dottedVariant = variant
          break
        }
        // 累積「有定位」的候選（去重交給主執行緒）
        if (second.length) raw = raw.concat(second)
      }
    }

    // 點密度定位：整幀完全沒結果（連候選都沒有）時，找「擠滿小點」的區域。
    // 解析度夠（inPlace）就直接在這張影像上裁候選、多變體再解；否則交給主執行緒下一幀裁原尺寸。
    let candidates: DotCluster[] | undefined
    if (req.locate && raw.length === 0) {
      const gray = grayBuf!
      if (!morphScratch || morphScratch.a.length !== n) morphScratch = { a: new Uint8Array(n), b: new Uint8Array(n) }
      candidates = locateDotClusters(gray, image.width, image.height, req.locate, morphScratch)
      const inPlace = req.locate.inPlace
      if (inPlace && candidates.length) {
        // 2.4 × window（遠拍符號的假設大小）。實測放大到 160 反而掉命中（裁進更多板面結構）；近的碼主幀本來就解得出
        const side = Math.round(2.4 * req.locate.window)
        const hit = decodeCandidates(zx, gray, image.width, image.height, candidates, side, inPlace.variants, enc, performance.now() + inPlace.maxMs)
        if (hit) {
          raw = hit.results
          dottedHit = true
          dottedVariant = hit.variant
        }
        // 已經在這張圖上試過了：失敗的候選不再交給下一幀裁原尺寸（解析度差不多，幾乎不會翻盤，只會吃掉發現幀）
        candidates = undefined
      }
    }

    const decodeMs = performance.now() - t0
    const results = raw.map(toRaw)
    const transfer: Transferable[] = []
    for (const r of results) if (r.bytes) transfer.push(r.bytes.buffer)
    scope.postMessage(
      {
        type: 'result',
        id: req.id,
        results,
        decodeMs,
        dottedHit,
        ...(dottedVariant ? { dottedVariant } : {}),
        ...(candidates ? { candidates } : {}),
        ...(req.aux ? { auxMiss: true } : {}),
      },
      transfer,
    )
  } catch (err) {
    scope.postMessage({ type: 'decode-error', id: req.id, message: err instanceof Error ? err.message : String(err) })
  }
}

scope.onmessage = (event) => {
  const msg = event.data
  switch (msg.type) {
    case 'init':
      void handleInit(msg.wasmUrl)
      break
    case 'decode':
      void handleDecode(msg)
      break
    case 'dispose':
      mainSlot.canvas = mainSlot.ctx = null
      auxSlot.canvas = auxSlot.ctx = null
      reader?.dispose()
      reader = null
      scope.close()
      break
  }
}
