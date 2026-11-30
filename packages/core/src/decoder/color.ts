import type { ColorMode } from '../types'

/** 送給 zxing 的灰階怎麼算。 */
export type GrayMode = 'luminance' | 'max'

/** sticky 的模式連續幾幀沒結果才放掉（與點陣輪替器相同，約 0.4 秒 @15fps）。 */
const STICKY_MISSES = 6

/**
 * 灰階模式輪替器（純邏輯）。
 *
 * 為什麼需要 `max`：BT.601 亮度對彩色底很不友善。實測青色標籤上的 QR 在黃色照明下，
 * QR 的「白」（青底，亮度 125）比外圍黃底（185）暗很多，局部二值化把 1 模組寬的靜區判成黑，
 * 定位圖案被破壞——12 MP 原圖都 0/8。`max(R,G,B)` 讓任何彩色底都亮、只有黑墨暗（見 docs/qr-small-research.md §5）。
 * 但彩色墨印在白底時 `max` 會讓墨消失，所以不能取代亮度，只能輪替。
 *
 * - `auto`：沒結果時逐幀交替 luminance / max；**解出就鎖定該模式**（sticky），連續 6 幀沒結果才放掉。
 *   鎖定是必要的：debounce 要「連續」N 幀，只在一種模式解得出的碼若一直交替就永遠湊不滿。
 * - `luminance` / `max`：固定。
 */
export function createColorCycler(mode: () => ColorMode) {
  let flip = false
  let sticky: GrayMode | null = null
  let misses = 0

  let last: GrayMode = 'luminance'
  return {
    /** 目前（上一次 next() 給出）的模式，不推進輪替。候選放大幀用：要跟「找到候選」那一幀同一種灰階。 */
    get current(): GrayMode {
      const m = mode()
      return m === 'auto' ? last : m
    },
    next(): GrayMode {
      const m = mode()
      if (m !== 'auto') return m
      if (sticky) return (last = sticky)
      flip = !flip
      return (last = flip ? 'luminance' : 'max')
    },
    report(used: GrayMode, decoded: boolean) {
      if (mode() !== 'auto') return
      if (decoded) {
        sticky = used
        misses = 0
      } else if (sticky && ++misses >= STICKY_MISSES) {
        sticky = null
        misses = 0
      }
    },
    /** 立刻放掉鎖定、回到輪替（multi：已解出的碼都確認了，但還有別的碼沒解出）。 */
    release() {
      sticky = null
      misses = 0
    },
    reset() {
      last = 'luminance'
      flip = false
      sticky = null
      misses = 0
    },
  }
}

export type ColorCycler = ReturnType<typeof createColorCycler>
