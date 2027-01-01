// 独立站 API 客户端：三种运行模式自动切换（优先级从上到下）。
// 1) Supabase 模式（主推）：config.js 填了 supabaseUrl + supabaseAnonKey。
//    GitHub Pages 前端 + Supabase 后端：双人同步走 Realtime 广播通知 + 轮询兜底，
//    教师后台用 Supabase Auth 教师账号登录。anon key 是公开钥匙，可以进仓库；
//    service_role key 绝不进前端和 GitHub。
// 2) Node 后端模式（可选）：config.js 填了 apiBase，或页面与后端同源托管。
//    教师后台用服务器环境变量 TEACHER_PASSWORD 登录。
// 3) 纯静态降级模式：未配置任何后端时自动进入。
//    单人对电脑可完整游玩，教师数据只存在这台浏览器本地（可导出 CSV）；
//    双人在线需要后端，会给出明确提示。

// @ts-expect-error 共用逻辑为纯 JS 模块（前后端同一份规则）
import * as logic from "../shared/room-logic.mjs";

export interface RoomPlayer {
  seat: number;
  codeName: string;
  isComputer: boolean;
  score: number;
  stepsDone: number;
  helpsLeft: number;
  state: string;
  lastSeenAt: number;
}

export interface RoomTurn {
  seq: number;
  seat: number;
  codeName: string;
  targetChar: string;
  word: string;
  pinyin: string;
  level: number;
  result: string;
  score: number;
  usedHelp: boolean;
  elapsedMs: number;
  recognizedText: string;
  inputMethod: string;
  createdAt: number;
}

export interface Room {
  code: string;
  mode: "easy" | "challenge";
  stepsTarget: number;
  hskMax: number;
  allowText: boolean;
  solo: boolean;
  status: "waiting" | "playing" | "finished";
  currentWord: string;
  currentPinyin: string;
  currentLevel: number;
  currentSeat: number;
  turnStartedAt: number;
  winnerSeat: number | null;
  continueState: "none" | "choice" | "continuing" | "ended";
  completionBonus: number;
  endReason: string;
  destination: string;
  createdAt: number;
  players: RoomPlayer[];
  turns: RoomTurn[];
  serverNow: number;
}

export interface TeacherRoom {
  code: string;
  mode: string;
  stepsTarget: number;
  hskMax: number;
  solo: boolean;
  status: string;
  winnerSeat: number | null;
  continueState: string;
  completionBonus: number;
  endReason: string;
  destination: string;
  createdAt: number;
  players: Array<{
    seat: number;
    codeName: string;
    isComputer: boolean;
    score: number;
    stepsDone: number;
    state: string;
  }>;
  turns: RoomTurn[];
}

declare global {
  interface Window {
    __WORDCHAIN_CONFIG__?: { apiBase?: string; supabaseUrl?: string; supabaseAnonKey?: string };
  }
}

const cfg = window.__WORDCHAIN_CONFIG__ ?? {};
const configuredBase = (cfg.apiBase ?? "").trim().replace(/\/$/, "");
const supabaseUrl = (cfg.supabaseUrl ?? "").trim().replace(/\/$/, "");
const supabaseAnonKey = (cfg.supabaseAnonKey ?? "").trim();

type Mode = { kind: "supabase" } | { kind: "api"; base: string } | { kind: "local" };
let modePromise: Promise<Mode> | null = null;

function resolveMode(): Promise<Mode> {
  modePromise ??= (async (): Promise<Mode> => {
    if (supabaseUrl && supabaseAnonKey) return { kind: "supabase" };
    if (configuredBase) return { kind: "api", base: configuredBase };
    // GitHub Pages / 本地文件打开且未配置后端：直接进入纯静态降级模式
    if (location.hostname.endsWith(".github.io") || location.protocol === "file:") {
      return { kind: "local" };
    }
    // 未配置 apiBase 时探测同源后端（后端同进程托管前端的情况）
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch("/api/health", { signal: ctrl.signal });
      window.clearTimeout(timer);
      if (res.ok) return { kind: "api", base: "" };
    } catch {
      /* 没有同源后端，进入本地模式 */
    }
    return { kind: "local" };
  })();
  return modePromise;
}

export async function getModeKind(): Promise<"supabase" | "api" | "local"> {
  return (await resolveMode()).kind;
}

// ---------- 纯静态本地数据（localStorage） ----------
const LOCAL_DB_KEY = "wordchain-local-db";
type LocalDb = ReturnType<typeof logic.emptyDb>;
function loadLocalDb(): LocalDb {
  try {
    const raw = localStorage.getItem(LOCAL_DB_KEY);
    if (raw) return { ...logic.emptyDb(), ...(JSON.parse(raw) as LocalDb) };
  } catch {
    /* 数据损坏时从空开始 */
  }
  return logic.emptyDb();
}
function saveLocalDb(db: LocalDb) {
  try {
    localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(db));
  } catch {
    /* 存储空间不足时静默，游戏本身仍可继续 */
  }
}
function localCall<T>(fn: (db: LocalDb) => T): T {
  const db = loadLocalDb();
  const result = fn(db) as T;
  saveLocalDb(db);
  return result;
}

