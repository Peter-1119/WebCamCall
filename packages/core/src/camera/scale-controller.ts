import { expandRect, quadBounds, roiToImageRect } from '../geometry'
import type { DecodeScaleOptions, Quad, Rect, Roi, Size } from '../types'

/** 每一幀要怎麼裁、縮到多寬。`targetWidth: 0` = 不縮。 */
export interface FramePlan {
  readonly crop: Rect
  readonly targetWidth: number
  /** `'base'` | 階梯索引 | `'zoom'`（候選放大裁切）| `'up'`（ROI 中央放大），給 stats / 除錯用。 */
  readonly level: 'base' | number | 'zoom' | 'up'
  /**
   * 追蹤中：上一次定位 / 解碼位置周圍的原尺寸小裁切，與主幀**同一幀**一起抓、解碼器先解它。
   * `symbolWidth` 是上次的符號寬度（原始影像 px），點陣模式用來挑膨脹核。
   */
  readonly aux?: { readonly crop: Rect; readonly symbolWidth: number }
}

export type DecodeOutcome = 'decoded' | 'located' | 'none'

/** 候選放大時 bbox 外擴的比例：quad 周圍多留 50%，讓 quiet zone 與定位圖案都在框內。 */
const ZOOM_PADDING = 0.5
/**
 * 放大級的來源區塊邊長下限（原始影像 px）。ROI 中央 1/factor 在寬而矮的 ROI 上太小
 * （0.8×0.4 的 ROI 在 1080 寬的幀上只剩 288×192），碼稍微偏離中心就被切掉；實測 8 張照片 5 張落在區外。
 */
const UP_MIN_SIDE = 400
/** 候選放大裁切放大後的寬度上限（px）。 */
const ZOOM_MAX_WIDTH = 1280
/** 候選佇列上限（點密度定位一幀最多給 3 個）。 */
const MAX_ZOOM_QUEUE = 3
/** 追蹤裁切的邊長下限（原始影像 px）：遠拍符號 ~70 px，160 留得住 ±45 px 的移動。 */
const TRACK_MIN_SIDE = 160
/** 追蹤裁切邊長 = 符號寬 × 這個倍數（至少 TRACK_MIN_SIDE）。 */
const TRACK_SIDE_FACTOR = 2.5

/**
 * decodeScale 三層策略的狀態機（純邏輯，無 DOM）。
 *
 * - 階梯 `[base, ...ladder]`，索引 0 是基準。
 * - 連續 `escalateAfterFrames` 幀無結果 → 往下一級，到底繞回 0。
 * - `decoded` → 清零計數，停在成功的那一級。
 * - `located`（找到位置解不出）且 `zoomToCandidate` → **下一幀**對 quad 周圍做全解析度裁切，
 *   只做一幀，之後回到原本的階梯。也計入 miss。
 * - `report('none', …, undefined, candidates)`：點密度定位給的候選區域排進佇列，之後幾幀逐一裁切（`'zoom'`）。
 *
 * **追蹤**（`trackFrames > 0` 時）：任何一次 `decoded` / `located` 都記住位置，之後每幀的 plan 多帶一個
 * `aux` 裁切（上次位置周圍、原尺寸），解碼器先解它、命中就不用解主幀；主幀照常走階梯（保留發現能力）。
 * aux 連續 `trackFrames` 幀沒解出就放掉。這是給點陣碼用的：一旦找到，後續每幀都能在小裁切上多試幾個變體。
 */
/** ScaleController 的模式差異（一般 / 點陣 / 混掃由 scanner.ts 的 makeScale 決定）。 */
export interface ScaleBehavior {
  /** > 0 開追蹤（aux 裁切），連續幾次 aux miss 才放掉。點陣模式用。預設 0。 */
  readonly trackFrames?: number
  /** `located` 候選預設要不要放大（`report` 可逐個覆寫）。點陣模式預設不放大。預設 true。 */
  readonly zoomUpscale?: boolean
  /** 跳過實際輸出寬度相同的級距。點陣模式關（DM 需要全解析度幀）。預設 true。 */
  readonly skipSameWidth?: boolean
  /**
   * 放大級停留幾幀沒結果才往下（預設 = escalateAfterFrames）。混掃時縮短：放大幀不跑點陣處理，
   * 停太久會吃掉 DM 的發現幀（實測停 5 幀 DM 影片 52 → 42）。
   */
  readonly upDwellFrames?: number
  /**
   * 放大幀解出後的續放大要不要**重用同一塊裁切**（multi 用：候選框常框住兩個碼，改裁成第一個碼周圍會兩個都丟）。
   * 預設 false = 以第一個結果重新裁（0.4.0 的行為；點陣 DM 實測重裁比較好）。
   */
  readonly rezoomSameRect?: boolean
}

