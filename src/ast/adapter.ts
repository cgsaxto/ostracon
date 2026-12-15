/**
 * tree-sitter → SynNode 的 adapter。
 *
 * ⚠️ 這是整個 Day 3 唯一沒有被測試覆蓋的檔案。
 * 開發環境的 npm 被封鎖，web-tree-sitter 裝不起來，所以這層映射只有型別檢查，
 * 沒有實際執行過。請務必第一件事就是拿真實檔案跑 `verifyAdapter` 驗證。
 *
 * 相對地，hash.ts / bindings.ts / profiles 的核心邏輯已有手工樹測試覆蓋——
 * 把雜湊層寫成對 SynNode 操作而非直接吃 tree-sitter，就是為了讓
 * 「裝不了解析器」不會連帶讓核心邏輯無法驗證。
 */
import { Buffer } from "node:buffer";
import type { LanguageProfile, SynNode } from "./types.ts";

/** web-tree-sitter 的最小介面，避免在型別層綁死版本 */
interface TsNode {
  type: string;
  isNamed: boolean;
  text: string;
  startIndex: number;
  endIndex: number;
  childCount: number;
  child(i: number): TsNode | null;
  fieldNameForChild(i: number): string | null;
}

/**
 * 把 tree-sitter 節點轉成 SynNode。
 *
 * 三個容易踩到的點：
 *  1. 必須用 child() 走「全部」子節點，不是 namedChild()——token 層需要
 *     標點與關鍵字，只有 shape 層才過濾具名節點。
 *  2. fieldNameForChild 是由父節點查詢的，不是節點自身的屬性。
 *  3. startIndex/endIndex 是 UTF-16 碼元位移，不是位元組。原始碼含非 ASCII
 *     時（中文註解、emoji）拿去 slice Buffer 會錯位。這裡一律以 JS 字串
 *     為單位處理，schema 的 byte_start/byte_end 要在寫入前換算。
 */
export function toSynNode(n: TsNode, fieldName?: string): SynNode {
  const children: SynNode[] = [];
  for (let i = 0; i < n.childCount; i++) {
    const c = n.child(i);
    if (!c) continue;
    children.push(toSynNode(c, n.fieldNameForChild(i) ?? undefined));
  }
  return {
    type: n.type,
    fieldName,
    isNamed: n.isNamed,
    text: n.text,
    startIndex: n.startIndex,
    endIndex: n.endIndex,
    children,
  };
}

/**
 * 把 SynNode 的 JS 字串座標轉成 schema revision.byte_start/byte_end 所需的
 * UTF-8 byte offset。只需對即將持久化的 declaration 呼叫，不必轉整棵樹。
 */
export function utf8ByteRange(
  node: SynNode,
  source: string,
): { startByte: number; endByte: number } {
  return {
    startByte: Buffer.byteLength(source.slice(0, node.startIndex), "utf8"),
    endByte: Buffer.byteLength(source.slice(0, node.endIndex), "utf8"),
  };
}

/**
 * 包裝節點（Python 的 `decorated_definition`）→ 它包住的那個宣告。
 * 不是包裝就回 `undefined`。
 *
 * **這件事有三個地方要問，所以只能有一份答案。** 實體節點取包裝（範圍含裝飾器），
 * 但「哪個名字是這個宣告自己的」要問被包裝的那一層——`extractDeclarations` 問過，
 * `collectBindings` 與 `declarationName` 原本沒問，於是帶裝飾器的宣告把自己的
 * 名字當成區域繫結收走了（實測 psf/requests HEAD 807 個宣告裡的 137 個）。
 */
export function unwrapDeclaration(
  node: SynNode,
  profile: LanguageProfile,
): SynNode | undefined {
  const field = profile.declarationWrappers.get(node.type);
  if (field === undefined) return undefined;
  return node.children.find((c) => c.fieldName === field);
}

/**
 * 從一棵檔案樹中抽出所有宣告。
 *
 * `const Foo = () => {}` 這種要特別處理：declarationTypes 含 variable_declarator，
 * 但只有 value 是函式或類別時才算一個實體，否則普通的 const 也會被當成宣告。
 *
 * **那條判定原本寫死在這裡**（節點型別 `variable_declarator`、欄位名 `value`、
 * 四個 TS/JS 專屬的函式節點型別全部是字面值），而這一層照定義是語言中立的。
 * 現在改由 `profile.valueBearingDeclarations` 描述，Python 留 undefined。
 */
export function extractDeclarations(
  root: SynNode,
  profile: LanguageProfile,
): Array<{ node: SynNode; qualifiedName: string; kind: string }> {
  const out: Array<{ node: SynNode; qualifiedName: string; kind: string }> = [];
  const valueBearing = profile.valueBearingDeclarations;

  const nameOf = (n: SynNode): string | undefined =>
    n.children.find((c) => c.fieldName === profile.nameField)?.text;

  const bearsFunction = (n: SynNode): boolean => {
    if (valueBearing === undefined || !valueBearing.types.has(n.type)) return true;
    const v = n.children.find((c) => c.fieldName === valueBearing.valueField);
    return v !== undefined && valueBearing.functionTypes.has(v.type);
  };

  const walk = (n: SynNode, prefix: string) => {
    // 名稱與 kind 取自被包裝的宣告，**節點本身取包裝**——實體的位元組範圍
    // 因此含裝飾器，`@property` 換掉才看得見。
    const inner = unwrapDeclaration(n, profile);
    const named = inner ?? n;
    if (profile.declarationTypes.has(named.type)) {
      const name = nameOf(named);
      if (name && bearsFunction(named)) {
        const qualified = prefix ? `${prefix}.${name}` : name;
        out.push({ node: n, qualifiedName: qualified, kind: named.type });
        // 從 `named` 的子節點往下走，不是從 `n`：否則被包裝的那個宣告會被
        // 當成自己的子宣告再抽一次，變成 `C.size.size`。
        // 裝飾器本身不含宣告（它是運算式），跳過它不會漏掉東西。
        for (const c of named.children) walk(c, qualified);
        return;
      }
    }
    for (const c of n.children) walk(c, prefix);
  };

  walk(root, "");
  return out;
}

/**
 * adapter 自檢。第一次接上 tree-sitter 時務必跑它。
 *
 * 檢查三件事：欄位名有被填上、匿名節點有被保留、位移能還原原始文字。
 * 這三項任何一項壞掉，四層雜湊都會靜默地錯——而且錯得很難察覺，
 * 因為雜湊本來就是不可讀的。
 */
export function verifyAdapter(root: SynNode, source: string): string[] {
  const problems: string[] = [];
  let anonymous = 0;
  let withField = 0;
  let total = 0;

  const walk = (n: SynNode) => {
    total++;
    if (!n.isNamed) anonymous++;
    if (n.fieldName) withField++;
    const slice = source.slice(n.startIndex, n.endIndex);
    if (slice !== n.text) {
      problems.push(
        `Offset/text mismatch @${n.type} [${n.startIndex},${n.endIndex}]: ` +
          `slice=${JSON.stringify(slice.slice(0, 40))} text=${JSON.stringify(n.text.slice(0, 40))}`,
      );
    }
    for (const c of n.children) walk(c);
  };
  walk(root);

  if (anonymous === 0) {
    problems.push("No anonymous nodes found — likely used namedChild() instead of child(), which drops punctuation and keywords from the token layer");
  }
  if (withField === 0) {
    problems.push("No field names found — fieldNameForChild is not wired up, which drops role distinctions in the shape layer");
  }
  if (total < 2) problems.push("Syntax tree has only a single node; parsing may have failed");
  return problems;
}
