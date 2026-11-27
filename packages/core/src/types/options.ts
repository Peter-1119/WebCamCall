import type { BackendPreference, BarcodeFormat } from './formats'
import type { Roi } from './geometry'

/** 相機選擇與 constraints。 */
export interface CameraOptions {
  /**
   * 指定 deviceId（來自 `listCameras()`）。設了就忽略 `facingMode`。
   * deviceId 失效（拔除、iOS 重開機後可能變動）時會以 `constraints-unsatisfiable` 失敗。
   */
  readonly deviceId?: string
  /** 預設 `'environment'`。只是 ideal constraint，桌機沒有後鏡頭時會給前鏡頭。 */
  readonly facingMode?: 'environment' | 'user'
  /**
   * 理想解析度，預設 `1920 × 1080`。是 `ideal` 不是 `exact`，
   * 瀏覽器會給最接近的；實際值看 `settings.resolution`。
   *
   * 1D 條碼（EAN 等）需要較高水平解析度才好解，2D 碼 1280 通常就夠。
   */
  readonly idealWidth?: number
  readonly idealHeight?: number
  /**
   * Android 多鏡頭裝置上避開廣角 / 微距鏡頭，預設 `true`。
   * 判斷策略見 Phase 2 的 CameraController 說明。iOS 沒有這個問題（系統自動選主鏡頭）。
   */
  readonly preferMainCamera?: boolean
  /**
   * 直接提供現成的 `MediaStream`，跳過 `getUserMedia()`。
   * **core 不擁有這個 stream**：`stop()` 不會停它的 track。
   * 主要用途是測試，以及 App 已經自己管理相機的情況。
   */
  readonly stream?: MediaStream
}

/** wasm 後端的載入設定。native 路徑下完全不會用到。 */
export interface WasmOptions {
  /**
   * `.wasm` 檔的 URL 或目錄。**通常不用設**：core 的 dist 內附 `zxing_reader.wasm`，
   * Worker 會先找與自己同目錄的檔案（Vite / webpack 打包時自動帶上），找不到才退回 jsDelivr CDN。
   *
   * 需要設的情況：bundler 沒把 wasm 當資源處理、或想放到 CDN / 特定路徑。
   * 也可以 `import wasmUrl from '@cclemon/scanner-core/zxing_reader.wasm?url'` 後傳進來。
   */
  readonly wasmUrl?: string
  /**
   * 解碼 Worker（`wasm-worker.js`）的 URL。**通常不用設**：core 預設找與自己同目錄的檔案。
   *
   * 需要設的情況：bundler 沒把 Worker 當資源處理，或 Vite dev 把 core pre-bundle 了
   * （正解是 `optimizeDeps.exclude`，見 docs/install.md）。Vite 專案可以
   * `import workerUrl from '@cclemon/scanner-core/dist/wasm-worker.js?url'` 後傳進來。
   */
  readonly workerUrl?: string
  /** 自訂 Worker 的建立方式，給 bundler 處理不了 `new Worker(new URL(...))` 的情境。 */
  readonly createWorker?: () => Worker
}

/**
 * 解碼解析度策略：在「大碼要快」與「小碼/遠距要解得出來」之間自動取捨。
 *
 * 解碼成本與像素數成正比，但 QR 每個模組至少要 2–3 px 才解得出來。
 * 固定降採樣對近距大碼很快，對遠距小碼卻會把模組縮到 1 px 以下。
 * 這裡採三層策略，由便宜到貴：
 *
 * 1. **基準**（`base`）：每幀先縮到這個寬度解碼。
 * 2. **升級階梯**（`ladder`）：連續 `escalateAfterFrames` 幀沒結果，下一幀改用階梯的下一級；
 *    解出後記住成功的尺度並優先使用。`0` 代表全解析度。
 * 3. **候選放大**（`zoomToCandidate`）：解碼器「找到位置但解不出」時
 *    （見 `Candidate` 無 `text` 的情況），下一幀直接對該區域做全解析度局部裁切。
 *    **只有 wasm 後端支援**，native 的 BarcodeDetector 不會回報定位失敗。
 *
 * 4. **放大級**（`upscale`）：階梯最後多一級，把 ROI **中央** `1/upscale` 的區塊放大 `upscale` 倍再解
 *    （GPU 縮放，像素量與整個 ROI 相同）；候選放大的裁切也一併放大。給「每模組 < 2.5 px」的小碼用。
 *
 * 全部關掉（固定降採樣）：`{ base: 640, ladder: [], zoomToCandidate: false, upscale: 0 }`。
 */
