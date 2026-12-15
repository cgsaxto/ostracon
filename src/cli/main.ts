#!/usr/bin/env node

import { UserFacingError } from "../errors.ts";

/**
 * Single entrypoint for the `ostracon` CLI.
 *
 * Subcommands parse their own flags; this dispatcher only routes `argv` and formats
 * known user-facing errors without leaking raw Node stack traces.
 */

const USAGE = `ostracon — reconstruct the decision evolution of code from git history

Usage:
  ostracon why <path>:<symbol> [--repo <path>] [--db <file>] [--until <sha>] [--full]
        Print the evolution timeline of a declaration. --full indexes the entire
        repository so cross-file moves and extractions are visible (slower).
        Paths deleted before --until can still be queried.

  ostracon ostracised [--repo <path>] [--db <file>] [--until <sha>] [--strength A|C]
                      [--include-tests]
        List approaches that were tried and later removed. Always runs a full-repo
        pass so the move guard can distinguish moves from removals.
        Ordered shortest-lived first; test files are excluded by default (counted in header).

  ostracon hotspots [--repo <path>] [--db <file>] [--until <sha>] [--limit <n>]
                    [--include-tests]
        List declarations with the most structural refactorings (ignoring untouched
        observations). Entity-level rather than file-level.

  ostracon ui [--db <file>] [--port <n>] [--repo-id <n>]
        Local Evolution Workspace (read-only; binds 127.0.0.1 only).

  ostracon export --db <file> --out <dir> --label <name> [--limit <n>] [--repo <path>]
        Export an index as a self-contained static site. --label is required so
        the exported UI does not expose local filesystem paths.

  ostracon evidence extract --db <file> [--repo-id <n>]
        Extract verbatim rationales from commit messages and verify spans (offline, zero-LLM).

  ostracon evidence linked --db <file> [--repo-id <n>]
                           [--record-dir <dir> | --replay-dir <dir>]
        Fetch referenced GitHub PR/issue threads. Requires GITHUB_TOKEN; skips cleanly if unset.

Requirements: Node.js >= 24 with built-in SQLite compiled with FTS5. See README.`;

async function dispatch(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  switch (command) {
    case "why":
      return (await import("./why.ts")).main(rest);

    case "ostracised":
      return (await import("./ostracised.ts")).main(rest);

    case "hotspots":
      return (await import("./hotspots.ts")).main(rest);

    case "ui":
      return (await import("./ui.ts")).main(rest);

    case "export":
      return (await import("./export-site.ts")).main(rest);

    case "evidence": {
      const [sub, ...args] = rest;
      if (sub === "extract") return (await import("./extract-evidence.ts")).main(args);
      if (sub === "linked") return (await import("./linked-evidence.ts")).main(args);
      console.error(
        sub === undefined
          ? "evidence requires a subcommand: extract or linked"
          : `Unknown evidence subcommand: ${sub}`,
      );
      process.exitCode = 2;
      return;
    }

    case undefined:
    case "-h":
    case "--help":
    case "help":
      console.log(USAGE);
      return;

    case "-v":
    case "--version": {
      // 版本讀自封裝的 package.json，不在原始碼裡另抄一份——抄了就會與
      // 實際發布的版本分岔。
      const { readFileSync } = await import("node:fs");
      const pkg = JSON.parse(
        readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
      ) as { version: string };
      console.log(pkg.version);
      return;
    }

    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      process.exitCode = 2;
  }
}

/**
 * 把已知的失敗印成一行人看得懂的訊息，而不是 Node 的 stack trace。
 *
 * 掃描首次使用者路徑時，**每一種錯誤的第一行都是 `node:internal/errors:985`**：
 * 空 repo、`--until` 指向不存在的 ref、repo 路徑打錯、目錄不是 git repo、
 * `--db` 指向不可寫的位置——全都是最常見的「打錯字」情境。有些訊息本身其實不錯
 * （「無法解析目標 a.ts；格式應為 …」），但都被埋在 stack trace 底下。
 *
 * **非預期的錯誤仍然保留完整 stack。** 把所有東西都壓成一行會讓真正的 bug
 * 變得無法排查——這裡要分辨的是「使用者做錯了」與「我們寫錯了」。
 */
function explain(error: unknown): string | undefined {
  const raw = error instanceof Error ? error.message : String(error);

  const fatal = /^fatal: .*$/m.exec(raw);
  if (fatal) {
    const line = fatal[0];
    if (line.includes("unknown revision or path not in the working tree")) {
      return `${line}\nThis usually means --until points to a non-existent ref, or the repository has no commits yet.`;
    }
    if (line.includes("not a git repository")) {
      return `${line}\n--repo must point to the root directory of a git repository.`;
    }
    if (line.includes("cannot change to")) {
      return `${line}\nThe path specified by --repo does not exist.`;
    }
    return line;
  }

  if (raw.startsWith("ENOENT: no such file or directory, mkdir")) {
    return `${raw}\nThe parent directory of --db does not exist and could not be created.`;
  }

  if (error instanceof UserFacingError) return error.message;

  return undefined;
}

try {
  await dispatch(process.argv.slice(2));
} catch (error) {
  const message = explain(error);
  if (message === undefined) throw error;
  console.error(message);
  process.exitCode = 1;
}
