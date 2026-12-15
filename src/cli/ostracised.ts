#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { grammarForPath, grammarSpecFor } from "../ast/languages.ts";
import { verifyParserAdapters } from "../ast/parser.ts";
import {
  aggregateSuppressionNotice,
  deriveClaims,
  unboundExcursionNotice,
} from "../claim/derive.ts";
import { indexGit, INDEXER_VERSION } from "../git/index.ts";
import { parallelLineageRisk, parallelLineageRiskNotice } from "../git/health.ts";
import { openIndexDatabase, repoConsolidationNotice } from "../git/persist.ts";
import { indexRepoStructure, REBUILD_NOTICE } from "../index/repo-pass.ts";
import { assertNoCrossRepoRows } from "../index/structural.ts";
import {
  assertExcursionScope,
  detectExcursions,
  type ExcursionMethod,
  type ExcursionStrength,
} from "../index/excursion.ts";

/**
 * `ostracised` — 列出這個 repo 裡試過又被推翻的做法。
 *
 * 這是專案的命名由來（ostraca 是被丟棄的陶片）。`why` 回答「這段程式碼怎麼變成
 * 現在這樣」，這支回答**「有哪些東西曾經在這裡、現在不在了」**——後者沒有入口的話
 * 使用者根本問不出前者：迂迴的定義就是已經消失，而消失的東西你不知道它叫什麼。
 *
 * **這支不讀 `--full` 開關，一律跑全 repo pass。** 搬移守門在單一血緣下看不到別的
 * 檔案，會把搬移通通判成迂迴（實測 41%）。給開關等於給使用者一個會產生假名單的選項。
 */

export interface OstracisedRow {
  /**
   * 對外身分。**不得用 rowid**——全量重建索引會讓 rowid 漂移，而漂移最壞的
   * 後果不是 404，是舊網址在重建後**成功回傳另一個 entity**（不變量 1）。
   */
  stableKey: string;
  strength: ExcursionStrength;
  method: ExcursionMethod;
  durationDays: number;
  path: string;
  symbol: string;
  bornAt: string;
  diedAt: string;
  diedSha: string;
  diedSubject: string;
}

/**
 * 依強度、再依存活天數排序。`idx_excursion_strength(repo_id, strength,
 * duration_days)` 直接吃得到，不需要新索引。
 *
 * `duration_days` 是**屬性不是門檻**（三週是試錯，三年是技術演進），所以它只影響
 * 排序，不影響誰進得了名單。
 *
 * **由短到長。** 原本是由長到短，於是第一眼看到的是活了 2,676 天才被重構掉的
 * 函式——那是技術演進，不是試錯，正好是這支指令**最沒有資訊量**的一端。
 * 由短到長之後開頭是真的實驗：Osiris 的頭條是一組被 `Revert` 掉的 balloon
 * 追蹤 API，vuejs/core 是同一天加進去又拿掉的 codegen 型別。
 *
 * 排序方向不是門檻：長命的仍在名單裡，只是不再佔據第一個畫面。
 *
 * **但第一畫面具體是誰，不該當成穩定的事實去引用。** 這段註解原本舉的是
 * vuejs/core 的位元旗標追蹤（`hasBit` / `setBit`）與 Osiris 的 camera fetcher；
 * `duration_days` 改用 `committed_at` 之後（迂迴 1.2.0），「0 天」那一桶從 100 條
 * 變成 137 條，兩個例子都被擠出前十——**排序判準沒變，例子變了**。
 *
 * 這也是為什麼線上 demo 的精選案例是**明示的連結**而不是靠排序浮上來的：
 * 想講的故事就直接指名，不要用隱性的排序規則去救特定案例，否則排序規則會被
 * 「哪一條該在最上面」綁架，而那是編輯的選擇不是資料的性質。
 */
