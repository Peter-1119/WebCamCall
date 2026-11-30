# 設計摘要：`createFrameScanner()` —— 給「相機由 App 自己管」的逐幀掃描器

> 狀態：**已實作**（2026-11-30，core 0.4.0）。驗收結果見 §8。
> 起因：KnobRecognize 專案的整合審查（審查文件只留在本機，不進 repo）。

## 1. 問題

目前 core 有兩個入口，中間缺一塊：

| 入口 | 誰管相機 / 排程 | 跨幀狀態 | 0.3.0 的即時強化 |
|---|---|---|---|
| `createScanner(video)` | **core**（getUserMedia、rVFC、ROI、debounce） | ✓ | ✓ 全部 |
| `createDecoder()` | App，一次一張圖 | ✗ 每次從頭搜尋 | △ 只有灰階雙試；沒有放大級、候選放大 ×3、lowPass |
| **缺：** | App 管相機與排程，core 只負責「這一幀怎麼解」 | ✓ | ✓ |

App 已經自己開相機、同一個 `<video>` 還要餵給別的管線（旋鈕辨識）、需要在影片暫停（定格）時繼續解同一幀 ——
`createScanner` 用不了（它要自己開相機、靠 rVFC 驅動，暫停的影片不會觸發 rVFC），只好拿單張解碼的 `createDecoder`
當逐幀解碼器，結果錯過了 0.3.0 大部分的強化，還得自己輪換輸入尺寸（反而讓結果更不穩）。

## 2. 提案 API

```ts
const fs = await createFrameScanner({
  formats: QR_FORMATS,
  multi: true,
  wasm: { wasmUrl },
  // 以下都可省略，預設與 createScanner 相同
  roi: { x: 0, y: 0, width: 1, height: 1 }, // 比例；null = 整幀
  debounceFrames: 2,
  rescanDelayMs: 1500,
  decodeScale: {}, colorMode: 'auto', lowPass: true, dotted: 'auto',
})

const r = await fs.scan(videoEl)          // 或 canvas / ImageBitmap / OffscreenCanvas
if (r.kind === 'scanned') {
  r.results     // 這一幀解出的碼（未經 debounce，座標 = 來源影像座標）
  r.decoded     // 通過 debounce 的碼（與 createScanner 的 'decoded' 事件相同語意）
  r.candidates  // 找到位置但解不出 / debounce 進度（與 'candidate' 事件相同）
  r.decodeMs    // Worker 內耗時
}
// r.kind === 'skipped'：reason 'busy'（上一次還沒結束）| 'no-frame'（影片還沒尺寸）| 'disposed'

fs.updateOptions({ roi, formats, ... })   // 與 Scanner.updateOptions 同一組可熱更新欄位
fs.reset()                                // 清掉跨幀狀態（換場景、重新掃描時）
await fs.dispose()                        // 可重入；進行中的 scan() resolve 成 { kind: 'skipped', reason: 'disposed' }
```

### 型別

```ts
type FrameScannerOptions = Pick<ScannerOptions,
  'formats' | 'backend' | 'wasm' | 'multi' | 'roi' | 'decodeScale' | 'debounceFrames' | 'rescanDelayMs' | 'dotted' | 'colorMode' | 'lowPass'>

type FrameScanResult =
  | { readonly kind: 'scanned'; readonly frameId: number; readonly imageSize: Size
      readonly results: readonly DecodedResult[]; readonly decoded: readonly DecodedResult[]
      readonly candidates: readonly Candidate[]; readonly decodeMs: number }
  | { readonly kind: 'skipped'; readonly reason: 'busy' | 'no-frame' | 'disposed' }
```

- **拉（pull）模式**，不發事件、不自己排程：App 決定什麼時候送幀（rAF、rVFC、setTimeout 都可以，定格時也可以）。
- **背壓**：同一時間只能有一個 `scan()`；重疊呼叫立刻回 `skipped: 'busy'`（不排隊、不 reject）。
- **不 reject**：單幀錯誤回 `scanned` + 空結果；Worker 真的掛掉時 reject `decoder-crashed`（之後要重建）。
- 座標一律是**來源影像座標**（`video.videoWidth` 空間），沿用 `toElementSpace()` 換到畫面。
- 符合硬性規則：零文案、字串字面量 discriminated union、State / Event / Error 不混用。

## 3. 實作方式：把 `createScanner` 的每幀流程抽出來共用

```
現在：scanner.ts onFrame()  ← 階梯、灰階輪替、lowPass、混掃分流、點陣處理、debounce 全寫在裡面
之後：
  decoder/frame-pipeline.ts   createFramePipeline(port, opts) → { process(source, timestamp) , reset, update }
  scanner.ts                  相機 + FrameSource（rVFC）+ pipeline + 事件
  frame-scanner.ts            pipeline + 背壓 + 拉模式結果
```

