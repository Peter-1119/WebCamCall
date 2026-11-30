import type { CameraCapabilities, CameraInfo, CameraSettings } from './capabilities'
import type { Candidate, DecodedResult, ScanEvent, ScanEventOf, ScanEventType } from './events'
import type { Size } from './geometry'
import type { BarcodeFormat, DecoderBackend } from './formats'
import type { HotUpdatableOptions, ResolvedScannerOptions, ScannerOptions } from './options'
import type { ScannerState } from './state'

/** `switchCamera()` 的目標。 */
export type CameraTarget =
  /** 指定 deviceId。 */
  | string
  /** 依 `listCameras()` 的順序切到下一個。 */
  | 'next'
  /** 依方向切換。 */
  | { readonly facingMode: 'environment' | 'user' }

/**
 * 掃描器主介面。由 `createScanner()` 建立。
 *
 * 所有方法的狀態限制見 `ScannerAction` 旁的表格（`./state.ts`）。
 */
export interface Scanner {
  /** 目前狀態。要即時反應請訂閱 `'state'` 事件。 */
  readonly state: ScannerState
  /** 套用預設值後的設定。 */
  readonly options: ResolvedScannerOptions
  /** 實際選定的後端。`start()` 之前為 `null`。 */
  readonly backend: DecoderBackend | null
  /** 目前使用的鏡頭。未啟動時為 `null`。 */
  readonly camera: CameraInfo | null
  /** 目前 track 的能力。未啟動時為 `null`。**每個欄位使用前都要檢查。** */
  readonly capabilities: CameraCapabilities | null
  /** 目前 track 的設定。未啟動時為 `null`。 */
  readonly settings: CameraSettings | null

  /**
   * 請求相機權限、開啟 stream、初始化解碼器、開始掃描。
   *
   * - 成功：state 變為 `'scanning'` 後 resolve。
   * - 失敗：emit `'error'` 事件**並** reject 同一個 `ScannerError`，state 變為 `'failed'`。
   * - 已在進行中或已在掃描：no-op，回傳同一個 promise。
   *
   * 瀏覽器差異：iOS Safari 要求 `start()` 必須在使用者手勢（click/touch）的
   * call stack 內呼叫，否則 `getUserMedia()` 可能靜默失敗或 `<video>` 不會自動播放。
   * TODO(實機驗證)：iOS 17/18 是否仍有此限制。
   */
  start(): Promise<void>

  /**
   * 停止掃描、停掉所有 track（除非 stream 是外部提供的）、釋放 `<video>` 的 srcObject。
   * **解碼器保留**（Worker 與已編譯的 WASM 留著暖機），下次 `start()` 只需要相機時間；
   * 要連解碼器一起釋放請用 {@link dispose}。
   * **可重入**：任何狀態下呼叫都不會報錯，重複呼叫是 no-op。
   */
  stop(): Promise<void>

  /**
   * `stop()` 加上終止 Worker、釋放 WASM。元件卸載 / 離開頁面時呼叫。可重入。
   * 之後仍可再 `start()`（會重建解碼器）。
   */
  dispose(): Promise<void>

  /** 暫停解碼迴圈，預覽維持。只允許在 `'scanning'` 呼叫。 */
  pause(): void

  /** 恢復解碼迴圈。只允許在 `'paused'` 呼叫。 */
  resume(): void

  /**
   * 列出可用相機。權限取得前 `label` 皆為空字串。
   * 可在任何狀態呼叫；`'idle'` 時呼叫可能會觸發權限對話框（視瀏覽器而定）。
   */
  listCameras(): Promise<readonly CameraInfo[]>

  /**
   * 切換鏡頭。會經過 `'starting'` 再回到 `'scanning'`（或 `'paused'`，維持切換前的狀態）。
   * 切換期間 `capabilities` 會短暫為 `null`。
   */
  switchCamera(target: CameraTarget): Promise<void>

  /**
   * 開關手電筒。不支援時 reject `capability-unsupported`；請先看 `capabilities.torch`。
   * 瀏覽器差異：iOS 上開啟 torch 後切換分頁可能被系統關掉，`settings.torch` 會跟著更新。
   */
  setTorch(on: boolean): Promise<void>

  /** 設定 zoom。不支援時 reject `capability-unsupported`；範圍見 `capabilities.zoom`。 */
  setZoom(value: number): Promise<void>

  /** 熱更新部分設定，不需重啟。見 {@link HotUpdatableOptions}。 */
  updateOptions(patch: HotUpdatableOptions): void

  /**
   * 訂閱單一類型的事件，回傳取消訂閱的函式。
   * listener 的參數型別會依 `type` 自動窄化。
   */
  on<T extends ScanEventType>(type: T, listener: (event: ScanEventOf<T>) => void): () => void

  /** 訂閱所有事件（給 adapter 層與除錯用）。 */
  subscribe(listener: (event: ScanEvent) => void): () => void
}