export interface DecodeScaleOptions {
  /** 基準寬度（px，保持比例），預設 `640`。`0` = 不降採樣。 */
  readonly base?: number
  /** 升級階梯，預設 `[960, 1280, 0]`。空陣列關閉升級。 */
  readonly ladder?: readonly number[]
  /** 連續幾幀無結果才升級，預設 `5`。 */
  readonly escalateAfterFrames?: number
  /** 對「找到位置但解不出」的候選做全解析度局部裁切，預設 `true`。 */
  readonly zoomToCandidate?: boolean
  /**
   * 放大倍數，預設 `3`（`0` / `1` = 關閉）。開啟時階梯最後多一級：ROI 中央 `1/upscale` 的區塊放大後解碼；
   * 候選放大的裁切也放大這個倍數。
   * - **只有 `data_matrix`**（點陣模式）：不開——膨脹核與成本依原尺寸調校。
   * - **混掃**（`data_matrix` + QR / 1D）：開，但放大級只停 2 幀（讓出時間給 DM）；候選依 zxing 判斷的格式分流
   *   （QR / 1D 放大、DM 原尺寸 + 點陣變體）。混掃時兩種格式都比單一格式差，見 GUIDE §10。
   * 與實際輸出寬度相同的級距會被跳過（1080 寬的幀上 1280 = 全解析度），所以放大級不會讓一輪變長。
   * 合成測試：每模組 1.75 → 1.25 px（銳利）、2.5 → 2 px（輕微模糊）即可解。
   * 放大的平滑品質依瀏覽器 `imageSmoothingQuality` 實作而定，**需實機驗證**。
   */
  readonly upscale?: number
}

/**
 * 掃描器設定。所有欄位都是 optional，預設值見各欄位。
 *
 * 可在執行期用 `updateOptions()` 熱更新的欄位見 {@link HotUpdatableOptions}；
 * 其他欄位改了要 `stop()` 再 `start()`。
 */
