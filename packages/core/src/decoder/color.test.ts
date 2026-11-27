import { describe, expect, it } from 'vitest'
import type { ColorMode } from '../types'
import { createColorCycler } from './color'

describe('createColorCycler', () => {
  it('auto：沒結果時逐幀交替 luminance / max', () => {
    const c = createColorCycler(() => 'auto')
    const seq = Array.from({ length: 4 }, () => {
      const m = c.next()
      c.report(m, false)
      return m
    })
    expect(seq).toEqual(['luminance', 'max', 'luminance', 'max'])
  })

  it('auto：解出就鎖定該模式，連續 6 幀沒結果才放掉（debounce 才湊得到連續幀）', () => {
    const c = createColorCycler(() => 'auto')
    c.report(c.next(), false) // luminance
    const m = c.next() // max
    expect(m).toBe('max')
    c.report(m, true)
    for (let i = 0; i < 5; i++) {
      expect(c.next()).toBe('max')
      c.report('max', false)
    }
    expect(c.next()).toBe('max')
    c.report('max', false) // 第 6 次 miss → 放掉
    const after = [c.next(), c.next()]
    expect(after).toContain('luminance')
  })

  it('固定模式不輪替、不受 report 影響；熱切換即時生效', () => {
    let mode: ColorMode = 'luminance'
    const c = createColorCycler(() => mode)
    c.report('luminance', true)
    expect([c.next(), c.next()]).toEqual(['luminance', 'luminance'])
    mode = 'max'
    expect([c.next(), c.next()]).toEqual(['max', 'max'])
  })

  it('current：回傳上一次 next() 的模式、不推進輪替（候選放大幀用）', () => {
    const c = createColorCycler(() => 'auto')
    expect(c.next()).toBe('luminance')
    expect(c.next()).toBe('max')
    expect(c.current).toBe('max')
    expect(c.current).toBe('max')
    expect(c.next()).toBe('luminance')
  })

  it('reset 清掉鎖定', () => {
    const c = createColorCycler(() => 'auto')
    c.report('max', true)
    expect(c.next()).toBe('max')
    c.reset()
    expect(c.next()).toBe('luminance')
  })
})