/**
 * 建立掃描器。**不會**立即請求權限，要等 `start()`。
 *
 * @param video   用來顯示預覽與擷取幀的 `<video>` 元素。core 會設定它的
 *                `srcObject`、`playsInline`、`muted`、`autoplay`；其他樣式由 App 負責。
 *                iOS Safari 要求 `playsInline`，否則會全螢幕播放。
 * @param options 見 {@link ScannerOptions}。
 */
export type CreateScanner = (video: HTMLVideoElement, options?: ScannerOptions) => Scanner

// ---------------------------------------------------------------------------
// 單張影像解碼（不經過相機）
// ---------------------------------------------------------------------------

/**
 * {@link Decoder} 的設定：`ScannerOptions` 中與解碼有關的子集。
 * `colorMode`（0.4.0+）：`'auto'`（預設）每一級亮度與 `max(R,G,B)` 各試一次；固定一種可省一半時間。
 */
export type DecoderOptions = Pick<ScannerOptions, 'formats' | 'backend' | 'wasm' | 'multi' | 'colorMode'>

/**
 * 對單張影像解碼。用途：上傳圖片掃描、Phase 7 的整合測試（餵靜態圖片比對兩個後端）。
 *
 * 與 {@link Scanner} 共用同一套後端與座標換算，但沒有 debounce、ROI、節流。
 */
export interface Decoder {
  readonly backend: DecoderBackend
  /**
   * @param source 任何可畫到 canvas 的來源。座標以該影像的原始尺寸為準。
   * @param options.budgetMs 搜尋預算，預設 3000。單張圖片會做多尺度 + 候選裁切 + 點陣變體的完整搜尋
   *   （即時掃描不做這些），一般印刷碼第一級就解出；到期後回傳目前結果，不會 reject。
   * @returns 找到的所有條碼（`multi: false` 時最多一個），找不到回傳空陣列。
   *   **不會 reject**，只有 Worker 真的掛掉（`decoder-crashed`）例外；解碼途中呼叫 `dispose()` 時回傳空陣列（0.4.0+）。
   *   傳入的 `source` 仍歸呼叫端（內部會複製一份）：是 ImageBitmap 的話用完自己 `close()`。
   */
  decode(source: ImageBitmapSource, options?: { readonly budgetMs?: number }): Promise<readonly DecodedResult[]>
  /** 釋放 Worker 與 WASM 資源。可重入。進行中的 `decode()` 會 resolve 成空陣列。 */
  dispose(): Promise<void>
}

/**
 * 建立單張影像解碼器。wasm 路徑下會在此時開始載入 WASM（不等第一次 `decode()`）。
 * 後端不可用或格式不支援時 reject 對應的 `ScannerError`。
 */
export type CreateDecoder = (options?: DecoderOptions) => Promise<Decoder>

// ---------------------------------------------------------------------------
// 逐幀掃描（相機由 App 管理）
// ---------------------------------------------------------------------------

/**
 * {@link FrameScanner.scan} 接受的來源：即時相機的 `<video>`、canvas、ImageBitmap、`<img>`、VideoFrame。
 * 尺寸：video 用 `videoWidth/Height`、img 用 `naturalWidth/Height`、VideoFrame 用 `displayWidth/Height`、其餘用 `width/height`。
 */
export type FrameScanSource = HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | VideoFrame

/**
 * {@link FrameScanner} 的設定：`ScannerOptions` 中與「每幀怎麼解」有關的子集，預設值與 `createScanner` 相同。
 * 相機（`camera`）、幀率（`targetFps`）、`emitStats` 不在這裡——排程與相機由 App 負責。
 */
export type FrameScannerOptions = Pick<
  ScannerOptions,
  'formats' | 'backend' | 'wasm' | 'multi' | 'roi' | 'decodeScale' | 'debounceFrames' | 'rescanDelayMs' | 'dotted' | 'colorMode' | 'lowPass'
>

/** {@link FrameScanner.updateOptions} 允許的欄位（不含 backend / wasm：要換請 dispose 再建）。 */
export type FrameScannerHotOptions = Pick<
  FrameScannerOptions,
  'formats' | 'multi' | 'roi' | 'decodeScale' | 'debounceFrames' | 'rescanDelayMs' | 'dotted' | 'colorMode' | 'lowPass'
>

/** {@link FrameScanner.scan} 的結果。 */
export type FrameScanResult =
  | {
      readonly kind: 'scanned'
      readonly frameId: number
      /** 來源的原始尺寸；所有座標都在這個座標系。 */
      readonly imageSize: Size
      readonly timestamp: number
      /** 這一幀解出的碼（未經 debounce；`multi: false` 時最多一個，挑離 ROI 中心最近的）。 */
      readonly results: readonly DecodedResult[]
      /** 通過 debounce 的碼——與 `createScanner` 的 `'decoded'` 事件同一語意。`debounceFrames: 0` 時等於 `results`（受 rescanDelayMs 影響）。 */
      readonly decoded: readonly DecodedResult[]
      /** 找到位置但解不出，以及 debounce 進行中的碼——與 `'candidate'` 事件同一語意。 */
      readonly candidates: readonly Candidate[]
      /** Worker 內的解碼耗時（毫秒）。 */
      readonly decodeMs: number
    }
  | {
      readonly kind: 'skipped'
      /**
       * - `'busy'`：上一次 `scan()` 還沒結束（背壓：不排隊，請直接略過這一幀）
       * - `'no-frame'`：來源還沒有畫面（`<video>` 還沒 loadedmetadata、尺寸 0）
       * - `'disposed'`：已經 `dispose()`，或掃描途中被 `dispose()` / `reset()` 打斷
       */
      readonly reason: 'busy' | 'no-frame' | 'disposed'
    }

