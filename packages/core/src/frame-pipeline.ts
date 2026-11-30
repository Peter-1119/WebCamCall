import { createFrameGrabber, frameSourceSize } from './camera/frame-grabber'
import type { FrameInput } from './camera/frame-grabber'
import { createScaleController } from './camera/scale-controller'
import type { FramePlan, ScaleController } from './camera/scale-controller'
import { createColorCycler } from './decoder/color'
import type { GrayMode } from './decoder/color'
import { createDebouncer } from './decoder/debounce'
import { createDottedCycler, kernelFromSymbolWidth } from './decoder/morphology'
import type { DottedVariant } from './decoder/morphology'
import type { DecodedSymbol, DecodeOutput, DecoderPort, DecodeRequest } from './decoder/port'
import { pickClosest, quadBounds } from './geometry'
import type { Quad, ResolvedScannerOptions, Size } from './types'

/**
 * 每幀流程（`createScanner` 與 `createFrameScanner` 共用，**只有這一份**）：
 * 階梯 / 放大級 / 候選放大（ScaleController）→ 抓幀 → 灰階輪替 + lowPass → 點陣處理 → 解碼 →
 * 回饋給各輪替器 → 單碼挑最近 → debounce。
 *
 * scripts/sim-qr.mjs、scripts/sim-live.mjs 鏡射這裡的策略；改這裡要同步改它們。
 */

/** lowPass 只在縮放比 ≥ 這個值的幀做：縮小時的區域平均本身就是低通，再平滑會傷到小碼（2.5 px/模組 30 → 24/30）。 */
const LOWPASS_MIN_SCALE = 0.9
/**
 * multi 模式找到新的碼之後，最多再「探索」幾幀（整幀換尺度 / 灰階找別的碼）。找到新的碼就重新計時；
 * 超過就回到「鎖在有效設定」的一般行為。≈ 兩輪階梯（15 fps 約 2.7 s）。
 */
const MULTI_EXPLORE_FRAMES = 40
/** 混掃（QR / 1D + DM）時放大級只停幾幀：放大幀不跑點陣處理，停滿 5 幀會讓 DM 影片命中 52 → 42。 */
const MIXED_UP_DWELL_FRAMES = 2
/** 點陣模式：找到位置後，追蹤裁切連續幾幀沒解出才放掉。 */
const DOTTED_TRACK_FRAMES = 10
/** 點密度定位一幀最多給幾個候選。 */
const DOTTED_LOCATE_K = 3
/** 點密度定位假設的符號邊長（原始影像 px）：22 模組 × 3 px，遠拍的量級。 */
const DOTTED_SYMBOL_PX = 66
/** 裁切幀多變體嘗試的預算（毫秒）。160² 的裁切一個變體 < 5 ms。 */
const DOTTED_CROP_BUDGET_MS = 40
/** 整幀的縮放比至少這麼大，點密度候選才直接在 Worker 內裁切解碼（模組 ≥ ~2.3 px）。 */
const DOTTED_INPLACE_MIN_SCALE = 0.75

/**
 * 裁切幀（zoom / track）要試的變體：帽濾波去背景 + 膨脹，核依預期符號寬度挑（沒有就假設遠拍小碼）。
 * 影片實測（PCB 遠拍、模組 3 px）：oracle 裁切上帽濾波 4% → 20%，核 3 / 5 佔全部命中。
 */
function cropVariants(symbolWidth?: number): DottedVariant[] {
  const k = symbolWidth !== undefined ? kernelFromSymbolWidth(symbolWidth) : 3
  const kernels = [...new Set([k, Math.min(17, k + 2), Math.max(3, k - 2)])]
  const out: DottedVariant[] = []
  for (const kernel of kernels) for (const polarity of ['dark', 'light'] as const) out.push({ kernel, polarity, hat: kernel })
  return out
}