const DUO_NEEDS_BACKEND =
  "双人在线需要后端服务器：当前是纯静态模式（没有连接后端），只能单人练习对电脑。老师按 README 部署后端并在 config.js 填好地址后，即可双人对战。";

// ---------- 后端请求 ----------
async function post<T>(base: string, path: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const teacherToken = sessionStorage.getItem("wordchain-teacher-token");
  if (teacherToken) headers.authorization = `Bearer ${teacherToken}`;
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || data === null) {
    throw new Error(data?.error ?? `请求失败（${res.status}），请检查网络后重试。`);
  }
  return data;
}

// ---------- Supabase RPC ----------
async function supabaseRpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const teacherToken = sessionStorage.getItem("wordchain-supabase-token");
  const res = await fetch(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      apikey: supabaseAnonKey,
      authorization: `Bearer ${teacherToken || supabaseAnonKey}`,
    },
    body: JSON.stringify(args),
  });
  const data = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok || data === null) {
    throw new Error(data?.message ?? `请求失败（${res.status}），请检查网络后重试。`);
  }
  return data;
}

// Supabase Realtime 订阅：房间变化时数据库广播极简通知（只有房间码），
// 收到后回调刷新房间状态；连接失败不影响游戏，前端轮询兜底。
export function subscribeRoom(code: string, onChange: () => void): () => void {
  if (!supabaseUrl || !supabaseAnonKey) return () => undefined;
  let closed = false;
  let ws: WebSocket | null = null;
  let heartbeat = 0;
  let ref = 0;
  try {
    const wsUrl = `${supabaseUrl.replace(/^http/, "ws")}/realtime/v1/websocket?apikey=${encodeURIComponent(supabaseAnonKey)}&vsn=1.0.0`;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      if (closed || !ws) return;
      ws.send(JSON.stringify({
        topic: `realtime:room:${code.toUpperCase()}`,
        event: "phx_join",
        payload: { config: { broadcast: { self: false }, presence: { key: "" }, postgres_changes: [] } },
        ref: String(++ref),
      }));
      heartbeat = window.setInterval(() => {
        try {
          ws?.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(++ref) }));
        } catch { /* ignore */ }
      }, 25000);
    };
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(String(e.data)) as { event?: string };
        if (msg.event === "broadcast") onChange();
      } catch { /* ignore */ }
    };
    ws.onerror = () => undefined; // 失败静默，轮询兜底
  } catch {
    return () => undefined;
  }
  return () => {
    closed = true;
    window.clearInterval(heartbeat);
    try { ws?.close(); } catch { /* ignore */ }
  };
}

async function call<T>(
  name: string,
  args: unknown,
  local: () => T,
  supa?: { fn: string; args: Record<string, unknown> },
): Promise<T> {
  const mode = await resolveMode();
  if (mode.kind === "local") return local();
  if (mode.kind === "supabase") {
    if (!supa) throw new Error("当前模式不支持此操作。");
    return supabaseRpc<T>(supa.fn, supa.args);
  }
  return post<T>(mode.base, `/api/${name}`, args);
}

