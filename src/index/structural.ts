import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { UserFacingError } from "../errors.ts";
import { createSourcePositions, type SourcePositions } from "../ast/positions.ts";
import { changeLevel, hashDeclaration, tokenStream } from "../ast/hash.ts";
import { grammarForPath, parseSource } from "../ast/parser.ts";
import type { HashVector, LanguageProfile, SynNode } from "../ast/types.ts";
import type { DiffHunk } from "../git/types.ts";
import { matchLadder, type Candidate } from "../match/ladder.ts";
import {
  exactJaccard,
  MINHASH_PERMUTATIONS,
  MINHASH_SEED_VERSION,
  NGRAM_SIZE,
  createSignatureCache,
  type SignatureCache,
  SIGNATURE_VERSION,
  type Signature,
} from "../match/signature.ts";

/**
 * 全歷史校準：Osiris 的真置換 fetchQuote=0.092，受控 compute 補位=0.242，
 * 假置換 fetchEndpoint=1.0。取 0.25 涵蓋兩個已裁決真例，並刻意只有 matcher
 * 同檔延續門檻 0.5 的一半；0.25–0.5 的灰區寧可漏報。
 */
export const OCCUPANT_REPLACEMENT_MAX_SIMILARITY = 0.25;
/** 門檻或 D→A 判定規則變更時必須提升，避免新舊斷層產出混在同一個 pass。 */
export const DISCONTINUITY_VERSION = "discontinuity-1.0.0+jaccard0.25";

/**
 * 結構層（pass 1 的解析與匹配部分）。**零 LLM**——這個檔案裡不得出現任何模型呼叫。
 *
 * 這一層先前只存在於 golden materializer 裡，形狀綁在 fixture 錨點上。抽出來的
 * 理由不是「整潔」，而是 `why` CLI 需要同一套寫入語意：如果兩邊各寫一份，
 * 黃金測試集驗證的就不是產品實際跑的程式碼。
 */

export interface ObservedDeclaration {
  commit: string;
  path: string;
  symbol: string;
  occurrence: number;
  source: string;
  node: SynNode;
  kind: string;
  profile: LanguageProfile;
  hashes: HashVector;
  signature: Signature;
  exactNgrams: Set<number>;
  /** 該版本檔案的 git blob id。本地算，見 `blobShaOf`。 */
  blobSha: string;
  /** 整份檔案共用的位置索引；同檔的宣告不必各自重掃一次原始碼。 */
  positions: SourcePositions;
}

export const git = (repo: string, args: string[]): string =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