export interface ScannerOptions {
  /**
   * 要辨識的格式，預設 `['qr_code']`。**格式越少解碼越快**（一維與二維是兩套演算法）。
   * 場景固定就給單一組合（`QR_FORMATS` / `LINEAR_FORMATS`），混合場景再合併；可用 `updateOptions()` 熱切換。
   */
  readonly formats?: readonly BarcodeFormat[]
  /** 見 {@link BackendPreference}，預設 `'auto'`。 */
  readonly backend?: BackendPreference
  readonly camera?: CameraOptions
  readonly wasm?: WasmOptions
  /**
   * 掃描區域（幀的比例）。預設 `null` = 整幀。
   * 設了之後 core 只把這塊送去解碼，速度明顯提升；UI 用 `rectToElementSpace()` 畫框。
   */
  readonly roi?: Roi | null
  /**
   * 解碼解析度策略。見 {@link DecodeScaleOptions}。
   * 預設：基準 640、階梯 `[960, 1280, 0]`、5 幀無結果升級、開啟候選放大、放大級 ×3（點陣模式不開）。
   */
  readonly decodeScale?: DecodeScaleOptions
  /**
   * 連續幾幀解出相同值才發 `decoded`，預設 `2`。設 `0` 關閉（解出就發）。
   * 用來過濾單幀誤判（特別是 1D 條碼）；中間過程會發 `candidate`。
   */
  readonly debounceFrames?: number
  /**
   * 同一個值發出 `decoded` 後，要**離開畫面**多久才可再發，預設 `1500` 毫秒。
   * 碼一直留在框內只會發**一次**（不會每 1.5 秒重發）——「掃到 → 送出 → 拿開」的流程不會重複送單；
   * 拿開超過 1.5 秒再放回來才會再發。設 `0` 關閉（每個確認幀都發，App 自己去重）。
   */
  readonly rescanDelayMs?: number
  /** 解碼幀率上限，預設 `15`。相機本身的幀率不受影響（預覽仍是 30/60fps）。 */
  readonly targetFps?: number
  /**
   * 多碼模式，預設 `false`：**畫面裡有多個碼時只回報離掃描框中心最近的一個**，
   * `decoded` 事件永遠只有一個結果，開發者只要讀 `result.text`，座標可以完全不理。
   * 使用者自然會學到「把要掃的碼對進框中間」。
   *
   * `true`：每幀可能發多個 `decoded`（每個碼一個事件），用 `frameId` 分組；
   * 這時座標才有意義（要告訴使用者哪個是哪個）。
   */
  readonly multi?: boolean
  /** 是否每秒發 `stats` 事件，預設 `false`。 */
  readonly emitStats?: boolean
  /**
   * 點陣式（DPM：PCB 鑽孔、雷射點刻）條碼加強。每個模組是圓點而非實心方格時，
   * zxing 會「定位得到但解不出」；開啟後每幀多做一次形態學膨脹再解碼（約 +5–10 ms）。
   *
   * 預設 `'auto'`：`formats` 含 `data_matrix` 時開啟。實測 PCB 金面鑽孔 DM：關閉 0/3 解出，開啟 3/3。
   *
   * **混掃注意**：`formats` 同時有 QR / 1D 與 `data_matrix` 時，每幀時間分給兩套流程，兩邊都比單一格式差
   * （實測 DM 影片 69 → 54 幀、QR 照片 11 → 8 張）。場景固定就只給一種，或用 `updateOptions({ formats })` 熱切換。
   */
  readonly dotted?: boolean | 'auto'
  /**
   * 送給解碼器的灰階怎麼算，預設 `'auto'`。**只對 wasm 後端有效**（BarcodeDetector 不開放這一層）。
   *
   * - `'luminance'`：BT.601 亮度（一般做法）。
   * - `'max'`：`max(R, G, B)`。**黑墨印在彩色底**（青色 / 黃色標籤、彩色照明）時對比遠好於亮度；
   *   但**彩色墨印在白底**時會讓墨消失。
   * - `'auto'`：沒結果時逐幀交替兩種，解出就鎖定該模式（連續 6 幀沒結果才放掉）。每幀仍只解一次，不增加成本。
   *
   * 實測青色標籤上的 QR（黃色照明）：亮度把 QR 的靜區判成黑，12 MP 原圖都解不出；`max` 才解得出。
   */
  readonly colorMode?: ColorMode
  /**
   * 原尺寸 / 放大的幀先做 3×3 平滑再解碼，預設 `true`。**只對 wasm 後端有效**；只有 `data_matrix` 時不做（點陣流程不變）。
   *
   * 為什麼：拍螢幕（或高解析度的網點印刷）時，相機靠近就會把螢幕像素之間的縫隙拍成一層細網格，比 QR 模組還細，
   * zxing 的二值化會把每個模組切碎。縮小的幀本身就有區域平均、不需要；所以只在縮放比 ≥ 0.9 的幀做。
   * 實測 iPad 近拍螢幕影片（QR 6 px/模組）：命中 52 → 131 / 188 幀、首次確認 2.8 s → 1.7 s；
   * 一般印刷小碼（2.5 px/模組）合成測試沒有退步。
   */
  readonly lowPass?: boolean
}

/** 見 {@link ScannerOptions.colorMode}。 */
export type ColorMode = 'auto' | 'luminance' | 'max'

/**
 * 套用預設值後的設定，`scanner.options` 回傳的是這個。
 * `camera.stream` / `camera.deviceId` 等本來就沒預設值的欄位維持 optional。
 */
export type ResolvedScannerOptions = Required<Omit<ScannerOptions, 'camera' | 'wasm' | 'decodeScale'>> & {
  readonly decodeScale: Required<DecodeScaleOptions>
  readonly camera: Required<
    Pick<CameraOptions, 'facingMode' | 'idealWidth' | 'idealHeight' | 'preferMainCamera'>
  > &
    Pick<CameraOptions, 'deviceId' | 'stream'>
  readonly wasm: WasmOptions
}

/** `updateOptions()` 允許的欄位。 */
export type HotUpdatableOptions = Pick<
  ScannerOptions,
  'formats' | 'roi' | 'targetFps' | 'debounceFrames' | 'rescanDelayMs' | 'multi' | 'decodeScale' | 'dotted' | 'colorMode' | 'lowPass'
>
