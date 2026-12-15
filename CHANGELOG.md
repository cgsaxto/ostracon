# 變更記錄

> **Language note**: Historical release notes below are preserved in Traditional Chinese. See [`README.md`](README.md) for the English project overview and current capabilities.

版本號遵循 [Semantic Versioning](https://semver.org/lang/zh-TW/)。

**這裡只記對使用者可見的變更。** 內部量測、重構與設計理由在 `docs/status.md`，
那份是逐刀的完整紀錄，不是給使用者讀的。

判斷「可見」的標準有三條，符合任一條就要記：
指令與旗標的行為、**產出的內容**（同一份 repo 會不會印出不同的答案）、
以及資料庫的相容性（既有索引還能不能用）。

---

## [Unreleased]

### 修正：`ostracon ui` 對協定相對的請求目標

- 以 `//` 開頭的請求目標現在一律回 **404**。先前它被送進
  `new URL(target, base)`，而在 URL 規格裡 `//` 之後是 **authority 不是路徑**：
  - `GET //` 讓解析拋 `TypeError: Invalid URL`，被外層 catch 翻成 **500**。
    使用者打錯路徑不是伺服器故障。
  - `GET //任何主機/api/summary.json` 更嚴重：authority 被靜默丟掉，剩下的
    pathname 恰好是真端點，於是一個**不是端點的路徑答出了 summary 的內容**。
- 「單一錯誤不終止 server」那條不變量原本就成立（0.1.4），這一刀不改它。
- 資產讀取不受影響：`readAsset` 本來就把路徑正規化後確認仍在 `dist/ui/app` 之內。

---

## [0.2.0] — 2026-09-19

**血緣不再由一張全域可變狀態表推進。** 這一版改的是走訪層的資料模型，所以
**既有的結構索引一律要從空資料庫重建**——這是 0.1.x 以來第一次。次版本號跳到
0.2.0 就是為了這件事：CLI 介面與旗標一個都沒變，但舊索引不能續接。

### 平行分支血緣改為 parent-aware

- path state 不再由一張全域可變 Map 按拓撲序推進；一般 commit 從自己的第一父繼承，
  merge 另存第一父到結果樹的稀疏事件。pip 原本 299 次、requests 30 次、Vue 6 次
  parent-state divergence 在新模型下均歸零。
- merge 同時保留 rename 新舊兩端時，匯入端會 fork 成新 lineage，避免同一 lineage
  在一棵樹佔兩個 path；相應 entity 的 birth 會記在 merge，而不是延後到第一次修改。
- `lineageIdAt`、已消失路徑 fallback 與 D→A 前身查詢改沿 commit ancestry／第一父
  event，不再用 `topo_order` 區間猜 DAG 存活。
- **README 的「平行分支上的血緣歸屬可能出錯」那條已知限制因此改寫。** 它原本說
  「這是刻意的取捨，不是待修的 bug」，而量測證明它在 pip 上發生 299 次；現在那一節
  記的是新模型與重建要求。

### 平行分支血緣健康狀態

- 非 merge commit 的 path state 與其 parent 發生矛盾時，現在會把 anomaly 持久保存；
  `why`、`hotspots`、`ostracised` 與工作台都會明示風險，不再只在第一次索引的
  `IndexGitReport` 留下一個之後會消失的數字。
- 工作台會以全站 health banner 區分「完整審核且未命中」、「命中平行分支風險」與
  「舊索引只能重建下限」三種狀態；後兩者都不再顯示 `output verified`。
- 新增最小 DAG 回歸，並釘住沒有 lineage_id、因此進不了 `file_change` 的異常刪除
  仍必須被保存。六套語料量測確認影響從 0 到 pip 的 299 次不等，不能再稱為罕見。

### 大型 repo 的索引時間

這兩項**不改任何產出**——十張身份表的指紋、`revision` 的每一列位置欄位、五套
黃金測試集的逐案例結果都與修改前相同。按這份檔案開頭的三條標準它們不算可見變更，
**但這一版強制重建索引，重建成本因此是使用者現在就要知道的事**，所以記在這裡。

- **merge 的誕生判定改走主鍵。** 新的 event 表上那條查詢原本每顆 merge 做兩次全表
  掃描，pip 的 4,176 顆 merge 合計 265 秒。改成整趟只聚合一次「每條 lineage 最早
  出現的拓撲序」之後，pip 的 declarations pass **687 → 400 秒**。
- **每份原始碼只建一次位置索引。** `line_start` / `byte_start` 原本各自用
  `source.slice(0, index)` 從檔案開頭重算，成本是「宣告數 × 檔案大小」。這個形狀
  **從第一次 commit 就存在，與本版的血緣改動無關**：playwright 全歷史的 repo pass
  有 27% 花在算行號上。改成每份檔案建一次表、宣告共用之後，playwright 的 repo pass
  **1,724 → 1,070 秒（×0.62）**，峰值 RSS 2,469 → 2,250 MiB。

### 資料庫相容性

- **schema 升為 v5，而且必須從空資料庫全量重建。** 走訪演算法版本改為 `walk-0.4.0`，
  下一次寫入會明確要求重建，不會默默續接。
- v3 → v4 → v5 的 schema 結構本身可就地升級，**只供讀取**：舊索引沒有 parent-aware
  事件，也沒有完整的歷史 anomaly，所以重建之前工具一律把風險數字標成下限，
  並且不顯示 `output verified`。
- 重建的參考成本（同機實測，本版程式）：pip 16,241 commit 約 400 秒的 declarations
  pass；playwright 17,815 commit、234 萬 revision 的 repo pass 約 1,070 秒。
- 執行期相依不變，仍是三份 tree-sitter 相依。封裝檔案數 207 → 215，多出的八個正好是
  `src/ast/positions.ts` 與 `src/git/health.ts` 各自的 `.js`／`.d.ts`／兩份 map。

---

## [0.1.4] — 2026-09-10

**把 W10 的能力放到使用者真的走得到、讀得懂的位置，並收進一條經兩套陌生語料
裁決的引文修正。** schema 仍是 v3，沒有新增或移除 CLI 旗標。

### 引文：不再把 Python 版本當成理由

- `since Python <版本>` 後緊接句末標點時是時間起點，不是因果理由；規則式抽取器
  現在會拒絕這個窄詞義。pip／playwright 的 197 組跨句與括號候選逐條裁決後，
  廣泛截句與補括號規則都被否決；本版只收 10/10 都正確的版本型態。
- 抽取器升到 `rule-rationale-0.6.0`。既有 v3 索引可以直接使用；下一次執行
  `why` 或 `evidence extract` 時會明示作廢舊規則產出並重新抽取，不需要重建結構索引。

### 工作台：搜尋入口與手機時間軸

- sticky topbar 新增 **Find declaration**，並讓 `/` 在任何主畫面都能打開同一個
  declaration picker；不必先知道搜尋藏在 Timeline 裡。
- 920 px 以下的 timeline 改成直排 revision 卡片，每列都帶 Commit / location、
  Structural change、Evidence 標籤。逐字引文不再被桌面三欄格推到螢幕外；桌面版
  仍保留固定三欄。
- 原本只顯示引文群組數的捷徑改名為 **Next direct rationale**；沒有直接理由時
  顯示中性的 disabled 狀態。選中列改用細冷色標記，唯一的暖色繼續只給逐字引文。
- 手機欄名、metadata 與引文字級提高；390 px 寬度實測沒有頁面級橫向溢出。

### 修正：單一 API 錯誤不再終止 UI server

- JSON API 會先完成查詢與序列化再送出 header。某個 view 查詢失敗回 500 後，
  server 仍可繼續處理後續請求，不再因重複送 header 而以
  `ERR_HTTP_HEADERS_SENT` 結束。

### 資料庫與安裝相容性

- **schema 仍是 v3。** 健康的 0.1.3 索引可直接使用；只有舊規則式 evidence 會在
  下一次相關指令中被作廢重抽。
- 執行期相依不變，仍是三份 tree-sitter 相依。

---

## [0.1.3] — 2026-09-07

**W10：理由的份量與宣告的可達性。** 這一版由兩套未調過的陌生 repo 驗出：
pypa/pip（16,241 commit）與 microsoft/playwright（17,815 commit）。schema 仍是
v3，沒有新增或移除 CLI 旗標。

### 理由群組與扇出

- 同一條引文扇出到多個宣告時，現在只算**一個引文群組**，並標示它是 entity-only
  或 shared、實際涵蓋幾個宣告；不再把資料庫裡每一列 claim 都顯示成一條獨立理由。
  實測 pip 的 6,866 列收斂成 814 個群組，playwright 的 6,982 列收斂成 531 個；
  若只按引文文字去重，則分別是 762 與 490 條。
- 時間軸標頭與宣告 picker 都改數引文群組；逐列的暖色理由仍只顯示真正專屬於該
  宣告的引文。整批理由保留在標頭，不會被收回，也不會冒充專屬理由。
- 新增 `api/rationales.json`，以（引文、commit、kind）為單位公開群組、scope、
  reach 與 entity 集合。server 與靜態匯出共用同一個 schema。

### 宣告排序與全索引搜尋

- 宣告 picker 有兩個不同入口：**Best explained** 先列專屬理由，再依 shared reach
  與改動量打破平手；**Most changed** 直接依改動次數排序，每列仍標示理由範圍。
- `ostracon ui` 現在能依 symbol 或 path 搜尋資料庫裡的**全部**宣告，不再只篩選
  前 400 筆策展清單；清單外結果與固定網址都能打開完整 timeline。空搜尋仍保留
  兩個策展入口，文字搜尋按 exact symbol、prefix、substring、path hit 排序。
- 新增延遲載入的 `api/entity-search.json`。搜尋目錄只帶 stable key、最後位置與
  存活狀態，不為名稱搜尋掃完整 `revision_change`；playwright 的 42,512 筆首次
  生成實測 0.69 秒、gzip 2.01 MB，之後由 server 快取。
- 靜態匯出只讓確實帶有 timeline 的宣告進搜尋目錄，並由 `summary.coverage` 明示
  indexed／discoverable／inspectable 與選取規則；不會產生看得到、點下去卻 404
  的結果。

### 修正：repo-scoped `why` 不再分裂身份

- 已完成全 repo pass 的索引再跑 `why` 時，舊版會疊上一趟單一血緣快路徑；跨檔案
  搬移的 birth 座標因此可能不同，同一段程式碼會長出兩個 stable key，並留下
  `revision_change` 指向另一個 entity revision 的 ghost。現在 repo-scoped 索引
  一律沿用 repo pass 的增量水位線，不再混入 lineage pass。
- `why`、`ui`、`export` 與 repo pass 新增身份不變量守門：一旦讀到既有 split row
  就明確拒絕並要求重建，不再讓錯誤的 entity 分母、coverage 或靜態站台流出去。

### 資料庫與安裝相容性

- **schema 仍是 v3。** 健康的 0.1.2 索引可直接使用，不需要遷移；只有已被舊版
  `why` 寫入 split identity 的索引會被拒絕，必須從空 DB 重建。
- 執行期相依與封裝檔案數不變，仍是三份 tree-sitter 相依與 207 個檔案。

---

## [0.1.2] — 2026-09-03

**誠實性與互動修補。** 索引、匹配與雜湊一行未動，schema 仍是 v3，
`why` / `ostracised` / `hotspots` 的產出逐字相同，0.1.0 之後建的索引直接可用。

這一版的來源是**拿工具跑一個沒調過的 repo**（pypa/pip，16,241 commit、
21,409 個宣告）。那一趟暴露的問題有些是設計題、有些是明確缺陷；
**這裡只收明確缺陷**，設計題留到下一個里程碑。

### 修正：說了不成立的話

- **宣告選單其實是策展過的，而畫面與 README 都說得像全部。** 頁尾原本寫
  「Showing 60 of 400」，讀起來像 400 就是這個語料的全部。實測 pypa/pip 有
  **21,409 個宣告，`ostracon ui` 的清單只有 400 筆（1.9%）**，光是「有可呈現
  理由」的就有 4,243 個。現在清單少於全部時，頁尾會明說它是策展過的、
  印出真正的總數，並指向沒有這個限制的 `ostracon why`。
  **README 那句「任何一個宣告都查得到」是錯的，已改掉。**
  （全語料搜尋還沒做，這一版只是不再把限制藏起來。）

### 修正：空清單讓畫面全黑

- **匹配階梯**在一條配對都沒有時整頁空白。它是載入時的預設畫面，所以只有
  一顆 commit 的 repo（全部是誕生、零配對）一開起來就是黑的。零配對是合法
  的索引結果，現在會說明它是結果不是缺口。

### 修正：互動與鍵盤

- **宣告選單現在是一個真的 modal**：`Escape` 在焦點不在輸入框時也能關
  （先前只綁在輸入框上，焦點一移到任何一列就失效）、Tab 不會離開對話框、
  關閉之後焦點回到打開它的那個按鈕、加上 `aria-modal`。
- **拿掉兩個假按鈕**：階梯徽章與側欄的 repo 區塊都是 `<button>` 卻沒有任何
  動作——可以被 Tab 停留、有按下去的樣子，按了什麼都不會發生。
- **熱點列的 Enter 與 Space 都能開**。`role="button"` 的合約是兩者皆可，
  而先前只吃 Enter；Space 在可聚焦元素上的預設行為是捲動頁面，鍵盤使用者
  按下去只會看到畫面跳走。
- **理由跳轉的第一下會去第一條理由**。標頭寫「1 / N」宣稱游標在第一條上，
  而按下去卻算 `(0+1) % N` 跳到第二條——第一條要繞完一圈才看得到。
- **從熱點或被推翻清單點進時間軸之後，上一頁回得去**。那一跳原本用
  `replaceState`，所以沒有留下歷史，按上一頁會直接離開站台。時間軸**內部**
  的理由跳轉仍然用 `replaceState`：那是游標移動不是導覽，不該堆歷史。

### 沒有動的

扇出、大集合的排序與資訊架構、全語料搜尋、mobile 版時間軸重排，以及長篇
commit body 暴露的引文邊界問題（762 條引文裡 124 條跨過句號還接下去）。
**那些要兩套陌生 repo 的結果才決定得了**，現在動等於用一套語料的形狀去定規格。

---

## [0.1.1] — 2026-09-03

**只有 `ostracon ui` 與 `ostracon export` 這一側改變。** 索引、匹配與雜湊一行
未動（`src/index` / `src/match` / `src/git` / `db` 的唯一差異是把 `touches`
從 private 改成 export，讓畫面與 matcher 用同一個判準——邏輯零改動）。
所以同一份 repo 印出的 `why` / `ostracised` / `hotspots` 逐字相同。

### 指令與旗標

- **`ostracon export --repo <語料路徑>`（新增，選用）** — 把身份斷層的前後
  程式碼片段嵌進匯出的站台。**預設不嵌入**：索引本身不存原始碼，只有 blob
  雜湊與 byte 位移，所以片段是匯出時回讀該語料的 git 物件切出來的。
  片段最多 24 行 / 4,000 bytes，超過會標示原始行數。
  **那些程式碼會隨站台公開**，所以它是明示的旗標而不是預設行為。
- 沒有旗標被移除或改變語意。

### 產出的內容

- **`ostracon ui` 換成新的工作台**：五個畫面（匹配階梯、時間軸、身份斷層、
  攪動熱點、被推翻的做法）取代原本的三欄頁面。按 `/` 開宣告選單，**任何一個
  宣告都查得到**，不再限於策展過的那幾條。
- **每一條時間軸有固定網址**（`#<stable_key>`，可再帶 `/<short-sha>` 指到某一
  次改動）。舊的純 key 形式繼續有效。
- **匯出的站台多了三個端點**：`api/ladder.json`、`api/discontinuities.json`、
  `api/hotspots.json`。既有三個端點的路徑與內容不變。
- 斷層畫面會說明片段為什麼在或不在，三種狀態分開：已嵌入、未要求嵌入、
  語料讀不到。**「沒有片段」與「沒有程式碼」是兩件事。**

### 修正

- **匯出的站台掛在子目錄之下時整個讀不到資料。** 資產與資料端點都寫成
  網域根絕對路徑，於是 `https://example.github.io/<repo>/<語料>/` 底下的頁面
  會去 `https://example.github.io/api/*.json` 抓，六個端點全部 404。
  現在一律相對於頁面解析。**這是 `ostracon export` 的主要用途，等於它先前
  只在網域根上可用。**
- **空清單會讓畫面整個變白。** 零斷層的語料（例如沒有任何身份斷層的 repo）與
  零專屬理由的宣告都會丟出例外。零是合法的結果，不是缺口。
- 深連結指向沒有理由的那一次改動時會捲到別的地方——把「找不到」偽裝成
  「找到了」。
- 「Open its timeline」可能指向不在匯出範圍內的頁面。

### 安裝體積

畫面現在是預先建好的靜態資產（含五個子集化的自託管字體檔），跟著 `dist`
一起裝：**packed 約 286 → 約 502 kB，unpacked 約 888 → 約 1,378 kB，180 → 207 檔**
（kB 是 npm 自己用的十進位單位）。

寫成約數是因為**這個數字描述的檔案就是它自己所在的那一份**：0.1.1 發布時這裡寫
1,377.5，實際上線的是 1,377,572 bytes = 1,377.6——差的 48 bytes 正是修上一行
所增加的字。精確到 0.1 kB 在這裡是做不到的事。

**執行期相依沒有增加**——`dependencies` 仍然只有 tree-sitter 的解析器與三份
grammar。安裝端不需要 npm 以外的任何東西，也不跑任何建置。

### 資料庫相容性

**不變，仍是 v3。** 0.1.0 建的索引直接可用，不需要重建也不會就地遷移。

---

## [0.1.0] — 2026-08-30

第一次公開發布。

### 指令

- `ostracon why <path>:<symbol>` — 印出一段程式碼的演化史。預設只索引該檔案
  所屬的血緣（快）；`--full` 索引整個 repo，跨檔案搬移才看得見（慢）。
  路徑在 `--until` 已被刪除也查得到。
- `ostracon ostracised` — 列出試過又被推翻的做法。由短命到長命排序；
  測試檔的宣告預設排除，`--include-tests` 看得回來。
- `ostracon hotspots` — 列出被重構最多次的宣告。**只算真的動到結構的改動**，
  而且是 entity 層級不是檔案層級。
- `ostracon evidence extract` — 從 commit message 抽取理由並驗證 span。
  零網路、零 LLM。
- `ostracon evidence linked` — 取回被參照的 GitHub PR / issue 討論串。
  唯一會連外的指令。
- `ostracon ui` — 三欄畫面（結構 → 演化 → 意圖），只綁 `127.0.0.1`。
- `ostracon export` — 把索引匯出成純靜態站台。`--label` 必填，否則
  `summary.rootPath` 會把本機路徑公開出去。

三支查詢指令都收 `--until`，用來限制單次工作量。**產出與一次跑完相同**，
但它是可恢復、可排程的操作方式，**不是效能解法**——檢查點落在 commit 邊界。

### 語言

TypeScript、TSX、Python。加一種語言等於新增一份剖面，匹配器／雜湊／圖遍歷
／增量索引都不動。

### 環境需求

Node 24 以上，**而且它的內建 SQLite 必須含 FTS5**。沒有 FTS5 時會在建立 schema
之前明確失敗並說明怎麼辦，而不是留下 `no such module: fts5`。

### 已知限制

六條全部列在 README，不只留在註解裡。最該先知道的兩條是平行分支上的血緣歸屬，
以及 `node:sqlite` 仍是實驗性 API。

### 資料庫相容性

`schema_migration` 記錄版本。發布版是 **v3**：

- **v2 → v3 就地遷移**，不要求重建。那一版只加了一條索引，產出逐位元不變。
- **v1 → v2 拒絕續用**。那一版改了資料的存法，舊索引不可能給出正確答案。

判準是「產出會不會變」，不是「版本號有沒有變」。

[0.1.0]: https://github.com/cgsaxto/ostracon/releases/tag/v0.1.0