/** `git show` 的內容是雜湊輸入，不能像 metadata 一樣 trim。 */
export function trySourceBytes(repo: string, spec: string): Buffer | undefined {
  try {
    return execFileSync("git", ["-C", repo, "show", spec], {
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return undefined;
  }
}

export function trySource(repo: string, spec: string): string | undefined {
  return trySourceBytes(repo, spec)?.toString("utf8");
}

export const CATFILE_BATCH_SIZE = 200;

/**
 * 以 `git cat-file --batch` 一次讀取多個版本的 blob。
 *
 * 輸出必須按位元組解析：header 的 size 是 byte 數，若先把整段輸出轉成字串，
 * 非 ASCII 內容會讓下一筆 header 的起點錯位。missing 記錄只有 header，
 * 沒有內容後的額外換行。
 */
export function readBlobsBatch(
  repo: string,
  specs: string[],
  batchSize = CATFILE_BATCH_SIZE,
): Map<string, Buffer> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error(`cat-file batch size must be a positive integer, received ${batchSize}`);
  }

  const blobs = new Map<string, Buffer>();
  for (let offset = 0; offset < specs.length; offset += batchSize) {
    const batch = specs.slice(offset, offset + batchSize);
    const out = execFileSync("git", ["-C", repo, "cat-file", "--batch"], {
      input: `${batch.join("\n")}\n`,
      maxBuffer: 1 << 28,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let cursor = 0;

    for (const spec of batch) {
      const newline = out.indexOf(0x0a, cursor);
      if (newline < 0) {
        throw new Error(`cat-file output ended unexpectedly: ${spec}`);
      }
      const header = out.subarray(cursor, newline).toString("utf8");
      cursor = newline + 1;

      if (header.endsWith(" missing")) {
        if (header !== `${spec} missing`) {
          throw new Error(`cat-file missing response misaligned: expected ${spec}, got ${header}`);
        }
        continue;
      }

      const [oid, type, sizeText, ...extra] = header.split(" ");
      const size = Number(sizeText);
      if (
        !oid
        || type !== "blob"
        || extra.length > 0
        || !Number.isSafeInteger(size)
        || size < 0
      ) {
        throw new Error(`Unable to parse cat-file header: ${header}`);
      }
      const end = cursor + size;
      if (end >= out.length || out[end] !== 0x0a) {
        throw new Error(`cat-file content length mismatch: ${spec}`);
      }

      // 複製切片，避免快取一個小檔案時連帶保留整批輸出的 backing buffer。
      const bytes = Buffer.from(out.subarray(cursor, end));
      if (blobShaOf(bytes) !== oid) {
        throw new Error(`cat-file blob oid self-check failed: ${spec}`);
      }
      blobs.set(spec, bytes);
      cursor = end + 1;
    }

    if (cursor !== out.length) {
      throw new Error(`cat-file output has unparsed trailing bytes: ${out.length - cursor} bytes`);
    }
  }
  return blobs;
}

/**
 * git blob id：`sha1("blob {位元組長度}\0" + 內容)`。
 *
 * 本地算而不是問 `git rev-parse`：先前每寫一筆 revision 就 spawn 一次 git，
 * Osiris 一趟全 repo 索引就是 1579 次程序啟動，佔了大半的時間。
 * 對原始位元組取雜湊，所以沒有任何編碼往返的風險。
 */
export function blobShaOf(bytes: Buffer): string {
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    .digest("hex");
}

export function parentOf(repo: string, sha: string): string | undefined {
  return git(repo, ["rev-list", "--parents", "-n", "1", sha]).split(" ")[1];
}

/**
 * 解析某個 commit 的某個檔案，產出全部宣告的觀察值。
 *
 * `occurrence` 依宣告在檔案中出現的順序編號。相同的原始碼必定產生相同的順序，
 * 所以它可以當作「這個版本裡的第幾個同名宣告」的穩定座標——但**只在版本內部穩定**，
 * 跨版本不可當身份用。
 */
export async function observeFile(
  repo: string,
  commit: string,
  pathName: string,
  signatures: SignatureCache = createSignatureCache(),
): Promise<ObservedDeclaration[]> {
  const bytes = trySourceBytes(repo, `${commit}:${pathName}`);
  if (bytes === undefined) return [];
  return observeBytes(commit, pathName, bytes, signatures);
}

async function observeBytes(
  commit: string,
  pathName: string,
  bytes: Buffer,
  signatures: SignatureCache,
): Promise<ObservedDeclaration[]> {
  const grammar = grammarForPath(pathName);
  if (!grammar) return [];
  const source = bytes.toString("utf8");
  const blobSha = blobShaOf(bytes);
  const parsed = await parseSource(source, grammar);
  const positions = createSourcePositions(source);
  const occurrences = new Map<string, number>();
  return parsed.declarations.map((declaration) => {
    const occurrence = occurrences.get(declaration.qualifiedName) ?? 0;
    occurrences.set(declaration.qualifiedName, occurrence + 1);
    const tokens = tokenStream(declaration.node, parsed.profile);
    const hashes = hashDeclaration(declaration.node, source, parsed.profile);
    // 以 hashToken 當鍵重用簽章與 n-gram 集合。
    //
    // 這個鍵是恆等而非近似：`hashToken` 雜湊的是 `type\u001f text` 的 token 序列，
    // 而 `ngramSet` 消費的是同一個序列化——鍵相同就必定是同一組 token，
    // 因此 n-gram 集合與 MinHash 必定相同。實測 Osiris 全歷史 2920 次宣告觀察
    // 只有 561 個相異 hashToken，命中率 80.8%。
    const bundle = signatures.get(hashes.hashToken, tokens);
    return {
      commit,
      path: pathName,
      symbol: declaration.qualifiedName,
      occurrence,
      source,
      node: declaration.node,
      kind: declaration.kind,
      profile: parsed.profile,
      hashes,
      signature: bundle.signature,
      // 共用物件，唯讀。就地修改會讓所有同 hashToken 的宣告一起壞掉。
      exactNgrams: bundle.ngrams,
      blobSha,
      positions,
    };
  });
}

/**
 * 依 commit + path 快取解析結果，**容量有上限**。
 *
 * 沒有上限的話，一次全 repo 索引會把整段歷史的每個版本的 AST 都留在記憶體裡：
 * `ObservedDeclaration` 帶著整份原始碼與節點子樹，Osiris（99 commit）實測就吃掉
 * 750 MB。而實際存取樣式是局部的——處理 commit C 時只需要 C 與它的父，
 * 走訪又是拓撲序，所以最近用過的少量項目就能吃到幾乎全部的命中。
 *
 * 用 Map 的插入順序當 LRU：重新 set 會把 key 移到尾端，超量就丟最舊的。
 */
export const OBSERVER_CACHE_LIMIT = 64;

export function createObserver(repo: string, limit = OBSERVER_CACHE_LIMIT): {
  observe: (commit: string, pathName: string) => Promise<ObservedDeclaration[]>;
  prefetch: (pairs: Array<[commit: string, pathName: string]>) => void;
} {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`Observer cache limit must be a positive integer, received ${limit}`);
  }
  const cache = new Map<string, Promise<ObservedDeclaration[]>>();
  // 整趟索引共用一個簽章快取。跨檔案、跨 commit 的重複宣告都吃得到，
  // 而不是每個檔案各自重算。
  const signatures = createSignatureCache();
  const cacheKey = (commit: string, pathName: string) => `${commit}\0${pathName}`;
  const trim = (effectiveLimit: number) => {
    while (cache.size > effectiveLimit) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  };

  const observe = (
    commit: string,
    pathName: string,
  ): Promise<ObservedDeclaration[]> => {
    const key = cacheKey(commit, pathName);
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const pending = observeFile(repo, commit, pathName, signatures);
    cache.set(key, pending);
    trim(limit);
    return pending;
  };

  const prefetch = (pairs: Array<[commit: string, pathName: string]>) => {
    const requested = new Map<string, [commit: string, pathName: string]>();
    for (const pair of pairs) requested.set(cacheKey(pair[0], pair[1]), pair);

    const missing = new Map<string, [commit: string, pathName: string]>();
    for (const [key, pair] of requested) {
      if (!cache.has(key)) missing.set(key, pair);
    }
    if (missing.size === 0) return;

    const specs = [...missing.values()].map(([commit, pathName]) => `${commit}:${pathName}`);
    const blobs = readBlobsBatch(repo, specs);
    for (const [key, [commit, pathName]] of missing) {
      const bytes = blobs.get(`${commit}:${pathName}`);
      cache.set(
        key,
        bytes === undefined
          ? Promise.resolve([])
          : observeBytes(commit, pathName, bytes, signatures),
      );
    }

    // 大 commit 的前後版本必須同時留到本輪 observe；上限仍由最大單批大小約束，
    // 不會退回把整段歷史永久留在記憶體的無界快取。
    trim(Math.max(limit, requested.size * 2));
  };

  return { observe, prefetch };
}

/**
 * 宣告的 1-based 起訖行號。`revision` 的 line_start/line_end 與 `Candidate` 的
 * 位置證據共用同一個算法——兩處若各算各的，L3c 的回推就會與資料庫記的行號對不上。
 */
export function lineRange(
  observed: ObservedDeclaration,
): { startLine: number; endLine: number } {
  // 起始行查共用索引；結束行仍由節點文字的換行數推導，**不改成第二次查表**——
  // 那會把「宣告佔幾行」的定義換成「endIndex 落在第幾行」，兩者在文字以換行
  // 結尾時不同，而這個欄位是產出的一部分。
  const startLine = observed.positions.lineAt(observed.node.startIndex);
  return { startLine, endLine: startLine + observed.node.text.split("\n").length - 1 };
}

export const stableKey = (
  birthSha: string,
  pathName: string,
  symbol: string,
  disambiguator: string,
): string =>
  createHash("sha256")
    .update(`${birthSha}\0${pathName}\0${symbol}\0${disambiguator}`, "utf8")
    .digest("hex");

/**
 * 每個資料庫連線的 prepared statement 快取。
 *
 * 這些寫入函式先前每次呼叫都 `db.prepare()` 一次：Osiris 一趟全 repo 索引就是
 * 約一萬次編譯同樣的幾條 SQL。SQL 文字是常數，編譯結果可以重用。
 *
 * 用 WeakMap 掛在連線上而不是模組層 Map：連線關掉之後 statement 必須跟著被回收，
 * 否則長期執行的行程會抓著已關閉資料庫的 statement 不放。
 */
type Prepared = ReturnType<DatabaseSync["prepare"]>;
const statementCache = new WeakMap<DatabaseSync, Map<string, Prepared>>();

function prep(db: DatabaseSync, sql: string): Prepared {
  let byText = statementCache.get(db);
  if (byText === undefined) {
    byText = new Map();
    statementCache.set(db, byText);
  }
  let statement = byText.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    byText.set(sql, statement);
  }
  return statement;
}

