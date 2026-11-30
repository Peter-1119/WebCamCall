import { describe, expect, it } from 'vitest'
import { rectToQuad } from '../geometry'
import { createDebouncer } from './debounce'
import type { DecodedSymbol } from './port'

const sym = (text: string): DecodedSymbol => ({
  text,
  format: 'qr_code',
  quad: rectToQuad({ x: 0, y: 0, width: 10, height: 10 }),
  rawBytes: null,
})

function clock() {
  let t = 0
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

describe('debounce', () => {
  it('debounceFrames: 0 emits immediately', () => {
    const d = createDebouncer({ debounceFrames: 0, rescanDelayMs: 0 }, clock().now)
    const out = d.process([sym('A')])
    expect(out.decoded.map((s) => s.text)).toEqual(['A'])
    expect(out.pending).toEqual([])
  })

  it('requires N consecutive frames and reports progress in between', () => {
    const d = createDebouncer({ debounceFrames: 3, rescanDelayMs: 0 }, clock().now)
    expect(d.process([sym('A')]).pending[0]?.progress).toEqual({ seen: 1, required: 3 })
    expect(d.process([sym('A')]).pending[0]?.progress).toEqual({ seen: 2, required: 3 })
    const third = d.process([sym('A')])
    expect(third.decoded).toHaveLength(1)
    expect(third.pending).toHaveLength(0)
  })

  it('region：裁切外的碼不算「消失」（multi 的放大幀只看另一個碼的周圍）', () => {
    const d = createDebouncer({ debounceFrames: 2, rescanDelayMs: 0 }, clock().now)
    d.process([sym('A')]) // A 在 (5, 5)
    d.process([], { x: 500, y: 500, width: 100, height: 100 }) // 只看了別處
    expect(d.process([sym('A')]).decoded.map((s) => s.text)).toEqual(['A']) // 計數沒被清掉 → 第 2 次就確認
  })

  it('region：裁切內沒看到才算消失', () => {
    const d = createDebouncer({ debounceFrames: 2, rescanDelayMs: 0 }, clock().now)
    d.process([sym('A')])
    d.process([], { x: 0, y: 0, width: 100, height: 100 }) // 看了 A 的位置、沒看到
    expect(d.process([sym('A')]).pending[0]?.progress.seen).toBe(1)
  })

  it('holdAbsent：探索幀看不到的時間不算「離開畫面」，回來時不會重複發出', () => {
    const c = clock()
    const d = createDebouncer({ debounceFrames: 1, rescanDelayMs: 1500 }, c.now)
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
    for (let i = 0; i < 30; i++) {
      c.advance(100)
      d.process([], undefined, true) // 探索中，A 不在這一幀（3 秒）
    }
    c.advance(100)
    expect(d.process([sym('A')]).decoded).toHaveLength(0) // 沒有重複發
  })

  it('不是探索幀時，離開超過 rescanDelayMs 照常可以再發', () => {
    const c = clock()
    const d = createDebouncer({ debounceFrames: 1, rescanDelayMs: 1500 }, c.now)
    d.process([sym('A')])
    c.advance(2000)
    d.process([])
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
  })

  it('a missing frame resets the counter', () => {
    const d = createDebouncer({ debounceFrames: 2, rescanDelayMs: 0 }, clock().now)
    d.process([sym('A')])
    d.process([]) // 沒看到
    expect(d.process([sym('A')]).pending[0]?.progress.seen).toBe(1)
  })

  it('rescanDelay: a value that stays in view is emitted once, no matter how long', () => {
    const c = clock()
    const d = createDebouncer({ debounceFrames: 1, rescanDelayMs: 1000 }, c.now)
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
    for (let i = 0; i < 100; i++) {
      c.advance(66)
      const out = d.process([sym('A')])
      expect(out.decoded).toHaveLength(0)
      expect(out.pending).toHaveLength(0)
    }
  })

  it('rescanDelay: re-emits only after the value has been out of view for the delay', () => {
    const c = clock()
    const d = createDebouncer({ debounceFrames: 1, rescanDelayMs: 1000 }, c.now)
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
    c.advance(500)
    d.process([]) // 拿開
    c.advance(400)
    expect(d.process([sym('A')]).decoded).toHaveLength(0) // 才離開 900ms，還不行
    c.advance(200)
    d.process([])
    c.advance(900)
    expect(d.process([sym('A')]).decoded).toHaveLength(1) // 離開超過 1000ms → 再發
  })

  it('rescanDelay 0 emits on every confirmed frame', () => {
    const d = createDebouncer({ debounceFrames: 1, rescanDelayMs: 0 }, clock().now)
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
  })

  it('tracks multiple values independently', () => {
    const d = createDebouncer({ debounceFrames: 2, rescanDelayMs: 0 }, clock().now)
    d.process([sym('A')])
    const out = d.process([sym('A'), sym('B')])
    expect(out.decoded.map((s) => s.text)).toEqual(['A'])
    expect(out.pending.map((p) => p.symbol.text)).toEqual(['B'])
  })

  it('counts a value once per frame even if it appears twice', () => {
    const d = createDebouncer({ debounceFrames: 2, rescanDelayMs: 0 }, clock().now)
    const out = d.process([sym('A'), sym('A')])
    expect(out.pending).toHaveLength(1)
    expect(out.pending[0]?.progress.seen).toBe(1)
  })

  it('update() applies new options to subsequent frames', () => {
    const d = createDebouncer({ debounceFrames: 5, rescanDelayMs: 0 }, clock().now)
    d.update({ debounceFrames: 1, rescanDelayMs: 0 })
    expect(d.process([sym('A')]).decoded).toHaveLength(1)
  })
})
