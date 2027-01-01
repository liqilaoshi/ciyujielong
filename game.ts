// 接龙判定引擎：规则层 → HSK词典层 → 待老师确认层（AI疑难词判定待接入）
import { LEX } from "./lexicon";

export interface WordEntry {
  word: string;
  pinyin: string;
  level: number;
}

export const byWord = new Map<string, WordEntry>();
export const byFirstChar = new Map<string, WordEntry[]>();
for (const [word, pinyin, level] of LEX) {
  const e = { word, pinyin, level };
  if (!byWord.has(word)) byWord.set(word, e);
  const first = word[0] ?? "";
  const arr = byFirstChar.get(first);
  if (arr) arr.push(e);
  else byFirstChar.set(first, [e]);
}

/** 以该字开头的多字词数量（可继续接龙的丰富程度） */
export function continuationCount(ch: string): number {
  const arr = byFirstChar.get(ch) ?? [];
  return arr.filter((e) => e.word.length > 1).length;
}

const FINALS = [
  "iang", "iong", "uang", "ueng", "ian", "iao", "iou", "uan", "uai", "uei", "uen", "ang", "eng", "ing", "ong",
  "ia", "ie", "iu", "in", "ua", "uo", "ui", "un", "ve", "vn", "ai", "ei", "ao", "ou", "an", "en", "er",
  "a", "o", "e", "i", "u", "v",
];
const INITIALS = ["zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "j", "q", "x", "r", "z", "c", "s", "y", "w"];

export function toneless(pinyin: string): string {
  return pinyin
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ü/g, "v")
    .replace(/Ü/g, "V")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
}

/** 取拼音第一个音节（无声调），如 Hànyǔ -> han */
export function firstSyllable(pinyin: string): string {
  const s = toneless(pinyin.split(/[-'’\s]/)[0] ?? "");
  let rest = s;
  let initial = "";
  for (const ini of INITIALS) {
    if (rest.startsWith(ini)) {
      // y/w 后跟元音时整体处理仍可匹配韵母
      initial = ini;
      rest = rest.slice(ini.length);
      break;
    }
  }
  for (const fin of FINALS) {
    if (rest.startsWith(fin)) return initial + fin;
  }
  return s;
}

/** 某个汉字的读音（无声调音节集合），来自单字词与以它开头的词 */
const charReadings = new Map<string, Set<string>>();
for (const e of byWord.values()) {
  const first = e.word[0] ?? "";
  let set = charReadings.get(first);
  if (!set) {
    set = new Set();
    charReadings.set(first, set);
  }
  set.add(firstSyllable(e.pinyin));
}
export function readingsOf(ch: string): Set<string> {
  return charReadings.get(ch) ?? new Set();
}

/** 末字读音：优先用当前词拼音的最后一个音节近似——用末字自身读音集合即可 */
export function isHomophoneStart(word: string, targetChar: string): boolean {
  const entry = byWord.get(word);
  const syl = entry ? firstSyllable(entry.pinyin) : "";
  if (!syl) return false;
  return readingsOf(targetChar).has(syl);
}

export type JudgeResult =
  | "pass"
  | "pending"
  | "wrong_start"
  | "duplicate"
  | "not_in_dict"
  | "too_short";

export interface Judgement {
  result: JudgeResult;
  entry: WordEntry | null;
  message: string;
  homophone: boolean;
}

export function judge(
  rawWord: string,
  targetChar: string,
  usedWords: Set<string>,
  mode: "easy" | "challenge",
): Judgement {
  const word = rawWord.replace(/[^\u4e00-\u9fff]/g, "");
  if (!word) return { result: "too_short", entry: null, message: "没有听清词语，请再说一次。", homophone: false };
  const entry = byWord.get(word) ?? null;
  const first = word[0] ?? "";
  const sameChar = first === targetChar;
  const homophone = !sameChar && mode === "easy" && isHomophoneStart(word, targetChar);
  if (!sameChar && !homophone) {
    return {
      result: "wrong_start",
      entry,
      message: `「${word}」不是以「${targetChar}」${mode === "easy" ? "或同音字" : ""}开头的。`,
      homophone: false,
    };
  }
  if (usedWords.has(word)) {
    return { result: "duplicate", entry, message: `「${word}」已经用过了，不能重复。`, homophone };
  }
  if (mode === "challenge" && word.length < 2) {
    return { result: "too_short", entry, message: "挑战模式必须说多字词。", homophone };
  }
  if (entry) {
    return {
      result: "pass",
      entry,
      message: homophone ? `同音接龙成功！「${word}」${entry.pinyin} · HSK ${entry.level}级` : `接上了！「${word}」${entry.pinyin} · HSK ${entry.level}级`,
      homophone,
    };
  }
  // 词典外：容易模式待老师确认继续；挑战模式不通过
  if (mode === "easy" && word.length >= 2 && word.length <= 4) {
    return {
      result: "pending",
      entry: null,
      message: `「${word}」不在HSK词表中，先记为“待老师确认”，游戏继续！`,
      homophone,
    };
  }
  return {
    result: "not_in_dict",
    entry: null,
    message: `「${word}」不在HSK词表中，挑战模式不通过。`,
    homophone,
  };
}

export function scoreFor(
  word: string,
  level: number,
  result: JudgeResult,
  remainingSec: number,
  usedHelp: boolean,
): number {
  if (result !== "pass" && result !== "pending") return 0;
  const speed = Math.max(0, Math.min(10, Math.round(remainingSec / 3)));
  let base: number;
  if (result === "pending") base = 6;
  else if (word.length === 1) base = 4;
  else base = 10 + level * 2 + (word.length - 1) * 5;
  const nextOptions = continuationCount(word.slice(-1));
  const risk = nextOptions === 0 ? 0 : nextOptions <= 3 ? 15 : nextOptions <= 10 ? 8 : nextOptions <= 25 ? 4 : 0;
  const total = base + speed + risk;
  return usedHelp ? Math.max(2, Math.round(total / 2)) : total;
}

function shuffled<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i] as T;
    a[i] = a[j] as T;
    a[j] = t;
  }
  return a;
}