/**
 * 把一批寫入包進單一 transaction。
 *
 * 沒有明確 transaction 時 SQLite 每一句都是自己的隱含 transaction，
 * 每次都要走一遍 commit 流程。批次的邊界取在**單一 commit**：
 * 整趟包成一個的話，一萬個 commit 的 WAL 會膨脹到不可接受，
 * 而且中途失敗會把所有已完成的工作一起丟掉。
 *
 * 失敗時 ROLLBACK 並往上拋。水位線只在整趟結束時才前進，所以重跑會把
 * 這個 commit 重做一次——所有寫入都是 ON CONFLICT 冪等的。
 */
export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * sha → `git_commit.id`。**必須綁 repo。**
 *
 * sha 在單一 repo 內唯一，在**資料庫內不唯一**：上游與 fork、clone、worktree
 * 都共用歷史，而 `--db` 預設是 `.ostracon/index.db`（相對 cwd），所以在同一個
 * 目錄下對兩個 repo 各跑一次就會落進同一個資料庫。
 *
 * 不綁 repo 的話這裡回傳的是**任意一列**，而它在寫入路徑上——`ensureRevision`、
 * `ensureEntity`、`revision_change` 都經過它。結果是 revision 掛到別的 repo 的
 * commit 上。實測（12 個 commit 的 fork/upstream）：`why` 之後 5 筆跨 repo 關聯，
 * 跑過全 repo pass 之後 66 筆，且隨 repo 大小成長。
 *
 * 目前輸出還是對的——查詢鏈都繞過 `commit_id`——但那是巧合不是保證：
 * `DELETE FROM repo` 已經因此直接失敗（entity.birth_commit_id 沒有 CASCADE），
 * 而下一個加上 `commit_id` join 的人會直接踩到。
 */
export function commitId(db: DatabaseSync, repoId: number, sha: string): number {
  const row = db.prepare(
    "SELECT id FROM git_commit WHERE repo_id = ? AND sha = ?",
  ).get(repoId, sha) as { id: number } | undefined;
  if (!row) throw new Error(`Commit ${sha} not found in database for repo ${repoId}`);
  return row.id;
}

/**
 * 這個路徑在 `sha` 之前**曾經**屬於哪些血緣，最近的排前面。
 *
 * `lineageIdAt` 問的是「此刻誰擁有這個路徑」，檔案已經被刪除時它必然回傳
 * undefined——而**迂迴的定義就是已經消失**，所以 111 條迂迴裡有 91 條（82%）
 * 在終點無法定址。這個函式是給「那個檔案以前在這裡」用的。
 *
 * **回傳全部而不是挑一條。** 路徑被刪除後又重建（D→A，已有斷層機制）時會有多條
 * 血緣曾經擁有它，靜默挑「最近的一條」會讓更早的那段歷史整個消失——而
 * 「讓使用者忽略真實歷史」正是誤報斷層那一級的錯。呼叫端負責全部呈現並說明，
 * 與 `entitiesFor` 面對同名多實體時的處理一致。
 *
 * **不是 `lineageIdAt` 的替代品。** 後者的語意（此刻誰擁有）是結構層與 golden
 * materializer 依賴的東西，不得更動；這裡只在前者失敗時當 fallback。
 */
export function lineagesEverAt(
  db: DatabaseSync,
  repoId: number,
  sha: string,
  pathName: string,
): number[] {
  if (usesPathLineageEvents(db, repoId)) {
    return (db.prepare(
      `WITH RECURSIVE ancestors(id) AS (
         SELECT id FROM git_commit WHERE repo_id = ? AND sha = ?
         UNION
         SELECT edge.parent_id
           FROM ancestors
           JOIN git_commit_parent edge ON edge.child_id = ancestors.id
       )
       SELECT event.lineage_id AS id, MAX(commit_row.topo_order) AS lastSeen
         FROM ancestors
         JOIN path_lineage_event event
           ON event.repo_id = ? AND event.commit_id = ancestors.id
         JOIN git_commit commit_row ON commit_row.id = event.commit_id
        WHERE event.path = ? AND event.lineage_id IS NOT NULL
        GROUP BY event.lineage_id
        ORDER BY lastSeen DESC, event.lineage_id`,
    ).all(repoId, sha, repoId, pathName) as unknown as Array<{ id: number }>).map((row) => row.id);
  }
  return (db.prepare(
    `SELECT s.lineage_id AS id, MAX(from_c.topo_order) AS lastSeen
       FROM path_lineage_segment s
       JOIN git_commit from_c ON from_c.id = s.from_commit_id
       JOIN git_commit target ON target.sha = ? AND target.repo_id = from_c.repo_id
      WHERE from_c.repo_id = ? AND s.path = ?
        AND from_c.topo_order <= target.topo_order
      GROUP BY s.lineage_id
      ORDER BY lastSeen DESC, s.lineage_id`,
  ).all(sha, repoId, pathName) as unknown as Array<{ id: number }>).map((row) => row.id);
}

/**
 * 「此刻誰擁有這個路徑」。
 *
 * **`repoId` 不是可有可無的。** 快路徑先前只用 `sha` 與 `path` 定位，同一個 sha
 * 在資料庫裡出現不只一次時（同一個 repo 被不同拼法索引兩次，或上游與 fork
 * 共用歷史）會挑到別個 repo 的血緣。`why` 接著拿那條血緣去索引、卻寫上自己的
 * repo_id，於是同一段程式碼變成多個 entity，輸出印成「slot 延續但內容血緣
 * 斷開」——**假斷層，不變量 2 指名的最嚴重失效模式**。
 */
export function lineageIdAt(
  db: DatabaseSync,
  repoId: number,
  sha: string,
  pathName: string,
): number | undefined {
  if (usesPathLineageEvents(db, repoId)) {
    const event = db.prepare(
      `WITH RECURSIVE first_parent(id, depth) AS (
         SELECT id, 0 FROM git_commit WHERE repo_id = ? AND sha = ?
         UNION ALL
         SELECT edge.parent_id, first_parent.depth + 1
           FROM first_parent
           JOIN git_commit_parent edge ON edge.child_id = first_parent.id AND edge.ordinal = 0
       )
       SELECT state.lineage_id AS id
         FROM first_parent
         JOIN path_lineage_event state
           ON state.repo_id = ? AND state.commit_id = first_parent.id
        WHERE state.path = ?
        ORDER BY first_parent.depth
        LIMIT 1`,
    ).get(repoId, sha, repoId, pathName) as { id: number | null } | undefined;
    return event?.id ?? undefined;
  }
  const direct = db.prepare(
    `SELECT fc.lineage_id AS id
       FROM file_change fc
       JOIN git_commit gc ON gc.id = fc.commit_id
      WHERE gc.repo_id = ? AND gc.sha = ? AND fc.path = ?`,
  ).get(repoId, sha, pathName) as { id: number } | undefined;
  if (direct) return direct.id;

  const row = db.prepare(
    `SELECT s.lineage_id AS id
       FROM path_lineage_segment s
       JOIN git_commit from_c ON from_c.id = s.from_commit_id
       LEFT JOIN git_commit to_c ON to_c.id = s.to_commit_id
       JOIN git_commit target ON target.sha = ? AND target.repo_id = from_c.repo_id
      WHERE from_c.repo_id = ? AND s.path = ?
        AND from_c.topo_order <= target.topo_order
        AND (to_c.id IS NULL OR target.topo_order < to_c.topo_order)
      ORDER BY from_c.topo_order DESC
      LIMIT 1`,
  ).get(sha, repoId, pathName) as { id: number } | undefined;
  return row?.id;
}