export function listOstracised(
  db: DatabaseSync,
  repoId: number,
  filter?: { strength?: ExcursionStrength },
): OstracisedRow[] {
  return db.prepare(
    `SELECT e.stable_key AS stableKey, x.strength AS strength, x.method AS method,
            x.duration_days AS durationDays,
            last.path AS path, last.symbol AS symbol,
            -- 與 duration_days 同一個時鐘（committed_at，見 excursion.ts 的
            -- durationDays）。混用的話畫面會出現「0 天」配上一組倒著走的日期。
            bc.committed_at AS bornAt,
            dc.committed_at AS diedAt, dc.sha AS diedSha,
            CASE WHEN instr(dc.message, char(10)) > 0
                 THEN substr(dc.message, 1, instr(dc.message, char(10)) - 1)
                 ELSE dc.message END AS diedSubject
       FROM excursion x
       JOIN entity e ON e.id = x.entity_id
       JOIN git_commit bc ON bc.id = x.introduce_commit
       JOIN git_commit dc ON dc.id = x.remove_commit
       JOIN (SELECT r.entity_id AS entity_id, r.path AS path,
                    s.qualified_name AS symbol,
                    row_number() OVER (
                      PARTITION BY r.entity_id ORDER BY r.id DESC
                    ) AS rn
               FROM revision r JOIN slot s ON s.id = r.slot_id) last
            ON last.entity_id = x.entity_id AND last.rn = 1
      WHERE x.repo_id = ? AND x.entity_id IS NOT NULL
        AND (? IS NULL OR x.strength = ?)
      ORDER BY x.strength, x.duration_days ASC, last.path, last.symbol`,
  ).all(repoId, filter?.strength ?? null, filter?.strength ?? null) as unknown as
    OstracisedRow[];
}

/**
 * 測試檔的宣告不是「被推翻的做法」，是測試骨架。
 *
 * 實測 vuejs/core 的 A 級名單 710 條裡有 **173 條（24%）**是
 * `__tests__/*.spec.ts` 裡的 `App.render`、`testRender.makeApp` 這類——
 * 它們確實誕生又消亡，但沒有人「試過這個設計然後推翻它」。Osiris 與
 * create-t3-app 都是 0 條，所以這件事只有在有大型測試套件的語料上才看得見。
 *
 * 判準是路徑，抽樣驗過 40 條全部命中真正的測試檔。**預設排除但不靜默**：
 * 標頭會報出被排除的數量，`--include-tests` 可以看回來。整段藏起來的話，
 * 使用者會以為這個 repo 的試錯比實際少。
 *
 * **判準拆成兩半是實測逼出來的。** 目錄慣例（`tests/`、`__tests__/`）跨語言通用，
 * 但**檔名慣例不是**：原本整條規則只認得 JS/TS 的 `*.test.ts`，於是 psf/requests
 * 根目錄的 `test_requests.py` 完全逃過過濾，整份出現在「被推翻的做法」清單裡
 * （205 條 `.py` 路徑中命中 25 條，補上 Python 慣例後是 30 條）。
 * 檔名那一半因此改由語言註冊表提供——**加一種語言要一起帶進來的東西，
 * 就該放在加語言的那一個地方。**
 */
export const TEST_DIR = /(^|\/)(__tests__|__mocks__|tests?|e2e|spec)\//;

export function isTestPath(pathName: string): boolean {
  if (TEST_DIR.test(pathName)) return true;
  const kind = grammarForPath(pathName);
  if (kind === undefined) return false;
  const pattern = grammarSpecFor(kind).testFilePattern;
  return pattern !== undefined && pattern.test(pathName);
}

export const isTestDeclaration = (row: OstracisedRow): boolean =>
  isTestPath(row.path);

const METHOD_LABEL: Record<ExcursionMethod, string> = {
  git_revert: "revert",
  inverse_diff: "removed verbatim as added",
  short_lifecycle: "seen once",
  trajectory: "edited then removed",
};