/**
 * 逐幀掃描器：**相機與排程由 App 管理**，App 把幀送進來，core 跑與 `createScanner` 完全相同的每幀流程
 * （解析度階梯、放大級、候選放大、灰階輪替、lowPass、點陣處理、debounce），並保留跨幀狀態。
 *
 * 適用：App 已經自己開相機（或同一個 `<video>` 還要給別的管線用）、需要在影片暫停（定格）時繼續解、
 * 或想自己控制解碼頻率。只是要掃碼的話用 `createScanner` 比較省事。
 *
 * 與 {@link Decoder}（單張圖片）的差別：Decoder 每次從頭做完整搜尋、沒有跨幀狀態；FrameScanner 每次只解一個尺度
 * （約 15–40 ms），靠跨幀狀態逐步升級。同一幀重複送（定格）時，每次換一種方法嘗試。
 */
export interface FrameScanner {
  readonly backend: DecoderBackend
  /**
   * 解一幀。同一時間只能有一個在進行；重疊呼叫立刻回 `{ kind: 'skipped', reason: 'busy' }`。
   * 單幀錯誤回 `scanned` + 空結果；**只有 Worker 掛掉時 reject `decoder-crashed`**（之後請 dispose 再建）。
   * 來源在呼叫時被讀取（`drawImage`），呼叫端之後可以自由處置它；ImageBitmap 不會被 close。
   * @param options.timestamp 幀的時間戳，預設 `performance.now()`。
   */
  scan(source: FrameScanSource, options?: { readonly timestamp?: number }): Promise<FrameScanResult>
  /** 熱更新設定（不重建解碼器）。ROI / decodeScale / 格式組合變了會重置階梯。 */
  updateOptions(patch: FrameScannerHotOptions): void
  /** 清掉跨幀狀態（階梯、候選、灰階 / 點陣輪替、debounce）。換場景、重新掃描時呼叫。進行中的 scan 回 `skipped: 'disposed'`。 */
  reset(): void
  /** 釋放 Worker 與 WASM。可重入；進行中的 scan 回 `skipped: 'disposed'`。 */
  dispose(): Promise<void>
}

/**
 * 建立逐幀掃描器（0.4.0+）。wasm 路徑下會在此時載入 WASM。後端不可用或格式不支援時 reject 對應的 `ScannerError`。
 * 只有 wasm 後端有完整的每幀流程；native（BarcodeDetector）只做解析度階梯與 debounce。
 */
export type CreateFrameScanner = (options?: FrameScannerOptions) => Promise<FrameScanner>

// ---------------------------------------------------------------------------
// 能力探測
// ---------------------------------------------------------------------------

/** `probeSupport()` 的結果，讓 App 在 `start()` 之前就能決定 UI 該怎麼呈現。 */
export interface SupportReport {
  /** `window.isSecureContext`。false 時 `getUserMedia` 一定不可用。 */
  readonly secureContext: boolean
  /** `navigator.mediaDevices.getUserMedia` 是否存在。 */
  readonly getUserMedia: boolean
  /**
   * 原生 `BarcodeDetector`。
   * - `present`：建構子存在。
   * - `formats`：`getSupportedFormats()` 回報且我們認得的格式。
   * - `available`：`present && formats.length > 0`。
   *
   * 實機驗證：Windows Chrome 有建構子但 formats 為空；iPad Safari 兩者皆無。
   * 所以判斷可用性一定要看 `available`，不能只看 `'BarcodeDetector' in window`。
   */
  readonly native: {
    readonly present: boolean
    readonly available: boolean
    readonly formats: readonly BarcodeFormat[]
  }
  /** `Worker` 與 `WebAssembly` 是否都存在。 */
  readonly wasm: { readonly available: boolean }
  /** `HTMLVideoElement.prototype.requestVideoFrameCallback` 是否存在。 */
  readonly requestVideoFrameCallback: boolean
  /** `OffscreenCanvas` 是否存在（影響是否能在 Worker 內做裁切）。 */
  readonly offscreenCanvas: boolean
}

/**
 * 探測平台能力。**不會**請求權限、不會下載 WASM。
 * 會呼叫 `BarcodeDetector.getSupportedFormats()`（非同步）。
 */
export type ProbeSupport = () => Promise<SupportReport>