function usesPathLineageEvents(db: DatabaseSync, repoId: number): boolean {
  return db.prepare(
    `SELECT 1
       FROM pass_state
      WHERE repo_id = ? AND pass_name = 'structural'
        AND indexer_version LIKE 'walk-0.4.0+%'`,
  ).get(repoId) !== undefined;
}

/**
 * 讀回某個 commit／路徑的 hunk。零列代表沒有 hunk 證據，不是沒有改動。
 *
 * 綁 repo 的理由同 `commitId`，但後果不同：這裡沒有 LIMIT，所以共用歷史的兩個
 * repo 會讓同一個 hunk 被回傳兩次，而 hunk 是 L3c 的位置證據。
 */
export function hunksFor(
  db: DatabaseSync,
  repoId: number,
  sha: string,
  pathName: string,
): DiffHunk[] {
  return db.prepare(
    `SELECT h.old_start AS oldStart, h.old_count AS oldCount,
            h.new_start AS newStart, h.new_count AS newCount
       FROM file_hunk h
       JOIN file_change f ON f.id = h.file_change_id
       JOIN git_commit c ON c.id = f.commit_id
      WHERE c.repo_id = ? AND c.sha = ? AND f.path = ?
      ORDER BY h.hunk_index`,
  ).all(repoId, sha, pathName) as unknown as DiffHunk[];
}

export function isParentOf(
  db: DatabaseSync,
  repoId: number,
  parentSha: string,
  childSha: string,
): boolean {
  const row = db.prepare(
    `SELECT 1 AS ok FROM git_commit_parent p
       JOIN git_commit child  ON child.id  = p.child_id
       JOIN git_commit parent ON parent.id = p.parent_id
      WHERE child.repo_id = ? AND child.sha = ? AND parent.sha = ?`,
  ).get(repoId, childSha, parentSha) as { ok: number } | undefined;
  return row !== undefined;
}

/**
 * 結構層寫入之後，這個 repo 不得有任何一列指向別的 repo 的 commit。
 *
 * 這是**不變式檢查，不是防禦性程式碼**。以 sha 為鍵而不綁 repo 的查詢會靜默
 * 挑到別列，而 sha 在資料庫內並不唯一（上游／fork／clone／worktree 共用歷史，
 * 且 `--db` 預設相對 cwd，同一個目錄下對兩個 repo 各跑一次就落進同一個檔案）。
 *
 * 汙染的性質是**潛伏**的：實測輸出仍然正確，因為查詢鏈都繞過 `commit_id`。
 * 但它隨每次索引累積（12 個 commit 的 fork 實測：快路徑 5 筆、全 repo pass
 * 66 筆），而且已經讓 `DELETE FROM repo` 直接違反外鍵。所以要在寫入端就擋，
 * 不是等某個查詢開始說謊才發現。
 *
 * 成本實測：demo 語料 7,212 列 revision，三道檢查合計 29.8 ms。每次指令呼叫
 * 跑一次（不是每次查詢），相對於索引本身的秒級耗時可以忽略。
 *
 * 加 `idx_revision_path` 之後這裡的計畫從循序掃描變成走索引。一度以為那是退步
 * 並加了 `NOT INDEXED`——**那是量錯的**：兩個數字來自不同檔案、不同快取狀態，
 * 於是把快取差異讀成計畫差異。同檔交錯重測（兩種順序各五輪）的結論相反：
 * 吃索引 1,471 ms、`NOT INDEXED` 2,416 ms，**新計畫比較快**，所以撤回。
 *
 * 留下這段註解是因為前半仍然成立：**加索引會改變其他查詢的計畫**，
 * 而**跨檔案比較效能等於在量快取狀態**。
 */
export function assertNoCrossRepoRows(db: DatabaseSync, repoId: number): void {
  const checks: Array<[string, string]> = [
    ["revision", `SELECT COUNT(*) AS n FROM revision r
        JOIN git_commit c ON c.id = r.commit_id
       WHERE r.repo_id = ? AND c.repo_id <> r.repo_id`],
    ["entity birth_commit_id", `SELECT COUNT(*) AS n FROM entity e
        JOIN git_commit c ON c.id = e.birth_commit_id
       WHERE e.repo_id = ? AND c.repo_id <> e.repo_id`],
    ["revision_change", `SELECT COUNT(*) AS n FROM revision_change rc
        JOIN git_commit c ON c.id = rc.commit_id
        JOIN entity e ON e.id = rc.entity_id
       WHERE e.repo_id = ? AND c.repo_id <> e.repo_id`],
  ];
  const bad = checks
    .map(([name, sql]) =>
      [name, (db.prepare(sql).get(repoId) as { n: number }).n] as const)
    .filter(([, n]) => n > 0);
  if (bad.length === 0) return;
  throw new UserFacingError(
    `Repo ${repoId} has ${bad.map(([name, n]) => `${n} ${name} row(s)`).join(", ")} `
    + "pointing to commits in another repository.\n"
    + "Commit SHAs are unique within a repo, not across a database — repos sharing history (upstreams, forks, "
    + "clones, worktrees) can collide if queries are not scoped by repo. Please rebuild this repository's index.",
  );
}

/**
 * 一筆 change 所指的前後 revision 必須都屬於 change 的 entity。
 *
 * `(commit_id, slot_id)` 是 revision 的唯一座標，不是 entity 身份。若呼叫端先用
 * 另一個 birth 座標建出新 entity，再由 `ensureRevision` 命中同一 slot 上的既有
 * revision，就會留下「沒有 revision 的 ghost entity，卻持有別人的 change」。
 * 外鍵全部合法，SQLite 不會替我們擋；這道才是身份不變量本身。
 */