/** 這次的點陣命中是不是來自整幀送出的那個變體（而不是 aux / 就地候選裁切）。 */
export function isWholeFrameHit(out: { readonly dottedHit?: boolean; readonly dottedVariant?: DottedVariant; readonly fromAux?: boolean }, sent: DottedVariant): boolean {
  const v = out.dottedVariant
  return !!out.dottedHit && !out.fromAux && v !== undefined && v.kernel === sent.kernel && v.polarity === sent.polarity && (v.hat ?? 0) === (sent.hat ?? 0)
}

/** pipeline 用到的設定（ResolvedScannerOptions 的子集）。 */
export type PipelineOptions = Pick<
  ResolvedScannerOptions,
  'formats' | 'multi' | 'roi' | 'decodeScale' | 'dotted' | 'colorMode' | 'lowPass' | 'debounceFrames' | 'rescanDelayMs'
>

/** 一幀處理完的結果（座標都是來源影像座標）。 */
export interface PipelineFrame {
  readonly frameId: number
  readonly imageSize: Size
  readonly timestamp: number
  readonly plan: FramePlan
  /** 這一幀解出的碼（單碼模式已挑最近的一個；未經 debounce）。 */
  readonly results: readonly DecodedSymbol[]
  /** 找到位置但解不出（單碼模式已挑最近的一個）。 */
  readonly located: readonly Quad<'image'>[]
  /** 通過 debounce 的碼。 */
  readonly decoded: readonly DecodedSymbol[]
  /** debounce 進度（還沒確認的碼）。 */
  readonly pending: ReadonlyArray<{ readonly symbol: DecodedSymbol; readonly progress: { readonly seen: number; readonly required: number } }>
  readonly decodeMs: number
}