/** 起始词：多字、等级内、末字可继续接（后续选择多） */
export function pickStartWord(hskMax: number): WordEntry {
  const pool = [...byWord.values()].filter(
    (e) => e.word.length >= 2 && e.level <= Math.min(hskMax, 4) && continuationCount(e.word.slice(-1)) >= 20,
  );
  const pick = shuffled(pool)[0] ?? { word: "汉语", pinyin: "Hànyǔ", level: 1 };
  return pick;
}

/** 求助候选：3个可接词语，优先末字可继续、等级适中、难度有梯度 */
export function helpCandidates(
  targetChar: string,
  usedWords: Set<string>,
  hskMax: number,
): WordEntry[] {
  let pool = (byFirstChar.get(targetChar) ?? []).filter(
    (e) => e.word.length >= 2 && !usedWords.has(e.word),
  );
  if (pool.length < 3) {
    // 同音补充
    const readings = readingsOf(targetChar);
    const extra = [...byWord.values()].filter(
      (e) =>
        e.word.length >= 2 &&
        !usedWords.has(e.word) &&
        e.word[0] !== targetChar &&
        readings.has(firstSyllable(e.pinyin)),
    );
    pool = [...pool, ...extra];
  }
  const scored = pool.map((e) => ({
    e,
    s:
      (continuationCount(e.word.slice(-1)) >= 8 ? 3 : continuationCount(e.word.slice(-1)) > 0 ? 1 : -3) +
      (e.level <= hskMax ? 2 : e.level === hskMax + 1 ? 0 : -2) +
      Math.random() * 2,
  }));
  scored.sort((a, b) => b.s - a.s);
  const top = scored.slice(0, 12).map((x) => x.e);
  // 尽量等级有梯度
  const picked: WordEntry[] = [];
  for (const e of shuffled(top)) {
    if (picked.length >= 3) break;
    if (!picked.some((p) => p.word === e.word)) picked.push(e);
  }
  return picked.sort((a, b) => a.level - b.level);
}

/** 电脑对手选词；返回 null 表示电脑接不上（坠落） */
export function computerMove(
  targetChar: string,
  usedWords: Set<string>,
  mode: "easy" | "challenge",
  hskMax: number,
  stepsDone: number,
): WordEntry | null {
  let pool = (byFirstChar.get(targetChar) ?? []).filter(
    (e) => e.word.length >= 2 && !usedWords.has(e.word) && e.level <= hskMax + 1,
  );
  if (mode === "easy" && pool.length === 0) {
    const readings = readingsOf(targetChar);
    pool = [...byWord.values()].filter(
      (e) => e.word.length >= 2 && !usedWords.has(e.word) && readings.has(firstSyllable(e.pinyin)),
    );
  }
  if (pool.length === 0) return null;
  // 电脑偶尔失误：挑战模式、步数越后越容易接不上，让学生有机会赢
  const failChance = mode === "challenge" ? 0.06 + stepsDone * 0.012 : 0.03 + stepsDone * 0.006;
  if (Math.random() < failChance) return null;
  const good = pool.filter((e) => continuationCount(e.word.slice(-1)) >= 5);
  const from = good.length > 0 && Math.random() < 0.8 ? good : pool;
  return shuffled(from)[0] ?? null;
}

/** 从语音识别文本里找候选词：先找词典中完整出现的词，再找以目标字/同音开头的片段 */
export function voiceCandidates(
  transcript: string,
  alternatives: string[],
  targetChar: string,
  usedWords: Set<string>,
  mode: "easy" | "challenge",
): { word: string; entry: WordEntry | null }[] {
  const texts = [transcript, ...alternatives];
  const found = new Map<string, WordEntry | null>();
  for (const text of texts) {
    const clean = text.replace(/[^\u4e00-\u9fff]/g, "");
    // 词典词完整出现在识别文本中（取最长优先）
    for (let len = Math.min(4, clean.length); len >= 1; len--) {
      for (let i = 0; i + len <= clean.length; i++) {
        const sub = clean.slice(i, i + len);
        const entry = byWord.get(sub);
        if (entry && (sub[0] === targetChar || (mode === "easy" && isHomophoneStart(sub, targetChar)))) {
          if (!found.has(sub)) found.set(sub, entry);
        }
      }
      if (found.size > 0 && len <= 2) break;
    }
    // 识别文本本身（2-4字）作为待确认候选
    if (clean.length >= 2 && clean.length <= 4 && clean[0] === targetChar && !found.has(clean)) {
      found.set(clean, byWord.get(clean) ?? null);
    }
  }
  return [...found.entries()]
    .filter(([w]) => !usedWords.has(w))
    .slice(0, 4)
    .map(([word, entry]) => ({ word, entry }));
}

export const DESTINATION_BY_STEPS: Record<number, { id: string; name: string; hint: string }> = {
  10: { id: "greatwall", name: "云海长城", hint: "热身之旅 · 终点有惊喜" },
  15: { id: "panda", name: "熊猫乐园", hint: "深入浓雾 · 惊喜更特别" },
  20: { id: "shanghai", name: "上海夜景", hint: "最长征途 · 终极惊喜" },
};