export function assertNoSplitEntityRows(db: DatabaseSync, repoId: number): void {
  const row = prep(db,
    `SELECT side, change_id AS changeId, change_entity AS changeEntity,
            revision_id AS revisionId, revision_entity AS revisionEntity
       FROM (
         SELECT 'prev' AS side, rc.id AS change_id,
                rc.entity_id AS change_entity, r.id AS revision_id,
                r.entity_id AS revision_entity
           FROM revision_change rc
           JOIN entity e ON e.id = rc.entity_id
           JOIN revision r ON r.id = rc.prev_revision
          WHERE e.repo_id = ? AND r.entity_id <> rc.entity_id
         UNION ALL
         SELECT 'next' AS side, rc.id AS change_id,
                rc.entity_id AS change_entity, r.id AS revision_id,
                r.entity_id AS revision_entity
           FROM revision_change rc
           JOIN entity e ON e.id = rc.entity_id
           JOIN revision r ON r.id = rc.next_revision
          WHERE e.repo_id = ? AND r.entity_id <> rc.entity_id
       )
      LIMIT 1`,
  ).get(repoId, repoId) as {
    side: string;
    changeId: number;
    changeEntity: number;
    revisionId: number;
    revisionEntity: number;
  } | undefined;
  if (row === undefined) return;
  throw new UserFacingError(
    `Repo ${repoId} revision_change ${row.changeId} (entity ${row.changeEntity}) `
    + `points on ${row.side} to revision ${row.revisionId} owned by entity ${row.revisionEntity}.\n`
    + "One declaration has split across two identities (invariant 1); please rebuild this repository's index.",
  );
}

export function ensureSlot(
  db: DatabaseSync,
  repoId: number,
  lineageId: number,
  symbol: string,
  kind: string,
  disambiguator: string,
): number {
  prep(db, 
    `INSERT INTO slot
       (repo_id, lineage_id, qualified_name, disambiguator, kind)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (repo_id, lineage_id, qualified_name, disambiguator)
     DO UPDATE SET kind = excluded.kind`,
  ).run(repoId, lineageId, symbol, disambiguator, kind);
  return (prep(db, 
    `SELECT id FROM slot
      WHERE repo_id = ? AND lineage_id = ?
        AND qualified_name = ? AND disambiguator = ?`,
  ).get(repoId, lineageId, symbol, disambiguator) as { id: number }).id;
}

export interface RecreatedPathPredecessor {
  lineageId: number;
  deletedAt: string;
  /** 刪除 commit 的第一父；這才是舊檔最後仍可讀到內容的版本。 */
  finalCommit?: string;
}

/**
 * 找同一路徑最近一次明確的 D → A，而不是把所有關閉 segment 都當成重現。
 *
 * segment 也會因 rename 關閉；若只看 `to_commit_id IS NOT NULL`，A→B 後又新增 A
 * 會被誤報成「檔案死過」。因此必須回到 `file_change.change_type = 'D'` 取得硬證據。
 */
export function recreatedPathPredecessor(
  db: DatabaseSync,
  repoId: number,
  currentLineageId: number,
  pathName: string,
  atSha: string,
): RecreatedPathPredecessor | undefined {
  const row = prep(db,
    `WITH RECURSIVE first_parent(id) AS (
       SELECT id FROM git_commit WHERE repo_id = ? AND sha = ?
       UNION ALL
       SELECT edge.parent_id
         FROM first_parent
         JOIN git_commit_parent edge
           ON edge.child_id = first_parent.id AND edge.ordinal = 0
     )
     SELECT fc.lineage_id AS lineageId, deleted.sha AS deletedAt,
            parent.sha AS finalCommit
       FROM first_parent
       JOIN git_commit deleted ON deleted.id = first_parent.id
       JOIN file_change fc ON fc.commit_id = deleted.id AND fc.change_type = 'D'
       LEFT JOIN git_commit_parent edge ON edge.child_id = deleted.id AND edge.ordinal = 0
       LEFT JOIN git_commit parent ON parent.id = edge.parent_id
      WHERE fc.lineage_id <> ?
        AND fc.path = ?
      ORDER BY deleted.topo_order DESC
      LIMIT 1`,
  ).get(repoId, atSha, currentLineageId, pathName) as
    | { lineageId: number; deletedAt: string; finalCommit: string | null }
    | undefined;
  return row
    ? {
      lineageId: row.lineageId,
      deletedAt: row.deletedAt,
      ...(row.finalCommit === null ? {} : { finalCommit: row.finalCommit }),
    }
    : undefined;
}

/** 同一 slot 在目標 commit 之前最後一位佔用者。 */
/**
 * 某個已觀察到的宣告在資料庫裡已經屬於哪個 entity。
 *
 * **這是增量續跑的必要條件。** 全 repo pass 用一張記憶體 Map（`entityAt`）把
 * 「前像的座標 → entity」帶到下一個 commit，但那張 Map 每次呼叫都重建。
 * 續跑時 matcher 仍然接得到前像（它重新從 git 觀察父 commit，不受水位線影響），
 * 但 Map 是空的——於是「匹配到了卻找不到 entity」被誤判成誕生，**開了一個新
 * entity**，把血緣從水位線處切斷。
 *
 * 實測 create-t3-app：先索引到中繼點再續 100 個 commit，會多出 **169 個 entity**
 * （574 對 405），而且全部誕生在水位線的 topo_order 之後。`matches` 與 tier 分佈
 * 完全正常，所以除了 entity 數以外沒有任何指標看得出來。
 *
 * 使用者看到的是水位線處一次假的「誕生」，外加一句「這個檔案的歷史上有 2 個不同
 * 的實體（slot 延續但內容血緣斷開）」——憑空報告一個不存在的斷層。
 * 而 `why` 本身就是增量的，所以這是預設路徑而不是邊緣情境。
 *
 * **唯讀，不建立 slot。** 查不到就是真的沒有前像記錄，那時開新 entity 才是對的。
 *
 * **查的是「早於 `atSha` 的最後一筆」，不是「剛好落在前像那個 commit」。**
 * `revision` 只在檔案被觸及時才寫入，所以前像宣告最後一次被記錄的 commit
 * 通常比父 commit 更早——第一版用 `c.sha = observed.commit` 查，169 個多餘
 * entity 一個都沒少。這與 `previousSlotEntity` 是同一個道理，差別只在這裡
 * 是拿前像自己的 slot 座標去找，而不是拿後像的。
 *
 * **entity 與 revision 必須一起回傳。** 兩張記憶體 Map（`entityAt` / `revisionAt`）
 * 在續跑時同時落空，而它們指的是同一筆記錄。只補 entity 的話，`revisionAt` 的
 * 落空會走 `ensureRevision(前像)` ——在父 commit **新建**一筆全量跑從來沒寫過的
 * revision（實測多出 169 筆），而且 match 會掛到那筆假的前像上。
 */
