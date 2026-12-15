import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { verifyParserAdapters } from "../src/ast/parser.ts";
import { indexGit, INDEXER_VERSION } from "../src/git/index.ts";
import { indexLineage } from "../src/index/lineage-pass.ts";
import {
  declarationScopeOf,
  declarationIndexerVersion,
  DECLARATIONS_PASS_NAME,
  indexRepoStructure,
} from "../src/index/repo-pass.ts";
import {
  assertNoSplitEntityRows,
  lineageIdAt,
} from "../src/index/structural.ts";
import { why } from "../src/cli/why.ts";
import { ostracised } from "../src/cli/ostracised.ts";
import { openIndexDatabase } from "../src/git/persist.ts";

/**
 * 兩個結構層 pass 的候選池不同（`indexLineage` 只看一條血緣，`indexRepoStructure`
 * 看整個 commit），**同一個 entity 會拿到不同的 `stable_key`**。實測 Osiris：
 * `isRateLimited` 在 repo scope 下誕生於 `route.ts`（6 次改動），在 lineage scope
 * 下誕生於它被搬進 `ssrf-guard.ts` 的那一刻（1 次改動）。
 *
 * 混在同一個資料庫裡的後果是 `--full` 靜默無效：全 repo pass 會重算整趟、L5
 * 也確實配對到了，但每一次寫入都撞上快路徑留下的 `revision` 列而直接回傳既有 id。
 * `--db` 預設是 `.ostracon/index.db`，所以「先 why 再 why --full」這個最自然的
 * 序列不需要任何旗標就會踩到。
 */

function makeMoveRepo() {
  const repo = mkdtempSync(path.join(tmpdir(), "ostracon-scope-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const write = (rel: string, body: string) => {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    writeFileSync(path.join(repo, rel), body);
  };
  const commit = (msg: string) => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg, "--no-gpg-sign");
    return git("rev-parse", "HEAD");
  };
  // 一個構造在 route.ts 誕生、被改一次，然後**抽取**到 guard.ts——
  // route.ts 本身活下來，所以這不是 git 的改名，兩邊是不同的路徑血緣。
  //
  // 第一版寫成 `git rm route.ts` + 新增 guard.ts，git 判成改名、兩者變成同一條
  // 血緣，於是快路徑也看得見整段歷史，測試的前提檢查當場擋下來了。跨檔案搬移
  // 要真的跨血緣才是 L5 的題目。
  const limiter = (limit: number) => `export function isRateLimited(hits: number): boolean {
  const ceiling = ${limit};
  if (hits < 0) return false;
  return hits > ceiling;
}
`;
  const handler = `export function handleRequest(url: string): string {
  const trimmed = url.trim();
  return trimmed.length === 0 ? "/" : trimmed;
}
`;
  write("src/route.ts", limiter(10) + "\n" + handler);
  commit("誕生");
  write("src/route.ts", limiter(25) + "\n" + handler);
  commit("調整上限");
  write("src/route.ts", handler);
  write("src/guard.ts", limiter(25));
  commit("抽取到 guard");
  return { repo, git };
}

function freshDb(): string {
  const dbPath = path.join(mkdtempSync(path.join(tmpdir(), "ostracon-scope-db-")), "i.db");
  // 走產品的建庫路徑，不自己 exec schema：那樣 schema_migration 不會被寫入，
  // 而測試建的資料庫就會被版本守門擋下來——那是測試自己造的假失敗。
  openIndexDatabase(dbPath).close();
  return dbPath;
}

