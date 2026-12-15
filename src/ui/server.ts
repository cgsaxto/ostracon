import { createServer, type Server, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { hotspotsView } from "./hotspots-view.ts";
import {
  discontinuitiesFor,
  entityCoverage,
  entityIdForStableKey,
  entitySearchIndex,
  evolutionOf,
  ladderStats,
  listEntities,
  ostracisedFor,
  rationaleGroups,
  repoSummary,
} from "./data.ts";
import {
  APP_MISSING_NOTICE,
  appBuilt,
  contentTypeOf,
  readAsset,
} from "./app-assets.ts";
import {
  DISCONTINUITIES_ROUTE,
  ENTITY_SEARCH_ROUTE,
  ENTITIES_ROUTE,
  HOTSPOTS_ROUTE,
  LADDER_ROUTE,
  OSTRACISED_ROUTE,
  RATIONALES_ROUTE,
  SUMMARY_ROUTE,
  absolute,
  evolutionRoute,
} from "./routes.ts";

/**
 * 三欄 UI 的伺服器。**`node:http`，零新相依。**
 *
 * 「不增加執行期相依」是禁令，而 roadmap 把這一版叫「最醜的 UI」——它的工作
 * 是把端到端跑通，不是展示前端工程。一個框架加一套建置流程換到的東西，
 * 這裡沒有一項用得上。
 *
 * **只綁 127.0.0.1。** 資料庫裡是使用者整個 repo 的歷史，包括私有程式碼的
 * 路徑與 commit 訊息。預設對外開放等於預設外洩；要對外的人自己去做通道。
 * 這也是這個專案唯一一處 `node:http` 的**伺服端**用法——出站網路仍然只准
 * 出現在 `src/http/github.ts`。
 */

export interface UiOptions {
  dbPath: string;
  repoId?: number;
  port?: number;
  host?: string;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" } as const;

/**
 * 先把 payload 完整算完才送 header。資料查詢或序列化若在 `writeHead(200)` 之後
 * 丟錯，外層 catch 只能再寫一次 header，Node 會用 `ERR_HTTP_HEADERS_SENT`
 * 結束整個 UI 程序；一個壞 view 不該把其他四個畫面一起關掉。
 */
function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, JSON_HEADERS);
  response.end(body);
}

/**
 * 端點以**路徑**定位，而且帶 `.json` 副檔名。
 *
 * 這是為了讓靜態匯出與這台伺服器**共用同一個頁面**。查詢字串
 * （原本的 `?entity=7`）沒有辦法變成靜態檔，一旦保留就得替頁面寫第二套取數
 * 邏輯——而「同一個東西兩份實作」在這個專案已經出過好幾次事。改成路徑之後，
 * `ostracon export` 直接把檔案寫在同名位置，頁面一個字都不用改。
 */
export const SUMMARY_PATH = absolute(SUMMARY_ROUTE);
export const ENTITIES_PATH = absolute(ENTITIES_ROUTE);
/** 全索引宣告搜尋；與策展過的 `entities.json` 分開。 */
export const ENTITY_SEARCH_PATH = absolute(ENTITY_SEARCH_ROUTE);
export const OSTRACISED_PATH = absolute(OSTRACISED_ROUTE);
/** 匹配階梯的分佈與跨檔案搬移清單。 */
export const LADDER_PATH = absolute(LADDER_ROUTE);
/** 身份斷層：slot 延續、entity 血緣斷開的那些位置。 */
export const DISCONTINUITIES_PATH = absolute(DISCONTINUITIES_ROUTE);
/** 攪動熱點。**與 CLI 共用 `listHotspots`**，不另寫一份查詢。 */
export const HOTSPOTS_PATH = absolute(HOTSPOTS_ROUTE);
/** 理由群組。引文只出現一次，涵蓋範圍由 entities / reach 說明。 */
export const RATIONALES_PATH = absolute(RATIONALES_ROUTE);
export const evolutionPath = (stableKey: string) =>
  absolute(evolutionRoute(stableKey));

/** `stable_key` 是 64 位十六進位。放進路徑之前一定要驗——它會變成檔名。 */
export const STABLE_KEY = /^[0-9a-f]{64}$/;

/**
 * 從路徑取回 `stable_key`。
 *
 * `undefined` = 不是這條路由；`null` = 是這條路由但鍵不合法。**兩者不可合併**：
 * 前者要回 404，後者要回 400，而把壞參數當成「沒這個路徑」會讓使用者去找一個
 * 根本存在的端點。
 */
function stableKeyFromPath(pathname: string): string | null | undefined {
  const match = /^\/api\/evolution\/(.*)\.json$/.exec(pathname);
  if (match === null) return undefined;
  return STABLE_KEY.test(match[1]!) ? match[1]! : null;
}

/**
 * HTTP 請求目標 → pathname。不是這台伺服器服務的形式就回 `undefined`，
 * 呼叫端一律回 404。
 *
 * **`new URL(target, base)` 不能直接拿來解 origin-form 的請求目標。** 以 `//`
 * 開頭的目標在 URL 規格裡是「協定相對」參照，`//` 之後的東西會被解析成
 * authority 而**不是**路徑：
 *
 * - `//evil.example/api/summary.json` → host `evil.example`、pathname
 *   `/api/summary.json`。authority 被靜默丟掉，於是一個**不是端點的路徑**
 *   照樣答得出 summary——與深連結那次同型：把「找不到」偽裝成「找到了」。
 * - `//` → authority 是空的，`new URL` 直接拋 `TypeError: Invalid URL`，
 *   被外層 catch 翻成 **500**。
 *
 * 兩者都該是 404。origin-form 一定以單一斜線開頭；absolute-form（代理才會用的
 * 完整 URL）與 `OPTIONS *` 這台伺服器都不服務，所以「不以單一斜線開頭」
 * 就是找不到，不必也不該去猜使用者想要什麼。
 */