export function previousDeclarationRecord(
  db: DatabaseSync,
  repoId: number,
  lineageId: number,
  observed: ObservedDeclaration,
  atSha: string,
): { entityId: number; revisionId: number } | undefined {
  const row = prep(db,
    `SELECT r.entity_id AS entityId, r.id AS revisionId
       FROM revision r
       JOIN slot s ON s.id = r.slot_id
       JOIN git_commit c ON c.id = r.commit_id
       JOIN git_commit target ON target.repo_id = c.repo_id AND target.sha = ?
      WHERE s.repo_id = ? AND s.lineage_id = ?
        AND s.qualified_name = ? AND s.disambiguator = ?
        AND c.topo_order < target.topo_order
      ORDER BY c.topo_order DESC, r.id DESC
      LIMIT 1`,
  ).get(
    atSha,
    repoId,
    lineageId,
    observed.symbol,
    String(observed.occurrence),
  ) as { entityId: number; revisionId: number } | undefined;
  return row;
}

export function previousSlotEntity(
  db: DatabaseSync,
  slotId: number,
  atSha: string,
): number | undefined {
  const row = prep(db,
    `SELECT r.entity_id AS entityId
       FROM revision r
       JOIN git_commit c ON c.id = r.commit_id
       JOIN git_commit target ON target.repo_id = c.repo_id AND target.sha = ?
      WHERE r.slot_id = ? AND c.topo_order < target.topo_order
      ORDER BY c.topo_order DESC, r.id DESC
      LIMIT 1`,
  ).get(atSha, slotId) as { entityId: number } | undefined;
  return row?.entityId;
}

/**
 * `previousPathEntity` 的查詢。**匯出是為了讓測試對它本身跑 EXPLAIN QUERY PLAN。**
 *
 * 這條查詢是「每一次誕生呼叫一次」，而 `revision` 上原本沒有 `(repo_id,
 * lineage_id, path)` 的索引，於是它全表掃描——angular 實測 290 萬列、
 * 1,316 ms/次，兩顆大規模 revert（1,637 與 3,015 個檔的 revert，全部是新增，
 * 所以每一筆都是誕生）各因此花掉數十分鐘。加上 `idx_revision_path` 之後
 * 0.027 ms/次。
 *
 * **測試檔一度自己抄了一份**，然後在「拿掉機制看會不會紅」時發現抄本在尾端
 * 追加條件時不會咬。與其把比對寫得更嚴，不如讓副本不存在。
 */
export const PREVIOUS_PATH_ENTITY_SQL = `WITH latest AS (
     SELECT MAX(c.topo_order) AS topoOrder
       FROM revision r
       JOIN git_commit c ON c.id = r.commit_id
      WHERE r.repo_id = ? AND r.lineage_id = ? AND r.path = ?
        AND c.topo_order < (
          SELECT topo_order FROM git_commit WHERE repo_id = ? AND sha = ?
        )
   )
   SELECT DISTINCT r.entity_id AS entityId
     FROM revision r
     JOIN slot s ON s.id = r.slot_id
     JOIN git_commit c ON c.id = r.commit_id
     JOIN latest l ON l.topoOrder = c.topo_order
    WHERE r.repo_id = ? AND r.lineage_id = ? AND r.path = ?
      AND s.qualified_name = ?`;

/**
 * 舊路徑最後一個版本裡的同名 entity。若同一版本有多個不同 entity 就放棄：
 * 路徑重現是硬事實，但「前一位是誰」仍不可任選，誤接會製造假斷層。
 */
export function previousPathEntity(
  db: DatabaseSync,
  repoId: number,
  lineageId: number,
  pathName: string,
  symbol: string,
  beforeSha: string,
): number | undefined {
  const rows = prep(db, PREVIOUS_PATH_ENTITY_SQL).all(
    repoId, lineageId, pathName, repoId, beforeSha,
    repoId, lineageId, pathName, symbol,
  ) as unknown as Array<{ entityId: number }>;
  return rows.length === 1 ? rows[0]!.entityId : undefined;
}

/** NULL 是不可比較；精確比較後真的沒有交集才是 0。 */
export function discontinuitySimilarity(
  prev: Set<number> | undefined,
  next: Set<number> | undefined,
): number | null {
  return prev && next ? exactJaccard(prev, next) : null;
}

export function writeDiscontinuity(
  db: DatabaseSync,
  args: {
    repoId: number;
    slotId: number;
    commitSha: string;
    prevEntity: number;
    nextEntity: number;
    similarity: number | null;
  },
): void {
  if (args.prevEntity === args.nextEntity) {
    throw new Error("Discontinuity prevEntity and nextEntity must not be the same entity");
  }
  prep(db,
    `INSERT INTO slot_discontinuity
       (slot_id, commit_id, prev_entity, next_entity, similarity)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (slot_id, commit_id) DO UPDATE SET
       prev_entity = excluded.prev_entity,
       next_entity = excluded.next_entity,
       similarity = excluded.similarity`,
  ).run(
    args.slotId,
    commitId(db, args.repoId, args.commitSha),
    args.prevEntity,
    args.nextEntity,
    args.similarity,
  );
}

/**
 * 依誕生座標建立 entity，**不看 slot**。
 *
 * `ensureEntity` 會重用「同一個 slot 上任何既有 revision 的 entity」，那對誕生是
 * 錯的：同一個 slot 上先後出現兩段不同血緣的程式碼時（舊的被改名搬走、新的同名
 * 宣告補上），重用會把兩個實體合併成一個，時間軸就會出現「同一個 entity 誕生兩次」。
 * slot 是「這個位置」的職責連續性，entity 是「這段程式碼」的血緣——不可合併。
 */
export function createEntity(
  db: DatabaseSync,
  repoId: number,
  birthSha: string,
  pathName: string,
  symbol: string,
  disambiguator: string,
): number {
  const key = stableKey(birthSha, pathName, symbol, disambiguator);
  prep(db, 
    `INSERT INTO entity (repo_id, stable_key, birth_commit_id)
     VALUES (?, ?, ?)
     ON CONFLICT (repo_id, stable_key) DO NOTHING`,
  ).run(repoId, key, commitId(db, repoId, birthSha));
  return (prep(db, 
    "SELECT id FROM entity WHERE repo_id = ? AND stable_key = ?",
  ).get(repoId, key) as { id: number }).id;
}