export const api = {
  createRoom: (args: {
    codeName: string;
    mode: "easy" | "challenge";
    stepsTarget: 10 | 15 | 20;
    hskMax: number;
    allowText: boolean;
    solo: boolean;
    startWord: string;
    startPinyin: string;
    startLevel: number;
    destination: string;
  }) =>
    call<{ code: string; seat: number; token: string; computerToken: string | null }>(
      "createRoom",
      args,
      () => {
        if (!args.solo) throw new Error(DUO_NEEDS_BACKEND);
        return localCall((db) => logic.createRoom(db, args));
      },
      { fn: "wc_create_room", args: {
        p_code_name: args.codeName, p_mode: args.mode, p_steps_target: args.stepsTarget,
        p_hsk_max: args.hskMax, p_allow_text: args.allowText, p_solo: args.solo,
        p_start_word: args.startWord, p_start_pinyin: args.startPinyin,
        p_start_level: args.startLevel, p_destination: args.destination,
      } },
    ),

  joinRoom: (args: { code: string; codeName: string }) =>
    call<{ ok: boolean; seat: number | null; token: string | null; error: string | null }>(
      "joinRoom",
      args,
      () => ({ ok: false, seat: null, token: null, error: DUO_NEEDS_BACKEND }),
      { fn: "wc_join_room", args: { p_code: args.code, p_code_name: args.codeName } },
    ),

  getRoom: (args: { code: string }) =>
    call<{ room: Room | null }>("getRoom", args, () =>
      localCall((db) => ({ room: logic.getRoom(db, args).room as Room | null })),
      { fn: "wc_get_room", args: { p_code: args.code } },
    ),

  ping: (args: { code: string; token: string }) =>
    call<{ ok: boolean }>("ping", args, () => localCall((db) => logic.ping(db, args)),
      { fn: "wc_ping", args: { p_code: args.code, p_token: args.token } }),

  useHelp: (args: { code: string; token: string }) =>
    call<{ ok: boolean; helpsLeft: number }>("useHelp", args, () =>
      localCall((db) => logic.useHelp(db, args)),
      { fn: "wc_use_help", args: { p_code: args.code, p_token: args.token } },
    ),

  submitTurn: (args: {
    code: string;
    token: string;
    word: string;
    pinyin: string;
    level: number;
    result: "pass" | "pending" | "wrong_start" | "duplicate" | "not_in_dict" | "timeout" | "too_short";
    score: number;
    usedHelp: boolean;
    elapsedMs: number;
    recognizedText: string;
    inputMethod: "voice" | "text" | "help" | "computer" | "system";
  }) =>
    call<{ ok: boolean; error: string | null; room: Room | null }>("submitTurn", args, () =>
      localCall((db) => logic.submitTurn(db, args) as { ok: boolean; error: string | null; room: Room | null }),
      { fn: "wc_submit_turn", args: {
        p_code: args.code, p_token: args.token, p_word: args.word, p_pinyin: args.pinyin,
        p_level: args.level, p_result: args.result, p_score: args.score,
        p_used_help: args.usedHelp, p_elapsed_ms: args.elapsedMs,
        p_recognized_text: args.recognizedText, p_input_method: args.inputMethod,
      } },
    ),

  surrender: (args: { code: string; token: string }) =>
    call<{ ok: boolean }>("surrender", args, () => localCall((db) => logic.surrender(db, args)),
      { fn: "wc_surrender", args: { p_code: args.code, p_token: args.token } }),

  claimOpponentGone: (args: { code: string; token: string }) =>
    call<{ ok: boolean; error: string | null }>("claimOpponentGone", args, () =>
      localCall((db) => logic.claimOpponentGone(db, args)),
      { fn: "wc_claim_opponent_gone", args: { p_code: args.code, p_token: args.token } },
    ),

  chooseContinue: (args: { code: string; token: string }) =>
    call<{ ok: boolean; error: string | null; room: Room | null }>("chooseContinue", args, () =>
      localCall((db) => logic.chooseContinue(db, args) as { ok: boolean; error: string | null; room: Room | null }),
      { fn: "wc_choose_continue", args: { p_code: args.code, p_token: args.token } },
    ),

  endNow: (args: { code: string; token: string }) =>
    call<{ ok: boolean; error: string | null; room: Room | null }>("endNow", args, () =>
      localCall((db) => logic.endNow(db, args) as { ok: boolean; error: string | null; room: Room | null }),
      { fn: "wc_end_now", args: { p_code: args.code, p_token: args.token } },
    ),

  teacherLogin: async (args: { email?: string; password: string }) => {
    const mode = await resolveMode();
    if (mode.kind === "local") return { ok: true, error: null };
    if (mode.kind === "supabase") {
      if (!args.email?.trim()) return { ok: false, error: "请输入教师账号邮箱。" };
      const res = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: { "content-type": "application/json", apikey: supabaseAnonKey },
        body: JSON.stringify({ email: args.email.trim(), password: args.password }),
      });
      const data = (await res.json().catch(() => null)) as
        | { access_token?: string; error_description?: string; msg?: string }
        | null;
      if (!res.ok || !data?.access_token) {
        return { ok: false, error: "教师账号或密码不正确，请重试。（账号需先在 Supabase 控制台创建，并加入教师白名单表）" };
      }
      sessionStorage.setItem("wordchain-supabase-token", data.access_token);
      return { ok: true, error: null };
    }
    const res = await post<{ ok: boolean; error: string | null; token?: string }>(
      mode.base,
      "/api/teacherLogin",
      args,
    );
    if (res.ok && res.token) sessionStorage.setItem("wordchain-teacher-token", res.token);
    return { ok: res.ok, error: res.error };
  },

  teacherData: (args: { limit: number }) =>
    call<{ denied: boolean; rooms: TeacherRoom[]; local?: boolean }>("teacherData", args, () => ({
      denied: false,
      local: true,
      rooms: localCall((db) => logic.teacherRooms(db, args.limit) as TeacherRoom[]),
    }), { fn: "wc_teacher_data", args: { p_limit: args.limit } }),
};
