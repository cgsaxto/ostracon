#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  declarationScopeOf,
  PARTIAL_INDEX_NOTICE,
} from "../index/repo-pass.ts";
import { startUiServer } from "../ui/server.ts";
import { assertNoSplitEntityRows } from "../index/structural.ts";

/**
 * `ostracon ui` — 三欄畫面：結構 → 演化 → 意圖。
 *
 * **只讀，不索引。** `why` 與 `ostracised` 會自己建索引，這支刻意不會：
 * 一個網頁在背景默默跑全 repo pass，使用者只會看到它卡住。要先有索引，
 * 訊息直接說該跑哪一行。
 */
function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export async function main(args: string[]): Promise<void> {
  const dbPath = valueAfter(args, "--db") ?? ".ostracon/index.db";
  if (!existsSync(dbPath)) {
    console.error(
      `Index database not found: ${dbPath}\n`
      + "This command is read-only and does not build indexes. Build an index first, e.g.:\n"
      + "  ostracon why '<path>:<symbol>' --repo <repo> --full\n"
      + "  ostracon evidence extract --db " + dbPath,
    );
    process.exitCode = 2;
    return;
  }
  const port = Number(valueAfter(args, "--port") ?? 4319);
  const repoId = Number(valueAfter(args, "--repo-id") ?? 1);
  // 本機檢視不擋，但要說出來——降級過的索引會少掉跨檔案搬移、多出假誕生。
  // 匯出那一支是直接拒絕的：它的產出會被發佈出去，收不回來。
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  let scope: ReturnType<typeof declarationScopeOf>;
  try {
    assertNoSplitEntityRows(probe, repoId);
    scope = declarationScopeOf(probe, repoId);
  } finally {
    probe.close();
  }

  const { url } = await startUiServer({ dbPath, repoId, port });
  if (scope === "lineage") console.log(`Note: ${PARTIAL_INDEX_NOTICE}`);
  console.log(`ostracon ui: ${url}`);
  console.log("Bound to 127.0.0.1 only (database contains full repository history). Press Ctrl-C to stop.");
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  await main(process.argv.slice(2));
}