export function ensureEntity(
  db: DatabaseSync,
  repoId: number,
  slotId: number,
  birthSha: string,
  pathName: string,
  symbol: string,
  disambiguator: string,
): number {
  const existing = prep(db, 
    `SELECT entity_id AS id FROM revision
      WHERE slot_id = ? ORDER BY id LIMIT 1`,
  ).get(slotId) as { id: number } | undefined;
  if (existing) return existing.id;
  const key = stableKey(birthSha, pathName, symbol, disambiguator);
  prep(db, 
    `INSERT INTO entity (repo_id, stable_key, birth_commit_id)
     VALUES (?, ?, ?)
     ON CONFLICT (repo_id, stable_key) DO NOTHING`,
  ).run(repoId, key, commitId(db, repoId, birthSha));
  return (prep(db, 
    "SELECT id FROM entity WHERE repo_id = ? AND stable_key = ?",
  ).get(repoId, key) as { id: number }).id;
}

function encodeExact(values: Set<number>): Buffer {
  const array = Uint32Array.from([...values].sort((a, b) => a - b));
  return Buffer.from(array.buffer, array.byteOffset, array.byteLength);
}

function encodeMinhash(values: Int32Array): Buffer {
  return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
}

/**
 * 雜湊在記憶體裡是 hex 字串，在資料庫裡是 BLOB。
 *
 * **值完全相同，只是不再用兩倍空間存**——64 個 hex 字元與 32 個位元組帶的是同一
 * 個數字。轉換只發生在這一層，雜湊層與匹配器都不知道有這回事。
 */
export const hexToBlob = (hex: string): Buffer => Buffer.from(hex, "hex");
export const blobToHex = (blob: Uint8Array): string => Buffer.from(blob).toString("hex");

/**
 * 內容向量的鍵：整個向量的 sha256。
 *
 * **不是 `hash_raw`。** 實測 vue 上相異 `hash_raw` 22,774 而相異
 * `(hash_raw, shape_profile)` 22,789——有 15 組逐字相同的宣告落在不同剖面上
 * （`.ts` 與 `.tsx` 各一份 grammar），`hash_shape` 不同。再者「同一份文字在同一個
 * 剖面下必定解析成同一棵樹」沒有人能保證。與其論證碰撞不會發生，不如讓鍵涵蓋
 * 全部欄位；實測這個更保守的鍵沒有付出任何去重率的代價。
 */
function contentKey(
  hashes: HashVector,
  signature: string,
  ngramCount: number,
  mode: string,
): Buffer {
  return createHash("sha256").update([
    hashes.hashRaw,
    hashes.hashToken,
    hashes.hashAlpha,
    hashes.hashAlphaSelf,
    hashes.hashShape,
    hashes.shapeProfile,
    signature,
    String(hashes.nodeCount),
    String(hashes.tokenCount),
    String(NGRAM_SIZE),
    String(ngramCount),
    mode,
  ].join("")).digest();
}

/**
 * 取得（必要時建立）這份內容的共用列。
 *
 * 先查再插，不是先插再處理衝突：實測九成以上的呼叫會命中既有列
 * （requests 7.4% 相異、vue 9.8%），查詢命中的路徑該是最短的那一條。
 */
function ensureContent(
  db: DatabaseSync,
  observed: ObservedDeclaration,
): number {
  const exactMode = observed.signature.exact !== undefined;
  const mode = exactMode ? "exact" : "minhash128";
  const signature = observed.node.text.split("\n", 1)[0] ?? "";
  const key = contentKey(observed.hashes, signature, observed.signature.ngramCount, mode);

  const found = prep(db, "SELECT id FROM declaration_content WHERE content_key = ?")
    .get(key) as { id: number } | undefined;
  if (found) return found.id;

  const info = prep(db,
    `INSERT INTO declaration_content (
       content_key,
       hash_raw, hash_token, hash_alpha, hash_alpha_self, hash_shape, shape_profile,
       signature, node_count, token_count,
       ngram_size, ngram_count, similarity_recall_mode,
       minhash, minhash_num_perm, minhash_version, minhash_seed_version,
       exact_ngram_hashes
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (content_key) DO NOTHING`,
  ).run(
    key,
    hexToBlob(observed.hashes.hashRaw),
    hexToBlob(observed.hashes.hashToken),
    hexToBlob(observed.hashes.hashAlpha),
    hexToBlob(observed.hashes.hashAlphaSelf),
    hexToBlob(observed.hashes.hashShape),
    observed.hashes.shapeProfile,
    signature,
    observed.hashes.nodeCount,
    observed.hashes.tokenCount,
    NGRAM_SIZE,
    observed.signature.ngramCount,
    mode,
    exactMode ? null : encodeMinhash(observed.signature.minhash!),
    exactMode ? null : MINHASH_PERMUTATIONS,
    exactMode ? null : SIGNATURE_VERSION,
    exactMode ? null : MINHASH_SEED_VERSION,
    exactMode ? encodeExact(observed.signature.exact!) : null,
  );
  // DO NOTHING 時 changes 為 0——另一條路徑剛插進去，回頭查它的 id。
  if (info.changes === 0) {
    return (prep(db, "SELECT id FROM declaration_content WHERE content_key = ?")
      .get(key) as { id: number }).id;
  }
  return Number(info.lastInsertRowid);
}

