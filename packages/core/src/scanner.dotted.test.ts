import { describe, expect, it } from 'vitest'
import { isWholeFrameHit } from './scanner'

describe('isWholeFrameHit：只有整幀變體的命中才記到輪替器', () => {
  const sent = { kernel: 5, polarity: 'dark' as const }

  it('整幀變體命中', () => {
    expect(isWholeFrameHit({ dottedHit: true, dottedVariant: { kernel: 5, polarity: 'dark' } }, sent)).toBe(true)
  })
  it('aux 裁切命中（帶 hat 的裁切變體）不算', () => {
    expect(isWholeFrameHit({ dottedHit: true, fromAux: true, dottedVariant: { kernel: 3, polarity: 'dark', hat: 3 } }, sent)).toBe(false)
  })
  it('aux 命中且變體湊巧同核同極性，仍不算（整幀根本沒解）', () => {
    expect(isWholeFrameHit({ dottedHit: true, fromAux: true, dottedVariant: { kernel: 5, polarity: 'dark' } }, sent)).toBe(false)
  })
  it('就地候選裁切命中：原圖裁切（無變體）或帽濾波變體都不算', () => {
    expect(isWholeFrameHit({ dottedHit: true }, sent)).toBe(false)
    expect(isWholeFrameHit({ dottedHit: true, dottedVariant: { kernel: 5, polarity: 'dark', hat: 5 } }, sent)).toBe(false)
  })
  it('沒有點陣命中', () => {
    expect(isWholeFrameHit({ dottedHit: false }, sent)).toBe(false)
  })
})
