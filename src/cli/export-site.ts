#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { APP_MISSING_NOTICE } from "../ui/app-assets.ts";
import { assertNoSplitEntityRows } from "../index/structural.ts";
import {
  declarationScopeOf,
  PARTIAL_INDEX_NOTICE,
} from "../index/repo-pass.ts";
import { exportStaticSite, SERVE_HINT } from "../ui/export.ts";

/** `ostracon export` — 把索引匯出成可直接託管的靜態站台。 */

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export function main(args: string[]): void {
  const dbPath = valueAfter(args, "--db");
  const outDir = valueAfter(args, "--out");
  const label = valueAfter(args, "--label");
  if (dbPath === undefined || outDir === undefined || label === undefined) {
    console.error(
      "Usage: ostracon export --db <db> --out <dir> --label <corpus-label> [--limit <n>] [--repo <path>]\n"
      + "--label is required so the exported site does not expose local filesystem paths.",
    );
    process.exitCode = 2;
    return;
  }
  // **明示才嵌片段。** 索引不存原始碼，所以片段一定要回讀 git；而回讀到的
  // 東西會被發佈出去。對 MIT 語料沒問題，對私有 repo 是一次不可逆的外洩，
  // 所以不做「有 root_path 就自動讀」那種貼心。
  const repoRoot = valueAfter(args, "--repo");
  const rawLimit = valueAfter(args, "--limit");
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
    console.error("--limit must be a positive integer");
    process.exitCode = 2;
    return;
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assertNoSplitEntityRows(db, 1);
    // **匯出會被發佈出去，收不回來。** 讀到降級過的索引就停下來，而不是印個
    // 警告然後照樣產生一份數字偏高的站台——我自己踩過一次。
    if (declarationScopeOf(db, 1) === "lineage") {
      console.error(`Export refused: ${PARTIAL_INDEX_NOTICE}`);
      process.exitCode = 2;
      return;
    }
    if (repoRoot !== undefined && !existsSync(repoRoot)) {
      // 給了卻讀不到就停下來。靜默省略片段的話，畫面會有時有、有時沒有，
      // 而使用者不知道為什麼——那比一律沒有更糟。
      console.error(
        `Path specified by --repo does not exist: ${repoRoot}\n`
        + "Discontinuity code snippets are read from git blobs in the source repository. "
        + "Verify the path, or omit --repo to export without code snippets.",
      );
      process.exitCode = 2;
      return;
    }
    const report = exportStaticSite(db, outDir, {
      label,
      ...(limit === undefined ? {} : { limit }),
      ...(repoRoot === undefined ? {} : { repoRoot }),
    });
    if (report.app === "missing") {
      // 只有 JSON 沒有頁面的站台是廢的。**在寫出去之後才發現不如不寫**，
      // 但這裡是政策層，而政策層看得到的最早時機就是這裡。
      console.error(`Export refused: ${APP_MISSING_NOTICE}`);
      process.exitCode = 2;
      return;
    }
    console.log(
      `Exported ${report.entities} declaration(s) (including ${report.ostracised} ostracised approach(es)), `
      + `${report.files} file(s), `
      + `${(report.bytes / 1024 / 1024).toFixed(1)} MB -> ${outDir}`,
    );
    if (repoRoot === undefined) {
      const recorded = (db.prepare("SELECT root_path AS root FROM repo WHERE id = 1")
        .get() as { root: string } | undefined)?.root;
      console.log(
        "Discontinuity code snippets were not embedded (--repo not provided); the UI explains why."
        + (recorded !== undefined && existsSync(recorded)
          ? `\nTo embed snippets: --repo ${recorded} (note: source snippets will be published with the static site).`
          : ""),
      );
    } else {
      console.log(
        `Embedded discontinuity code snippets from ${repoRoot} — note: these source snippets will be published with the static site.`,
      );
    }
    console.log(SERVE_HINT);
  } finally {
    db.close();
  }
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main(process.argv.slice(2));
}