export function ensureRevision(
  db: DatabaseSync,
  repo: string,
  repoId: number,
  lineageId: number,
  entityId: number,
  observed: ObservedDeclaration,
): number {
  const slotId = ensureSlot(
    db,
    repoId,
    lineageId,
    observed.symbol,
    observed.kind,
    String(observed.occurrence),
  );
  const existing = prep(db,
    "SELECT id, entity_id AS entityId FROM revision WHERE commit_id = ? AND slot_id = ?",
  ).get(commitId(db, repoId, observed.commit), slotId) as
    { id: number; entityId: number } | undefined;
  if (existing) {
    if (existing.entityId !== entityId) {
      throw new Error(
        `revision ${existing.id} already belongs to entity ${existing.entityId} `
        + `and cannot be assigned to entity ${entityId} (invariant 1; `
        + `${observed.commit.slice(0, 10)} ${observed.path}:${observed.symbol}#${observed.occurrence}, `
        + `lineage ${lineageId}).`,
      );
    }
    return existing.id;
  }

  const bytes = {
    startByte: observed.positions.byteAt(observed.node.startIndex),
    endByte: observed.positions.byteAt(observed.node.endIndex),
  };
  const { startLine: lineStart, endLine: lineEnd } = lineRange(observed);

  const info = prep(db,
    `INSERT INTO revision (
       repo_id, commit_id, slot_id, entity_id, lineage_id, path, content_id,
       blob_sha, byte_start, byte_end, line_start, line_end
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    repoId,
    commitId(db, repoId, observed.commit),
    slotId,
    entityId,
    lineageId,
    observed.path,
    ensureContent(db, observed),
    hexToBlob(observed.blobSha),
    bytes.startByte,
    bytes.endByte,
    lineStart,
    lineEnd,
  );
  return Number(info.lastInsertRowid);
}

export function writeMatch(
  db: DatabaseSync,
  prevRevision: number,
  nextRevision: number,
  match: { tier: string; exactJaccard?: number; exactVerified: boolean; ambiguitySize: number },
): void {
  prep(db, 
    `INSERT INTO revision_match (
       prev_revision, next_revision, tier, similarity,
       exact_jaccard, exact_verified, accepted, ambiguity_size
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT (prev_revision, next_revision) DO UPDATE SET
       tier = excluded.tier,
       similarity = excluded.similarity,
       exact_jaccard = excluded.exact_jaccard,
       exact_verified = excluded.exact_verified,
       accepted = 1,
       ambiguity_size = excluded.ambiguity_size`,
  ).run(
    prevRevision,
    nextRevision,
    match.tier,
    match.exactJaccard ?? null,
    match.exactJaccard ?? null,
    match.exactVerified ? 1 : 0,
    match.ambiguitySize,
  );
}

export function writeChange(
  db: DatabaseSync,
  args: {
    repoId: number;
    prevRevision?: number;
    nextRevision?: number;
    commitSha: string;
    entityId: number;
    changeLevel: string;
    sigChanged: boolean;
  },
): void {
  prep(db, 
    `INSERT INTO revision_change
       (prev_revision, next_revision, commit_id, entity_id, change_level, sig_changed)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (commit_id, entity_id) DO UPDATE SET
       prev_revision = excluded.prev_revision,
       next_revision = excluded.next_revision,
       change_level = excluded.change_level,
       sig_changed = excluded.sig_changed`,
  ).run(
    args.prevRevision ?? null,
    args.nextRevision ?? null,
    commitId(db, args.repoId, args.commitSha),
    args.entityId,
    args.changeLevel,
    args.sigChanged ? 1 : 0,
  );
}

/**
 * 候選池：候選陣列 + id → 觀察值的對照。
 *
 * 回傳對照表而不是讓呼叫端從 id 字串切回座標。id 只是匹配器的不透明識別碼，
 * 一旦有人開始解析它，格式就變成隱性契約，跨檔案時加上血緣就會靜默壞掉。
 */
export interface CandidatePool {
  candidates: Candidate[];
  byId: Map<string, ObservedDeclaration>;
  exact: Map<string, Set<number>>;
}

/** 把觀察值轉成匹配器的候選。行號與 `revision` 記的是同一個算法。 */
export function buildPool(
  decls: ObservedDeclaration[],
  lineageOf: (o: ObservedDeclaration) => number,
  side: "prev" | "next",
): CandidatePool {
  const candidates: Candidate[] = [];
  const byId = new Map<string, ObservedDeclaration>();
  const exact = new Map<string, Set<number>>();
  for (const o of decls) {
    const lineageId = lineageOf(o);
    // 血緣必須進 id：跨檔案的候選池裡，同名同序號的宣告可能來自不同檔案。
    const id = `${side}\0${lineageId}\0${o.symbol}\0${o.occurrence}`;
    candidates.push({
      id,
      lineageId,
      qualifiedName: o.symbol,
      // disambiguator 恆為 NULL：同名宣告交由 bucket 唯一性與內容導向的層級處理，
      // 不用 occurrence 序號偷渡位置身份。
      kind: o.kind,
      hashes: o.hashes,
      signature: o.signature,
      path: o.path,
      startIndex: o.node.startIndex,
      ...lineRange(o),
    });
    byId.set(id, o);
    exact.set(id, o.exactNgrams);
  }
  return { candidates, byId, exact };
}

/**
 * 對兩個候選池跑一次匹配。
 *
 * hunk 只有在 prev 確實是 next 的父時才成立——hunk 描述的是「相對第一父」的差異，
 * 拿到非父子的兩點之間會算出錯誤的位置。空陣列的血緣不建鍵：零列代表
 * 「沒有 hunk 證據」（合併、二進位），不是「沒有改動」。
 */
export function matchPools(
  prev: CandidatePool,
  next: CandidatePool,
  hunksByLineage: ReadonlyMap<number, DiffHunk[]>,
) {
  const usable = new Map<number, DiffHunk[]>();
  for (const [lineageId, hunks] of hunksByLineage) {
    if (hunks.length > 0) usable.set(lineageId, hunks);
  }
  return matchLadder(prev.candidates, next.candidates, {
    verify: (p, n) => exactJaccard(prev.exact.get(p.id)!, next.exact.get(n.id)!),
    ...(usable.size > 0 ? { hunksByLineage: usable } : {}),
  });
}

export { changeLevel };

/**
 * 依 `revision_change` 重算每個 entity 的 `death_commit_id`。
 *
 * **`entity.death_commit_id` 是衍生欄位，不是獨立事實。** 真相在
 * `revision_change` 的 `death` 列上。原本兩個 pass 各自在寫死亡時就地更新，
 * 而且帶著 `AND death_commit_id IS NULL`——那條件本來是防覆寫，實際效果卻是
 * **宣告死而復生時死亡點永遠停在第一次**。
 *
 * 實測 vuejs/core：1,632 個有死亡紀錄的 entity 裡有 **176 個（10.8%）的死亡點
 * 早於它自己最後一個 revision**；`Vue` 死在 topo 108，卻一路活到 topo 356，
 * 中間還從 `packages/vue/src/index.ts` 搬到 `packages/vue-compat/src/index.ts`。
 * 後果是 **44 條 A 級迂迴是假的**——那些程式碼後來還活著，而且 `duration_days`
 * 被算成 0 天。remix 同型 69 條。**兩套黃金語料都是 0，所以它活到現在。**
 *
 * 判準：**最後一次 `death` 必須晚於最後一個 revision**，這個 entity 才算死了。
 * 死亡那顆 commit 不會有 revision（`writeChange` 的 death 只掛 `prevRevision`），
 * 所以「晚於」是嚴格的。復活過的一律回到 NULL。
 *
 * 放在 pass 結尾整批算，而不是逐次改動時更新：一來走訪順序與續跑都不影響結果，
 * 二來它會**順手修好舊資料庫**，不必為了這個修正逼所有人重建索引。
 */
export function reconcileEntityDeaths(db: DatabaseSync, repoId: number): number {
  const changed = db.prepare(
    `UPDATE entity SET death_commit_id = (
       SELECT d.commit_id
         FROM revision_change d
         JOIN git_commit dg ON dg.id = d.commit_id
        WHERE d.entity_id = entity.id AND d.change_level = 'death'
          AND dg.topo_order > COALESCE(
                (SELECT MAX(g.topo_order) FROM revision r
                   JOIN git_commit g ON g.id = r.commit_id
                  WHERE r.entity_id = entity.id), -1)
        ORDER BY dg.topo_order DESC
        LIMIT 1)
     WHERE repo_id = ?`,
  ).run(repoId);
  return Number(changed.changes);
}
