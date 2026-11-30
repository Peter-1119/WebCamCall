import type { Rect } from '../types'
import { quadCenter } from '../geometry'
import type { DecodedSymbol } from './port'

export interface DebounceOptions {
  /** 連續幾幀才確認；`0` = 立即。 */
  readonly debounceFrames: number
  /**
   * 同值發出後，要**離開畫面**多久才可再發；`0` = 關閉（每次確認都發）。
   * 碼一直留在框內只會發一次——工廠「掃到 → 送出 → 拿開」的流程不會重複送單。
   */
  readonly rescanDelayMs: number
}

export interface DebounceOutput {
  readonly decoded: readonly DecodedSymbol[]
  readonly pending: ReadonlyArray<{
    readonly symbol: DecodedSymbol
    readonly progress: { readonly seen: number; readonly required: number }
  }>
}

/**
 * 逐值 debounce（純邏輯）。
 *
 * - 每個 `text` 各自計數，某幀沒出現就歸零（「連續」的定義）——但只在**這一幀看得到的範圍**（`region`）內才算沒出現：
 *   候選放大幀只裁了另一個碼的周圍，裁切外的碼不是「消失」，是「沒看」（multi 模式下會交替出現整幀與放大幀）
 * - 達到 `debounceFrames` 幀 → 進 `decoded`；未達 → 進 `pending`（會變成 candidate 事件）
 * - 發出後同值靜默，直到它**離開畫面** ≥ `rescanDelayMs`（每看到一次就延後）；
 *   靜默期間連 pending 都不發，避免 UI 在已鎖定的碼上一直閃
 * - 多碼時每個值獨立，互不影響
 */
export function createDebouncer(options: DebounceOptions, now: () => number = () => performance.now()) {
  let opts = options
  const seen = new Map<string, number>()
  /** 每個值上次出現的位置（中心，影像座標），判斷它在不在這一幀看得到的範圍內。 */
  const where = new Map<string, { x: number; y: number }>()
  /** 已發出的值 → 最後一次在畫面裡看到的時間。 */
  const lastSeen = new Map<string, number>()
  /** 上一次 process 的時間（holdAbsent 用來把「沒看到」的時間扣回去）。 */
  let lastT: number | null = null

  function prune(t: number) {
    if (lastSeen.size < 200) return
    for (const [k, at] of lastSeen) if (t - at > opts.rescanDelayMs) lastSeen.delete(k)
  }

  return {
    /**
     * @param region 這一幀實際解碼的範圍（影像座標）；不給 = 整幀都看了。
     * @param holdAbsent 這一幀是「探索幀」（multi 模式在找別的碼，換了尺度 / 灰階）：已發出但這一幀沒看到的值，
     *   不算「離開畫面」的時間——否則探索期間看不到它超過 rescanDelayMs，下次看到就會被當成離開又回來、重複發出。
     */
    process(symbols: readonly DecodedSymbol[], region?: Rect, holdAbsent = false): DebounceOutput {
      const t = now()
      const dt = lastT === null ? 0 : t - lastT
      lastT = t
      const required = Math.max(1, opts.debounceFrames)
      const decoded: DecodedSymbol[] = []
      const pending: Array<{ symbol: DecodedSymbol; progress: { seen: number; required: number } }> = []
      const present = new Set<string>()

      for (const s of symbols) {
        if (present.has(s.text)) continue // 同幀同值只算一次
        present.add(s.text)
        where.set(s.text, quadCenter(s.quad))

        const count = (seen.get(s.text) ?? 0) + 1
        seen.set(s.text, count)

        const last = lastSeen.get(s.text)
        if (last !== undefined && opts.rescanDelayMs > 0 && t - last < opts.rescanDelayMs) {
          lastSeen.set(s.text, t) // 還在畫面裡：持續延後
          continue
        }

        if (count >= required) {
          decoded.push(s)
          if (opts.rescanDelayMs > 0) lastSeen.set(s.text, t)
        } else {
          pending.push({ symbol: s, progress: { seen: count, required } })
        }
      }

      const inRegion = (k: string) => {
        if (!region) return true
        const c = where.get(k)
        return !c || (c.x >= region.x && c.x <= region.x + region.width && c.y >= region.y && c.y <= region.y + region.height)
      }
      for (const k of seen.keys()) if (!present.has(k) && inRegion(k)) {
        seen.delete(k)
        where.delete(k)
      }
      if (holdAbsent && dt > 0) for (const [k, at] of lastSeen) if (!present.has(k)) lastSeen.set(k, at + dt)
      prune(t)
      return { decoded, pending }
    },

    /**
     * 這個值是否已經確認（已發 decoded，或連續次數已達門檻）。multi 模式用來判斷「可以不再顧著它、去找別的碼」。
     */
    isSettled(text: string): boolean {
      return lastSeen.has(text) || (seen.get(text) ?? 0) >= Math.max(1, opts.debounceFrames)
    },

    update(next: DebounceOptions) {
      opts = next
    },

    reset() {
      seen.clear()
      where.clear()
      lastSeen.clear()
      lastT = null
    },
  }
}

export type Debouncer = ReturnType<typeof createDebouncer>