/**
 * @param behavior 模式差異（見 {@link ScaleBehavior}）。**相容舊版**：傳數字等同 `{ trackFrames: n }`（0.2.x 的第三個參數）。
 */
export function createScaleController(options: Required<DecodeScaleOptions>, roi: Roi | null, behavior: ScaleBehavior | number = {}) {
  const b: ScaleBehavior = typeof behavior === 'number' ? { trackFrames: behavior } : behavior
  const { trackFrames = 0, zoomUpscale = true, skipSameWidth = true, upDwellFrames = options.escalateAfterFrames, rezoomSameRect = false } = b
  const factor = options.upscale >= 2 ? options.upscale : 0
  /** 階梯：基準 + 升級 + （有開）放大級。放大級在陣列裡用 -1 表示。 */
  const ladder = [options.base, ...options.ladder, ...(factor ? [-1] : [])]
  let index = 0
  let misses = 0
  /** 候選放大佇列；`up` = 這個候選要放大 `factor` 倍（QR / 1D 候選）還是原尺寸（點陣 DM 候選）。 */
  const zoomQueue: { rect: Rect; up: boolean }[] = []
  /** 上一個放大幀有沒有放大（解出後繼續放大同一處時沿用）。 */
  let lastZoomUp = false
  /** 上一個放大幀的裁切（解出後原樣再放大一次）。 */
  let lastZoomRect: Rect | null = null
  let track: { rect: Rect; symbolWidth: number; misses: number } | null = null
  /** 上一個 plan 是不是候選放大幀：放大幀的 `located` 不再排放大，否則會一直放大同一個解不出的候選。 */
  let lastWasZoom = false

  function plan(image: Size): FramePlan {
    const roiRect = roiToImageRect(roi, image)
    const aux = track ? { aux: { crop: track.rect, symbolWidth: track.symbolWidth } } : {}

    const next = zoomQueue.shift()
    lastWasZoom = next !== undefined
    if (next) {
      const zoom = next.rect
      lastZoomUp = next.up
      lastZoomRect = zoom
      const tw = next.up && factor ? Math.min(ZOOM_MAX_WIDTH, Math.round(zoom.width * factor)) : 0
      return { crop: zoom, targetWidth: tw > zoom.width ? tw : 0, level: 'zoom', ...aux }
    }

    const width = ladder[index] ?? 0
    if (width === -1) {
      // 放大級：ROI 中央 1/factor 的區塊放大 factor 倍（輸出大小 ≈ ROI）
      // ROI 中央 1/factor，但每邊至少 UP_MIN_SIDE（不超過 ROI）
      const w = Math.max(8, Math.min(roiRect.width, Math.max(UP_MIN_SIDE, Math.round(roiRect.width / factor))))
      const h = Math.max(8, Math.min(roiRect.height, Math.max(UP_MIN_SIDE, Math.round(roiRect.height / factor))))
      const crop = { x: Math.round(roiRect.x + (roiRect.width - w) / 2), y: Math.round(roiRect.y + (roiRect.height - h) / 2), width: w, height: h }
      return { crop, targetWidth: w * factor, level: 'up', ...aux }
    }
    // 不放大：目標寬度已經比裁切區寬就不縮
    const targetWidth = width > 0 && width < roiRect.width ? width : 0
    return { crop: roiRect, targetWidth, level: index === 0 ? 'base' : index, ...aux }
  }

  function setTrack(quad: Quad<'image'>, image: Size) {
    if (trackFrames <= 0) return
    const b = quadBounds(quad)
    const side = Math.max(TRACK_MIN_SIDE, Math.max(b.width, b.height) * TRACK_SIDE_FACTOR)
    const bounds = roiToImageRect(roi, image)
    const rect = clampSquare({ x: b.x + b.width / 2 - side / 2, y: b.y + b.height / 2 - side / 2, width: side, height: side }, bounds)
    track = { rect, symbolWidth: b.width, misses: 0 }
  }

  /**
   * @param candidates 點密度定位給的候選（整幀沒結果時）——一律原尺寸（點陣 DM 專用）
   * @param auxMiss 這幀有 aux 裁切但沒在裡面解出（追蹤 miss）
   * @param upscaleZoom `located` 的候選要不要放大；不給 = 建構時的 `zoomUpscale`。
   *   混掃（QR + DM）時由呼叫端依候選格式決定：QR / 1D 放大，DM 原尺寸（膨脹核依原尺寸調校）。
   * @param leftover `decoded` 時**還沒解出的候選**（multi 模式）：每個都排一次候選放大（各自決定放不放大）。
   *   不給的話，解出一個就停在這一級、不再看其他候選——multi 模式下另一個碼會永遠解不出來。
   * @param keepSearching `decoded` 但還要繼續找（multi：解出的碼都已確認、還有別的候選）：不停在這一級，照常累計 miss 往下升級。
   */
  function report(
    outcome: DecodeOutcome,
    image: Size,
    quad?: Quad<'image'>,
    candidates?: readonly Rect[],
    auxMiss = false,
    upscaleZoom = zoomUpscale,
    leftover?: readonly { readonly quad: Quad<'image'>; readonly upscale: boolean }[],
    keepSearching = false,
  ) {
    if (auxMiss && track && ++track.misses >= trackFrames) track = null
    if (outcome === 'decoded') {
      if (!keepSearching) misses = 0
      if (quad) {
        setTrack(quad, image)
        // 放大幀解出：下一幀繼續放大同一處。否則下一幀回到整幀（解不出）→ 再放大，命中變成隔幀出現，
        // debounce 要「連續」N 幀永遠湊不滿，只有放大才解得出的碼就永遠不會發 decoded。碼離開畫面就自然回到階梯。
        // multi（rezoomSameRect）：重用**剛才那塊**裁切——候選框常框住兩個碼，改裁成第一個碼的周圍會讓它反而解不出、
        // 另一個碼被切掉，兩個都湊不到連續幀（實測 debounce 2 時兩張都不發）。單碼 / 點陣維持以結果重裁（DM 實測較好）
        if (lastWasZoom && options.zoomToCandidate) pushZoom((rezoomSameRect ? lastZoomRect : null) ?? expandRect(quadBounds(quad), ZOOM_PADDING, roiToImageRect(roi, image)), lastZoomUp)
      }
      // multi：還有找到位置但解不出的候選 → 下一幀起逐一放大（放大幀自己的 leftover 不再排，避免卡死）
      if (leftover && options.zoomToCandidate && !lastWasZoom) for (const l of leftover) pushZoom(expandRect(quadBounds(l.quad), ZOOM_PADDING, roiToImageRect(roi, image)), l.upscale)
      if (!keepSearching) return
      // 繼續找：不清 miss、往下升級（下面共用的升級邏輯）
    }
    if (outcome === 'located' && quad) {
      // 放大幀自己回報的候選不再排放大：同一塊原尺寸裁切再解一次結果不會變，只會把掃描卡死在這個候選上
      // （實測：解不出的候選讓後續每一幀都是放大幀，階梯永遠升不上去、整幀再也不看）
      if (options.zoomToCandidate && !lastWasZoom) pushZoom(expandRect(quadBounds(quad), ZOOM_PADDING, roiToImageRect(roi, image)), upscaleZoom)
      setTrack(quad, image)
    }
    if (outcome === 'none' && candidates) for (const c of candidates) pushZoom(clampSquare(c, roiToImageRect(roi, image)), false)
    misses++
    const dwell = ladder[index] === -1 ? upDwellFrames : options.escalateAfterFrames
    if (ladder.length > 1 && misses >= dwell) {
      misses = 0
      // 跳過與目前「實際輸出寬度」相同的級距：1080 寬的幀上 1280 與 0（全解析度）是同一件事，
      // 不跳就會白跑一輪全解析度，放大級也晚 5 幀才輪到
      const roiWidth = roiToImageRect(roi, image).width
      const effective = (w: number) => (w === -1 ? -1 : w > 0 && w < roiWidth ? w : 0)
      const current = effective(ladder[index] ?? 0)
      let next = (index + 1) % ladder.length
      if (skipSameWidth) for (let k = 0; k < ladder.length - 1 && next !== 0 && effective(ladder[next] ?? 0) === current; k++) next = (next + 1) % ladder.length
      index = next
    }
  }

  function pushZoom(rect: Rect, up: boolean) {
    if (rect.width < 8 || rect.height < 8) return
    if (zoomQueue.length >= MAX_ZOOM_QUEUE) return
    zoomQueue.push({ rect, up })
  }

  return {
    plan,
    report,
    get level() {
      return index
    },
    /** 目前有沒有在追蹤（給 stats / 測試）。 */
    get tracking() {
      return track !== null
    },
    reset() {
      index = 0
      misses = 0
      zoomQueue.length = 0
      track = null
      lastWasZoom = false
      lastZoomUp = false
      lastZoomRect = null
    },
  }
}

/** 把矩形移進 bounds（保持大小；比 bounds 大就裁到 bounds）。 */
function clampSquare(rect: Rect, bounds: Rect): Rect {
  const width = Math.min(rect.width, bounds.width)
  const height = Math.min(rect.height, bounds.height)
  const x = Math.min(Math.max(rect.x, bounds.x), bounds.x + bounds.width - width)
  const y = Math.min(Math.max(rect.y, bounds.y), bounds.y + bounds.height - height)
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
}

export type ScaleController = ReturnType<typeof createScaleController>