function open(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/** 每個 entity 的身份與改動次數。計數相同而身份不同一樣是壞的，所以兩個都比。 */
function shape(db: DatabaseSync): string[] {
  return (db.prepare(
    `SELECT e.stable_key AS k, COUNT(*) AS n
       FROM entity e JOIN revision r ON r.entity_id = e.id
      GROUP BY e.id ORDER BY e.stable_key`,
  ).all() as unknown as { k: string; n: number }[]).map((r) => `${r.k}:${r.n}`);
}

function counts(db: DatabaseSync): { entities: number; revisions: number; changes: number } {
  const count = (table: string) => (db.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`,
  ).get() as { n: number }).n;
  return {
    entities: count("entity"),
    revisions: count("revision"),
    changes: count("revision_change"),
  };
}

function splitRows(db: DatabaseSync): number {
  return (db.prepare(
    `SELECT COUNT(*) AS n
       FROM revision_change rc
       JOIN revision r ON r.id = COALESCE(rc.next_revision, rc.prev_revision)
      WHERE r.entity_id <> rc.entity_id`,
  ).get() as { n: number }).n;
}

async function fastPass(repo: string, dbPath: string, at: string, file: string) {
  const report = indexGit(repo, { dbPath, until: at });
  const db = open(dbPath);
  const lineageId = lineageIdAt(db, report.repoId, at, file);
  assert.ok(lineageId !== undefined, `${file} 在 ${at} 沒有血緣`);
  await indexLineage(db, repo, report.repoId, lineageId, INDEXER_VERSION);
  return { db, repoId: report.repoId };
}

describe("結構層的 scope", () => {
  it("快路徑建的資料庫，--full 會作廢重建，產出與乾淨的 --full 逐一相同", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");

    // 乾淨的全 repo pass：基準答案。
    const cleanPath = freshDb();
    const cleanReport = indexGit(repo, { dbPath: cleanPath, until: head });
    const clean = open(cleanPath);
    await indexRepoStructure(clean, repo, cleanReport.repoId, INDEXER_VERSION);
    const expected = shape(clean);
    clean.close();

    // 先跑快路徑，再跑全 repo pass——使用者實際會打的那個序列。
    const mixedPath = freshDb();
    const { db: mixed, repoId } = await fastPass(repo, mixedPath, head, "src/guard.ts");
    const fastOnly = shape(mixed);

    const pass = await indexRepoStructure(mixed, repo, repoId, INDEXER_VERSION);
    assert.equal(pass.mode, "rebuilt", "快路徑的產出必須被作廢，不能續跑");
    assert.deepEqual(shape(mixed), expected);

    // 前提檢查：兩種 scope 的答案真的不同，否則這條測試什麼都沒證明。
    assert.notDeepEqual(fastOnly, expected);
    mixed.close();
  });

  it("全 repo pass 之後拒絕把單一血緣產出混進來", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const dbPath = freshDb();
    const report = indexGit(repo, { dbPath, until: head });
    const db = open(dbPath);

    await indexRepoStructure(db, repo, report.repoId, INDEXER_VERSION);
    const before = { shape: shape(db), counts: counts(db) };

    // repo scope 的產出對單一血緣的問題已經更完整。舊實作以為既有 revision
    // 會讓這趟成為 no-op，實際上 createEntity 與 revision_change 仍會插入，留下
    // 沒有自己 revision 的 ghost entity。
    const lineageId = lineageIdAt(db, report.repoId, head, "src/guard.ts");
    await assert.rejects(
      () => indexLineage(db, repo, report.repoId, lineageId!, INDEXER_VERSION),
      /scope:repo.*invariant 1/,
    );

    const again = await indexRepoStructure(db, repo, report.repoId, INDEXER_VERSION);
    assert.equal(again.mode, "incremental");
    assert.deepEqual({ shape: shape(db), counts: counts(db) }, before);
    assert.equal(splitRows(db), 0);
    db.close();
  });

  it("**repo-scoped 索引上跑 why 不得製造分裂身份，且答案逐字穩定**", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const dbPath = freshDb();
    const report = indexGit(repo, { dbPath, until: head });
    const db = open(dbPath);
    await indexRepoStructure(db, repo, report.repoId, INDEXER_VERSION);
    const before = { shape: shape(db), counts: counts(db) };
    assert.equal(declarationScopeOf(db, report.repoId), "repo");
    db.close();

    const first = await why(repo, "src/guard.ts:isRateLimited", dbPath, head);
    const second = await why(repo, "src/guard.ts:isRateLimited", dbPath, head);
    assert.equal(second, first, "重跑 why 的輸出必須逐字相同");
    assert.match(first, /route\.ts/, "repo scope 的完整搬移血緣不得被快路徑蓋掉");

    const after = open(dbPath);
    assert.deepEqual({ shape: shape(after), counts: counts(after) }, before);
    assert.equal(splitRows(after), 0);
    assert.equal(declarationScopeOf(after, report.repoId), "repo");
    after.close();
  });

  it("**repo 水位線也擋不住的舊分裂，讀取守門必須抓得到**", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const dbPath = freshDb();
    const report = indexGit(repo, { dbPath, until: head });
    const db = open(dbPath);
    await indexRepoStructure(db, repo, report.repoId, INDEXER_VERSION);

    const owner = db.prepare(
      `SELECT r.id AS revisionId, r.commit_id AS commitId, e.birth_commit_id AS birthCommitId
         FROM revision r JOIN entity e ON e.id = r.entity_id
        ORDER BY r.id LIMIT 1`,
    ).get() as { revisionId: number; commitId: number; birthCommitId: number };
    const ghost = Number(db.prepare(
      `INSERT INTO entity (repo_id, stable_key, birth_commit_id)
       VALUES (?, ?, ?)`,
    ).run(report.repoId, "f".repeat(64), owner.birthCommitId).lastInsertRowid);
    db.prepare(
      `INSERT INTO revision_change
         (prev_revision, commit_id, entity_id, change_level, sig_changed)
       VALUES (?, ?, ?, 'death', 0)`,
    ).run(owner.revisionId, owner.commitId, ghost);

    assert.equal(declarationScopeOf(db, report.repoId), "repo", "水位線刻意維持假 repo");
    assert.throws(
      () => assertNoSplitEntityRows(db, report.repoId),
      /split across two identities.*invariant 1/s,
    );
    db.close();
  });

  it("lineage scope 不謊稱 commit 覆蓋率", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const { db } = await fastPass(repo, freshDb(), head, "src/guard.ts");

    const row = db.prepare(
      `SELECT last_commit_id AS lastCommitId, indexer_version AS version
         FROM pass_state WHERE pass_name = ?`,
    ).get(DECLARATIONS_PASS_NAME) as
      { lastCommitId: number | null; version: string };
    // 它做完的是「這幾條血緣」而不是「到某個 commit 為止的全部」。寫一個 topo
    // 進去會是謊話，而下一趟續跑會信它。
    assert.equal(row.lastCommitId, null);
    assert.equal(row.version, declarationIndexerVersion(INDEXER_VERSION, "lineage"));
    db.close();
  });

  // 作廢重建刪掉的是使用者既有的索引。這件事在兩支指令裡都必須說出來，而
  // 「呼叫存在」與「話真的印出來」是兩件事——這個專案已經被「拿掉呼叫、
  // 全部測試照過」咬過兩次，所以走完整路徑斷言輸出，不斷言中間狀態。
  it("**why --full 的重建必須真的出現在輸出裡，而且答案要換成對的**", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const dbPath = freshDb();

    const fast = await why(repo, "src/guard.ts:isRateLimited", dbPath, head);
    assert.doesNotMatch(fast, /invalidated and rebuilt/);
    // 快路徑看不到 route.ts，所以誕生記在搬移那一刻。
    assert.doesNotMatch(fast, /route\.ts/);

    const full = await why(repo, "src/guard.ts:isRateLimited", dbPath, head, { full: true });
    assert.match(full, /invalidated and rebuilt/);
    assert.match(full, /route\.ts/, "重建之後必須追得回真正的誕生");
  });

  it("**ostracised 的重建也必須說出來**", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const dbPath = freshDb();

    await why(repo, "src/guard.ts:isRateLimited", dbPath, head);
    // 搬移守門在單一血緣下是瞎的，所以這支指令沒重建的話名單本身是錯的，
    // 不只是比較短——沉默的代價比 why 更高。
    assert.match(await ostracised(repo, dbPath, head), /invalidated and rebuilt/);
  });

  // 版本守門原本只裝在全 repo pass 上，而 `why` 預設走的是快路徑——同一條規則，
  // 兩種執行方式，只驗了其中一種。實測一個「加 Python 之前」的資料庫：`--full`
  // 如設計拋錯，快路徑卻靜默續跑成新舊混合，收尾再把水位線覆寫成新版本，
  // 於是連「這份索引是混的」都看不出來。所以兩條路徑在同一條測試裡一起斷言。
  it("**演算法變了之後，快路徑與 --full 必須同樣拒絕續跑**", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const { db, repoId } = await fastPass(repo, freshDb(), head, "src/guard.ts");

    const versionNow = () => (db.prepare(
      "SELECT indexer_version AS v FROM pass_state WHERE pass_name = ?",
    ).get(DECLARATIONS_PASS_NAME) as { v: string }).v;

    // 模擬「加 Python 之前建的資料庫」：拿掉版本字串裡的剖面段落。真的換一份
    // 剖面需要另一個 grammar，而要驗的是守門，不是剖面。
    const stale = versionNow().replace(/\+profiles:[^+]*/, "");
    assert.notEqual(stale, versionNow(), "版本字串裡必須真的有剖面段落，否則這條測試什麼都沒模擬到");
    db.prepare(
      "UPDATE pass_state SET indexer_version = ? WHERE pass_name = ?",
    ).run(stale, DECLARATIONS_PASS_NAME);

    const before = shape(db);
    const lineageId = lineageIdAt(db, repoId, head, "src/guard.ts");
    await assert.rejects(
      () => indexLineage(db, repo, repoId, lineageId!, INDEXER_VERSION),
      /invariant 7/,
      "快路徑必須擋——它是 why 的預設路徑",
    );
    await assert.rejects(
      () => indexRepoStructure(db, repo, repoId, INDEXER_VERSION),
      /invariant 7/,
    );

    // 拒絕之後兩件事都要原封不動。**水位線尤其重要**：被覆寫成新版本的話，
    // 這份索引是混的這件事就永遠查不出來了，下一趟續跑會以為自己是乾淨的。
    assert.deepEqual(shape(db), before, "拒絕之後不得留下任何用新規則算的列");
    assert.equal(versionNow(), stale, "拒絕之後水位線不得被改寫");
    db.close();
  });

  it("外鍵關著時拒絕作廢，不留半個殘骸", async () => {
    await verifyParserAdapters();
    const { repo, git } = makeMoveRepo();
    const head = git("rev-parse", "HEAD");
    const dbPath = freshDb();
    const { db, repoId } = await fastPass(repo, dbPath, head, "src/guard.ts");
    db.close();

    // 不變量 13：foreign_keys 是每連線設定。關著的連線上做級聯刪除只會刪掉
    // 一半，留下比重建前更難察覺的殘骸。
    //
    // `node:sqlite` 目前預設就把它打開（SQLite 的 C 預設是關的），所以這道
    // 斷言是深度防禦而不是承重牆——測試必須明確關掉才試得到。留著它是因為
    // 「哪天驅動改了預設」的失敗方式是靜默的半刪除。
    const bare = new DatabaseSync(dbPath);
    bare.exec("PRAGMA foreign_keys = OFF");
    await assert.rejects(
      () => indexRepoStructure(bare, repo, repoId, INDEXER_VERSION),
      /foreign_keys/,
    );
    const survived = (bare.prepare("SELECT COUNT(*) AS n FROM revision").get() as
      { n: number }).n;
    assert.ok(survived > 0, "拒絕之後既有資料必須原封不動");
    bare.close();
  });
});