- **只有一份每幀邏輯**：`createScanner` 與 `createFrameScanner` 行為保證一致；sim-qr / sim-live 只要鏡射 pipeline。
- `createScanner` 對外行為不變（重構），用現有 321 個測試 + sim-qr / sim-live 回歸確認逐幀結果相同。
- 定格（同一幀重複送）：pipeline 的狀態照常推進——階梯升級、灰階輪替、候選放大會在同一張畫面上**輪流換方法**，
  這正是 `createDecoder` 做不到的。

## 4. 順帶修正

| 項目 | 改法 |
|---|---|
| `Decoder.decode()` 文件說「不會 reject」，但 dispose 時進行中的 decode 會 reject `decoder-crashed` | 改成 resolve 空陣列（符合文件）；`dispose()` 等進行中的 decode 結束 |
| `DecoderOptions` 不能設 `colorMode` | 開放 `colorMode`（`createDecoder` 內部本來就有用） |

## 5. 取捨

| 選項 | 優點 | 缺點 | 結論 |
|---|---|---|---|
| A. 新增 `createFrameScanner`（本提案） | 不動既有 API；App 掌控排程與相機；狀態與 createScanner 一致 | 多一個公開 API 要維護 | **採用** |
| B. 讓 `createScanner` 支援「外部驅動」模式 | API 數量不變 | Scanner 的狀態機（requesting-permission / starting…）對外部驅動沒意義，語意混亂 | 不採用 |
| C. 只匯出零件（ScaleController + ColorCycler + port），文件教 App 自己組 | 不用寫新程式 | App 要自己鏡射 onFrame（易錯、0.3.x 每次改流程 App 就落後） | 不採用（零件仍保持匯出） |

## 6. 版本與相容性

- core **0.4.0**（新增公開 API）。`createScanner` / `createDecoder` 既有用法不用改。
- vue / ui 不受影響（可另外提供 `useFrameScanner()`，不在這次範圍）。

## 7. 驗收

1. 重構後 `createScanner` 逐幀結果與重構前相同（321 測試 + sim-qr 全部素材 + sim-live 5 起始幀）。
2. `createFrameScanner` 單元測試：背壓 `busy`、`no-frame`、`dispose` 中途、`reset`、`updateOptions(roi)`、同一幀重複送時狀態推進。
3. Chrome 逐幀驗證（不靠 rVFC）：`Speed_knob_7.png` 與 `pics/set4` 影片，`createFrameScanner` vs `createDecoder`（KnobRecognize 現行做法）。
4. `pnpm build && pnpm typecheck`、TSDoc、GUIDE 新章節。

## 8. 驗收結果（2026-11-30）

1. 重構：`createScanner` 的每幀邏輯原封搬到 `frame-pipeline.ts`，scanner 只剩生命週期與事件；既有 321 個測試全過
   （唯一修改是 `scanner.test.ts` 的 grabber mock 要保留模組其他 export）。
2. `frame-scanner.test.ts` 10 項（scanned / debounce / 座標、busy、no-frame、dispose 中途、reset 中途不推進狀態、
   同一幀重複送時階梯升級與灰階輪替、Worker 掛掉 reject、updateOptions(roi)、lowPass 只在縮放比 ≥ 0.9）；
   `decoder.test.ts` 4 項（dispose 中途回 []、未 dispose 時 crash 照樣 reject、colorMode、不 close 呼叫端的 bitmap）。共 335 項全過。
3. 桌機 Chrome 逐幀（真 Worker，不靠 rVFC；「同一碼累積 2 次即鎖定」）：

| 做法 | 靜態 `Speed_knob_7`（= 定格） | iPad 近拍影片 12.5 s | 每次耗時 p50 |
|---|---|---|---|
| `createDecoder`，App 輪換 [1280,1920,0]、400 ms（KnobRecognize 現行） | 3.0 s 兩張 | 只鎖定 1 張 | 175 ms |
| `createDecoder`，固定 1920、150 ms | 只鎖定 1 張 | 只鎖定 1 張 | 172 ms |
| `createDecoder`，輪換、150 ms | 1.8 s 兩張 | 5.0 s 兩張 | — |
| **`createFrameScanner`，50 ms** | **0.9 s 兩張** | **1.6 s 兩張**（123 次讀到 76 次） | **28 ms** |

   另：先前給 KnobRecognize 的「固定輸入尺寸」短期建議實測更差（門檻邊緣的碼需要換尺度），已在整合回覆中撤回。