export function createFramePipeline(getOpts: () => PipelineOptions) {
  const grabber = createFrameGrabber()
  const o0 = getOpts()
  const debouncer = createDebouncer({ debounceFrames: o0.debounceFrames, rescanDelayMs: o0.rescanDelayMs })
  const dottedEnabled = () => {
    const o = getOpts()
    return o.dotted === 'auto' ? o.formats.includes('data_matrix') : o.dotted
  }
  /** formats 裡有 Data Matrix 以外的格式（混掃 QR / 1D + DM）。 */
  const hasNonDm = () => getOpts().formats.some((f) => f !== 'data_matrix')
  // 點陣模式才開追蹤（aux 裁切）；一般 QR / 1D 的每幀流程完全不變。
  // 點陣模式：不跳過重複級距（實測跳過「1280 = 全解析度」那一級會讓 DM 影片命中 70 → 51），
  // 點陣候選維持原尺寸（膨脹核依原尺寸調校）。
  // **混掃**（formats 也有 QR / 1D）時放大級照開、QR / 1D 的候選照樣放大——否則加了 data_matrix 就等於
  // 把 QR 的小碼 / 彩色標籤加強全部關掉（實測 QR 影片：0.4 s → 12 s 才確認）。純 DM 的流程不變。
  const makeScale = (): ScaleController => {
    const o = getOpts()
    if (!dottedEnabled()) return createScaleController(o.decodeScale, o.roi, { rezoomSameRect: o.multi })
    return createScaleController(hasNonDm() ? o.decodeScale : { ...o.decodeScale, upscale: 0 }, o.roi, {
      trackFrames: DOTTED_TRACK_FRAMES,
      zoomUpscale: false,
      skipSameWidth: false,
      upDwellFrames: MIXED_UP_DWELL_FRAMES,
      rezoomSameRect: o.multi,
    })
  }
  let scale = makeScale()
  const dottedCycler = createDottedCycler()
  const colorCycler = createColorCycler(() => getOpts().colorMode)
  /** 上一幀定位到的候選寬度（影像座標 px），用來估膨脹核；沒有就盲目輪替。 */
  let lastLocatedWidth: number | null = null
  /**
   * multi：上一幀解出了一部分、剩下的候選排了放大 → 這些放大幀的灰階要輪流換。
   * 整幀的灰階已經鎖在「解出第一個碼」的那一種，剩下的碼可能需要另一種（實測：兩張彩色 QR 一張只在亮度、一張只在 max 解得出）。
   */
  let leftoverZooms = 0
  let leftoverFlip = false
  /** multi：還剩幾幀可以探索（見 MULTI_EXPLORE_FRAMES）。 */
  let exploreLeft = 0

  /**
   * 處理一幀。來源還沒有畫面（0×0）回傳 `null`。
   * `isCurrent()` 在解碼結束後檢查：回傳 false（例如期間被 stop / reset）就丟掉結果、**不更新任何狀態**。
   * 解碼器錯誤（`decoder-crashed` 等）照原樣 throw，由呼叫端決定怎麼處理。
   */
  async function process(port: DecoderPort, src: FrameInput, timestamp: number, isCurrent: () => boolean = () => true): Promise<PipelineFrame | null> {
    const imageSize = frameSourceSize(src)
    if (imageSize.width === 0 || imageSize.height === 0) return null
    const opts = getOpts()
    const plan = scale.plan(imageSize)

    let dotted: DottedVariant | null = null
    let gray: GrayMode | null = null
    const dottedWasm = dottedEnabled() && port.backend === 'wasm'
    const frame = await grabber.grab(src, plan.crop, plan.targetWidth, timestamp, dottedWasm ? plan.aux?.crop : undefined)
    const frameId = frame.frameId
    // 點陣式加強（只在 dotted 模式、wasm 後端）：
    // - 追蹤裁切（aux，原尺寸小圖）：解碼器先解它，一組帽濾波變體；命中就不解主幀
    // - 整幀：每幀一個膨脹變體（上一幀有定位框就用它的寬度估核，否則輪替）+ 沒結果時跑點密度定位
    // - 候選放大幀（zoom，原尺寸小圖）：一次試一組帽濾波變體，小圖便宜
    let request: DecodeRequest = { formats: opts.formats, multi: opts.multi, tryHarder: plan.level !== 'base' }
    if (port.backend === 'wasm') {
      // 候選放大幀沿用找到候選那一幀的灰階（候選常常只在 max 下才定位得到，換回亮度就解不出）
      if (plan.level === 'zoom' && leftoverZooms > 0) {
        // multi 的剩餘候選放大：在目前鎖定的灰階與另一種之間輪流
        const cur = colorCycler.current
        gray = opts.colorMode === 'auto' && leftoverFlip ? (cur === 'max' ? 'luminance' : 'max') : cur
      } else gray = plan.level === 'zoom' ? colorCycler.current : colorCycler.next()
      if (gray === 'max') request = { ...request, gray }
      // 原尺寸 / 放大的幀先平滑（拍螢幕的像素網格）；縮小的幀已經有區域平均。純 DM 不做（點陣流程不變）
      if (opts.lowPass && frame.scale >= LOWPASS_MIN_SCALE && !(dottedEnabled() && !hasNonDm())) request = { ...request, blur: true }
    }
    if (dottedWasm) {
      if (plan.aux) request = { ...request, aux: { variants: cropVariants(plan.aux.symbolWidth), maxMs: DOTTED_CROP_BUDGET_MS } }
      if (plan.targetWidth > plan.crop.width) {
        // 放大幀（混掃的放大級、QR / 1D 候選放大）：給 QR / 1D 用，不跑點陣變體與定位
        // （膨脹核依原尺寸調校，放大後的像素也會讓每個變體貴 ~9 倍）
        request = { ...request, tryHarder: true }
      } else if (plan.level === 'zoom') {
        request = { ...request, tryHarder: true, dotted: cropVariants(), maxMs: DOTTED_CROP_BUDGET_MS }
      } else {
        const hint = lastLocatedWidth !== null ? kernelFromSymbolWidth(lastLocatedWidth * frame.scale) : undefined
        dotted = dottedCycler.next(frame.bitmap.width, hint)
        // 解析度夠（≥ 0.75×原圖）就讓 Worker 直接在這張圖上裁候選再解，省掉下一幀；base 級太小，交下一幀裁原尺寸
        const inPlace = frame.scale >= DOTTED_INPLACE_MIN_SCALE ? { variants: cropVariants(), maxMs: DOTTED_CROP_BUDGET_MS } : undefined
        request = {
          ...request,
          dotted,
          locate: { k: DOTTED_LOCATE_K, window: Math.max(24, Math.round(DOTTED_SYMBOL_PX * frame.scale)), ...(inPlace ? { inPlace } : {}) },
        }
      }
    }
    const out: DecodeOutput = await port.decode(frame, request)
    if (!isCurrent()) return null

    const leftoverFrame = plan.level === 'zoom' && leftoverZooms > 0
    if (leftoverFrame) {
      leftoverZooms--
      // 這次沒解出 → 下一次剩餘候選放大換另一種灰階
      if (out.results.length === 0) leftoverFlip = !leftoverFlip
      // 解出了 → ScaleController 下一幀會繼續放大同一處（湊 debounce 的連續幀）：沿用這次有效的灰階，
      // 不要換回整幀鎖定的那一種（否則只在另一種灰階解得出的碼，連續第二幀就失敗）
      else leftoverZooms++ // 佇列裡多了一個「續放大」，它也算剩餘候選放大
    }
    // aux 命中是追蹤裁切（亮度）解出的，不代表這個灰階模式有效；剩餘候選放大幀用的是試探性的灰階，也不回報
    if (gray && !leftoverFrame) colorCycler.report(gray, out.results.length > 0 && !out.fromAux)
    if (dotted) {
      // 只有「整幀的這個變體」命中才記住（sticky）。aux / 就地候選裁切的命中用的是裁切變體（帶 hat），
      // 記到整幀輪替器上會把它鎖在一個根本沒被試過、或沒有命中的變體上（與 sim-live.mjs 一致）。
      if (isWholeFrameHit(out, dotted)) dottedCycler.report(dotted, true)
      else if (out.results.length === 0) dottedCycler.report(dotted, false)
    }

    // 單一模式：畫面裡有多個碼時只取離掃描框中心最近的一個，行為可預期，
    // 使用者會學到「把要掃的碼對進框中間」。多碼模式才全部回報。
    let results = out.results
    let locatedPairs = out.located.map((quad, i) => ({ quad, format: out.locatedFormats?.[i] ?? null }))
    if (!opts.multi) {
      const center = { x: plan.crop.x + plan.crop.width / 2, y: plan.crop.y + plan.crop.height / 2 }
      const r = pickClosest(results, (x) => x.quad, center)
      results = r ? [r] : []
      const l = pickClosest(locatedPairs, (x) => x.quad, center)
      locatedPairs = l ? [l] : []
    }
    const located = locatedPairs.map((x) => x.quad)

    // 點陣模式下只有 QR / 1D 候選放大；DM（或認不出格式的）候選原尺寸 + 點陣變體
    const upscaleFor = (f: (typeof locatedPairs)[number]['format']) => !dottedEnabled() || (f !== null && f !== 'data_matrix')
    // debounce 只在「這一幀看得到的範圍」判定消失：放大幀只看裁切，aux 命中只看追蹤裁切
    const region = out.fromAux && plan.aux ? plan.aux.crop : plan.crop
    // multi：這一幀有沒有「新」的碼（之前還沒確認的）→ 重新開始計時探索
    const newCode = opts.multi && results.some((r) => !debouncer.isSettled(r.text))
    const exploring = opts.multi && exploreLeft > 0
    const { decoded, pending } = debouncer.process(results, region, exploring)
    if (newCode) exploreLeft = MULTI_EXPLORE_FRAMES

    if (results.length > 0) {
      // multi：解出一部分、還有找到位置但解不出的 → 交給 ScaleController 排放大（否則會停在這一級、另一個碼永遠解不出）
      const leftover = opts.multi && !leftoverFrame ? locatedPairs.slice(0, 3).map((x) => ({ quad: x.quad, upscale: upscaleFor(x.format) })) : []
      // multi：解出的碼都已確認 → 不必再顧著它們，整幀繼續探索（灰階放掉鎖定、階梯照常升級）找別的碼。
      // 不管這一幀有沒有看到其他候選：另一個碼常常在「解得出第一個碼」的那一級連位置都找不到（實測：鎖在 960 / max
      // 之後每幀都只解出同一張、另一張連 located 都沒有）。還沒確認時先不動，否則只在某種灰階 / 尺度解得出的碼
      // 會隔幀出現、debounce 湊不滿。單碼模式不受影響。
      const keepSearching = opts.multi && exploreLeft > 0 && plan.level !== 'zoom' && results.every((r) => debouncer.isSettled(r.text))
      scale.report('decoded', imageSize, results[0]!.quad, undefined, out.auxMiss, undefined, leftover.length ? leftover : undefined, keepSearching)
      if (leftover.length && plan.level !== 'zoom') leftoverZooms = leftover.length
      if (keepSearching) colorCycler.release()
    } else if (locatedPairs.length > 0) {
      scale.report('located', imageSize, locatedPairs[0]!.quad, undefined, out.auxMiss, upscaleFor(locatedPairs[0]!.format))
    } else scale.report('none', imageSize, undefined, out.candidates, out.auxMiss)
    lastLocatedWidth = located.length > 0 ? quadBounds(located[0]!).width : results.length > 0 ? quadBounds(results[0]!.quad).width : null
    if (exploreLeft > 0 && plan.level !== 'zoom') exploreLeft--
    return { frameId, imageSize, timestamp, plan, results, located, decoded, pending, decodeMs: out.decodeMs }
  }

  return {
    process,
    /**
     * 設定改了之後呼叫（`prev` = 改之前的設定）：ROI / decodeScale / 點陣 / 混掃狀態變了就重建階梯，
     * colorMode 變了就重置輪替，debounce 參數直接套用。
     */
    optionsChanged(prev: PipelineOptions) {
      const next = getOpts()
      const dottedOf = (o: PipelineOptions) => (o.dotted === 'auto' ? o.formats.includes('data_matrix') : o.dotted)
      const mixedOf = (o: PipelineOptions) => o.formats.some((f) => f !== 'data_matrix')
      if (next.roi !== prev.roi || next.decodeScale !== prev.decodeScale || next.multi !== prev.multi || dottedOf(next) !== dottedOf(prev) || mixedOf(next) !== mixedOf(prev)) scale = makeScale()
      if (next.colorMode !== prev.colorMode) colorCycler.reset()
      debouncer.update({ debounceFrames: next.debounceFrames, rescanDelayMs: next.rescanDelayMs })
    },
    /** 清掉跨幀狀態：階梯位置、候選佇列、追蹤、灰階 / 點陣輪替、debounce。 */
    reset() {
      debouncer.reset()
      scale.reset()
      dottedCycler.reset()
      colorCycler.reset()
      lastLocatedWidth = null
      leftoverZooms = 0
      leftoverFlip = false
      exploreLeft = 0
    },
    /** 換鏡頭時：階梯、debounce、灰階輪替重來（點陣輪替保留，與 0.3.0 的 switchCamera 相同）。 */
    resetForNewCamera() {
      scale.reset()
      debouncer.reset()
      colorCycler.reset()
    },
    dispose() {
      grabber.dispose()
    },
  }
}

export type FramePipeline = ReturnType<typeof createFramePipeline>