/** Pure renderer: format ostracised declarations as human-readable text. */
export function renderOstracised(
  rows: OstracisedRow[],
  filter?: { strength?: ExcursionStrength; includeTests?: boolean },
): string {
  const only = filter?.strength;
  const hidden = filter?.includeTests === true
    ? []
    : rows.filter(isTestDeclaration);
  const shown = filter?.includeTests === true
    ? rows
    : rows.filter((row) => !isTestDeclaration(row));
  const testNote = hidden.length === 0
    ? []
    : [`(${hidden.length} additional entry/entries in test files omitted as test scaffolding; `
      + `pass --include-tests to include them)`];
  rows = shown;
  if (rows.length === 0) {
    return [
      only === undefined
        ? "No ostracised approaches found.\n"
          + "(This usually reflects the corpus itself rather than a query failure — "
          + "small single-author repos differ greatly from long-lived projects.)"
        : `No Grade ${only} entries found. Remove --strength to view the full list.`,
      ...testNote,
    ].join("\n");
  }
  const out: string[] = [];
  if (only === undefined) {
    const a = rows.filter((r) => r.strength === "A").length;
    out.push(
      `${rows.length} declaration(s) introduced and later removed in full`
        + ` (Grade A verified: ${a} | Grade C suspected: ${rows.length - a})`,
    );
  } else {
    out.push(`${rows.length} Grade ${only} entry/entries (filtered via --strength)`);
  }
  out.push(...testNote);
  out.push("");
  for (const strength of ["A", "C"] as const) {
    const group = rows.filter((r) => r.strength === strength);
    if (group.length === 0) continue;
    out.push(
      strength === "A"
        ? `-- Grade A verified (${group.length}): structurally verifiable`
        : `-- Grade C suspected (${group.length}): lifecycle match only, unverified`,
    );
    for (const row of group) {
      out.push(
        `  ${row.durationDays.toFixed(0).padStart(5)}d  `
          + `${row.path}:${row.symbol}`,
      );
      out.push(
        `          ${row.bornAt.slice(0, 10)} -> ${row.diedAt.slice(0, 10)}`
          + `  ${row.diedSha.slice(0, 10)}  ${METHOD_LABEL[row.method]}`,
      );
      out.push(`          ${row.diedSubject}`);
    }
    out.push("");
  }
  out.push("Run `ostracon why <path>:<symbol> --full` to inspect any entry's full timeline.");
  return out.join("\n");
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function ostracised(
  repo: string,
  dbPath: string,
  until: string,
  filter?: { strength?: ExcursionStrength; includeTests?: boolean },
): Promise<string> {
  openIndexDatabase(dbPath).close();

  await verifyParserAdapters();
  const gitReport = indexGit(repo, { dbPath, until });

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  try {
    // 這個資料庫如果是 `why` 的快路徑建的，全 repo pass 會先作廢重建。對這支
    // 指令而言那不只是「看得更完整」——搬移守門在單一血緣下是瞎的，沒重建的話
    // 名單裡會混進大量其實只是被搬走的東西（實測 41% 的候選）。
    const pass = await indexRepoStructure(db, repo, gitReport.repoId, INDEXER_VERSION);
    detectExcursions(db, gitReport.repoId, { scope: "repo" });
    // `abandoned_reason` 的主體是剛產生的 excursion，不是死亡 revision。
    // 先偵測再升格，UI 才能在移除那列呈現這段做法為何被放棄。
    const claims = deriveClaims(db, gitReport.repoId);
    // 索引就在上面兩行，理論上一定成立；斷言的意義是「將來有人改成可跳過索引時
    // 會在這裡爆炸」，而不是預期它現在會失敗。
    assertExcursionScope(db, gitReport.repoId);
    assertNoCrossRepoRows(db, gitReport.repoId);
    const list = renderOstracised(listOstracised(db, gitReport.repoId, filter), filter);
    const notes = [
      ...(gitReport.consolidation.absorbed.length > 0
        ? [repoConsolidationNotice(gitReport.consolidation)]
        : []),
      ...(pass.mode === "rebuilt" ? [REBUILD_NOTICE] : []),
      ...[parallelLineageRiskNotice(parallelLineageRisk(db, gitReport.repoId))]
        .filter((notice): notice is string => notice !== undefined),
      ...[aggregateSuppressionNotice(claims), unboundExcursionNotice(claims)]
        .filter((notice): notice is string => notice !== undefined),
    ];
    return notes.length > 0 ? `${notes.join("\n")}\n\n${list}` : list;
  } finally {
    db.close();
  }
}

export async function main(args: string[]): Promise<void> {
  const repo = valueAfter(args, "--repo") ?? process.cwd();
  const dbPath = valueAfter(args, "--db") ?? ".ostracon/index.db";
  const until = valueAfter(args, "--until") ?? "HEAD";
  const includeTests = args.includes("--include-tests");
  const raw = valueAfter(args, "--strength");
  if (raw !== undefined && raw !== "A" && raw !== "C") {
    console.error("--strength accepts only A or C (Grade B requires textual attribution and is intentionally omitted)");
    process.exitCode = 2;
    return;
  }
  console.log(
    await ostracised(repo, dbPath, until, {
      ...(raw === undefined ? {} : { strength: raw }),
      ...(includeTests ? { includeTests } : {}),
    }),
  );
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main(process.argv.slice(2));
}