export function pathnameOf(target: string | undefined): string | undefined {
  if (target === undefined) return undefined;
  if (!target.startsWith("/") || target.startsWith("//")) return undefined;
  return new URL(target, "http://127.0.0.1").pathname;
}

/** 這個 repo 索引時的根路徑。讀片段要回本地 git，所以需要它。 */
function repoRootOf(db: DatabaseSync, repoId: number): string | undefined {
  return (db.prepare("SELECT root_path AS root FROM repo WHERE id = ?")
    .get(repoId) as { root: string } | undefined)?.root;
}

export function createUiServer(options: UiOptions): Server {
  const repoId = options.repoId ?? 1;
  // 索引在 UI 程序存活期間是唯讀的。playwright 的完整目錄約 2 MB gzip；只在第一個
  // 搜尋請求生成一次，避免使用者每打一輪搜尋都重掃 234 萬筆 revision。
  let searchIndexJson: string | undefined;
  return createServer((request, response) => {
    // 每一條連線都要自己設 foreign_keys（不變量 13）。這裡是唯讀，但開著
    // 才不會在將來加入寫入時忘記。
    const db = new DatabaseSync(options.dbPath, { readOnly: true });
    try {
      const pathname = pathnameOf(request.url);
      if (pathname === undefined) {
        sendJson(response, 404, { error: "Path not found" });
        return;
      }
      // 頁面與資產都來自建置後的前端。**伺服器與靜態匯出共用同一份產物**，
      // 所以「本機看到的」與「發佈出去的」不可能是兩個版本。
      if (!pathname.startsWith("/api/")) {
        if (!appBuilt()) {
          response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
          response.end(APP_MISSING_NOTICE);
          return;
        }
        // **不做 SPA fallback。** 這個前端用的是 hash 片段（`#<stable_key>`），
        // 不是路徑路由——把未知路徑一律回 index.html 只會把打錯的網址偽裝成
        // 正常頁面，而 `/nope` 回 200 是在說謊。既有測試釘住這一點。
        const file = pathname === "/" || pathname === "/index.html"
          ? "/index.html"
          : pathname;
        const asset = readAsset(file);
        if (asset === undefined) {
          sendJson(response, 404, { error: "Not found" });
          return;
        }
        response.writeHead(200, { "content-type": contentTypeOf(file) });
        response.end(asset);
        return;
      }
      if (pathname === SUMMARY_PATH) {
        const summary = repoSummary(db, repoId);
        const indexed = summary.counts.entities;
        // 搜尋目錄涵蓋全部 indexed 宣告，而任意 stable_key 都能開 timeline。
        // `entities.json` 的 400 筆仍是策展入口，不再被拿來冒充可達範圍。
        sendJson(response, 200, {
          ...summary,
          coverage: entityCoverage(db, repoId, {
            discoverable: indexed,
            inspectable: indexed,
            rule: "all indexed declarations through the search catalog",
            absentReason: null,
          }),
        });
        return;
      }
      if (pathname === ENTITIES_PATH) {
        sendJson(response, 200, listEntities(db, repoId));
        return;
      }
      if (pathname === ENTITY_SEARCH_PATH) {
        searchIndexJson ??= JSON.stringify(entitySearchIndex(db, repoId));
        response.writeHead(200, JSON_HEADERS);
        response.end(searchIndexJson);
        return;
      }
      if (pathname === OSTRACISED_PATH) {
        sendJson(response, 200, ostracisedFor(db, repoId));
        return;
      }
      if (pathname === LADDER_PATH) {
        sendJson(response, 200, ladderStats(db, repoId));
        return;
      }
      if (pathname === DISCONTINUITIES_PATH) {
        // 本機伺服器旁邊就是語料，所以片段直接讀。讀不到時 payload 會說
        // `repo-unavailable`，不是靜默留白。
        sendJson(response, 200,
          discontinuitiesFor(db, repoId, 500, repoRootOf(db, repoId)),
        );
        return;
      }
      if (pathname === HOTSPOTS_PATH) {
        // 測試檔的排除與 CLI 用同一個 predicate，而且**排除不得靜默**——
        // 兩邊各數一次的話，畫面與 CLI 遲早會給出不同的數字。
        sendJson(response, 200, hotspotsView(db, repoId));
        return;
      }
      if (pathname === RATIONALES_PATH) {
        sendJson(response, 200, rationaleGroups(db, repoId));
        return;
      }
      const key = stableKeyFromPath(pathname);
      if (key !== undefined) {
        if (key === null) {
          sendJson(response, 400, { error: "entity must be a 64-character hex stable_key" });
          return;
        }
        const id = entityIdForStableKey(db, repoId, key);
        if (id === undefined) {
          // 格式對但這個 repo 沒有——那是「沒有這個東西」，不是參數錯。
          sendJson(response, 404, { error: "No entity with this stable_key in this repository" });
          return;
        }
        sendJson(response, 200, evolutionOf(db, repoId, id));
        return;
      }
      sendJson(response, 404, { error: "Path not found" });
    } catch (error) {
      // 錯誤要說出來而不是回空陣列——空陣列在這個 UI 裡的意思是
      // 「查過了，真的沒有」，拿它當失敗值就是讓畫面說謊。
      sendJson(response, 500, { error: String(error) });
    } finally {
      db.close();
    }
  });
}

export function startUiServer(options: UiOptions): Promise<{ url: string; server: Server }> {
  const server = createUiServer(options);
  const host = options.host ?? "127.0.0.1";
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 4319, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null
        ? address.port
        : options.port;
      resolve({ url: `http://${host}:${port}/`, server });
    });
  });
}
