// 汉语词语接龙游戏 — 独立站后端（Node.js，零第三方依赖）
// 功能：房间/回合 API、教师后台密码校验、（可选）托管前端静态文件 dist/。
// 前端可单独部署到 GitHub Pages，通过 config.js 的 apiBase 指向本服务；
// 也可以把 dist/ 放在本服务同目录，一个进程同时提供网页和 API。
//
// 环境变量：
//   PORT              监听端口（默认 3000，托管平台通常会自动注入）
//   HOST              监听地址（默认 0.0.0.0）
//   DATA_DIR          数据目录（默认 ./data，内含 db.json，务必做持久化/备份）
//   TEACHER_PASSWORD  教师后台密码；未设置时教师后台禁用（启动日志会警告）
//   ALLOWED_ORIGINS   CORS 白名单，逗号分隔，如 https://你的用户名.github.io
//                     未设置时允许所有来源（方便先跑通，正式上线建议设置）
//   DEEPSEEK_API_KEY  预留：AI 疑难词判定尚未接入，当前版本不会读取或使用它。
//                     将来接入时只在服务器端使用，绝不要写进前端或 GitHub 仓库。

import { createServer } from "node:http";
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync } from "node:fs";
import { join, extname, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import * as logic from "./shared/room-logic.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || join(ROOT, "data");
const DB_FILE = join(DATA_DIR, "db.json");
const DIST_DIR = join(ROOT, "dist");
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || "";
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ---------- 数据（文件型 JSON 数据库，原子写入，重启不丢） ----------
mkdirSync(DATA_DIR, { recursive: true });
let db = logic.emptyDb();
if (existsSync(DB_FILE)) {
  try {
    const parsed = JSON.parse(readFileSync(DB_FILE, "utf8"));
    if (parsed && Array.isArray(parsed.rooms)) db = { ...logic.emptyDb(), ...parsed };
  } catch (e) {
    console.error(`[警告] 数据文件 ${DB_FILE} 读取失败，将以空数据启动：`, e.message);
  }
}
let saveTimer = null;
function saveDb(immediate = false) {
  const write = () => {
    const tmp = `${DB_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(db));
    renameSync(tmp, DB_FILE);
  };
  if (immediate) return write();
  // 高频心跳等写入合并保存，避免频繁写盘
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { write(); } catch (e) { console.error("[警告] 保存数据失败：", e.message); }
  }, 500);
}
process.on("SIGTERM", () => { saveDb(true); process.exit(0); });
process.on("SIGINT", () => { saveDb(true); process.exit(0); });

// ---------- 教师登录会话 ----------
const teacherSessions = new Map(); // token -> 过期时间戳
const loginAttempts = new Map(); // ip -> {count, resetAt}
function passwordMatches(input) {
  const a = createHash("sha256").update(String(input)).digest();
  const b = createHash("sha256").update(TEACHER_PASSWORD).digest();
  return timingSafeEqual(a, b);
}
function isTeacher(req) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const exp = teacherSessions.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { teacherSessions.delete(token); return false; }
  return true;
}

// ---------- 输入校验 ----------
const isStr = (v, min, max) => typeof v === "string" && v.trim().length >= min && v.length <= max;
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
function validate(name, a) {
  if (!a || typeof a !== "object") return "请求格式不正确";
  switch (name) {
    case "createRoom":
      if (!isStr(a.codeName, 1, 12)) return "玩家代号需为 1–12 个字";
      if (!["easy", "challenge"].includes(a.mode)) return "模式不正确";
      if (![10, 15, 20].includes(a.stepsTarget)) return "步数只能是 10/15/20";
      if (!isInt(a.hskMax, 1, 6)) return "HSK 上限不正确";
      if (typeof a.allowText !== "boolean" || typeof a.solo !== "boolean") return "参数不正确";
      if (!isStr(a.startWord, 1, 6) || !isStr(a.startPinyin, 0, 40)) return "起始词不正确";
      if (!isInt(a.startLevel, 0, 6) || !isStr(a.destination, 0, 20)) return "参数不正确";
      return null;
    case "joinRoom":
      if (!isStr(a.code, 4, 8) || !isStr(a.codeName, 1, 12)) return "房间码或代号不正确";
      return null;
    case "getRoom":
      return isStr(a.code, 4, 8) ? null : "房间码不正确";
    case "ping":
    case "useHelp":
    case "surrender":
    case "claimOpponentGone":
    case "chooseContinue":
    case "endNow":
      return isStr(a.code, 4, 8) && isStr(a.token, 1, 200) ? null : "参数不正确";
    case "submitTurn":
      if (!isStr(a.code, 4, 8) || !isStr(a.token, 1, 200)) return "参数不正确";
      if (!isStr(a.word, 0, 8) || !isStr(a.pinyin, 0, 40)) return "词语不正确";
      if (!isInt(a.level, 0, 6) || !isInt(a.score, 0, 200)) return "参数不正确";
      if (!["pass", "pending", "wrong_start", "duplicate", "not_in_dict", "timeout", "too_short"].includes(a.result))
        return "判定结果不正确";
      if (typeof a.usedHelp !== "boolean" || !isInt(a.elapsedMs, 0, 300000)) return "参数不正确";
      if (!isStr(a.recognizedText, 0, 60)) return "参数不正确";
      if (!["voice", "text", "help", "computer", "system"].includes(a.inputMethod)) return "输入方式不正确";
      return null;
    case "teacherLogin":
      return isStr(a.password, 1, 200) ? null : "请输入教师密码";
    case "teacherData":
      return a.limit === undefined || isInt(a.limit, 1, 200) ? null : "参数不正确";
    default:
      return "未知接口";
  }
}

// ---------- API 处理 ----------
function handleApi(name, args, req) {
  switch (name) {
    case "createRoom": { const r = logic.createRoom(db, { ...args, codeName: args.codeName.trim() }); saveDb(true); return r; }
    case "joinRoom": { const r = logic.joinRoom(db, { ...args, codeName: args.codeName.trim() }); saveDb(true); return r; }
    case "getRoom": { const { room, changed } = logic.getRoom(db, args); if (changed) saveDb(true); return { room }; }
    case "ping": { const r = logic.ping(db, args); saveDb(); return r; }
    case "useHelp": { const r = logic.useHelp(db, args); saveDb(true); return r; }
    case "submitTurn": { const r = logic.submitTurn(db, args); saveDb(true); return r; }
    case "surrender": { const r = logic.surrender(db, args); saveDb(true); return r; }
    case "claimOpponentGone": { const r = logic.claimOpponentGone(db, args); saveDb(true); return r; }
    case "chooseContinue": { const r = logic.chooseContinue(db, args); saveDb(true); return r; }
    case "endNow": { const r = logic.endNow(db, args); saveDb(true); return r; }
    case "teacherLogin": {
      if (!TEACHER_PASSWORD)
        return { ok: false, error: "教师后台未启用：服务器尚未设置 TEACHER_PASSWORD，请按 README 设置后重启服务。" };
      const ip = req.socket.remoteAddress || "unknown";
      const now = Date.now();
      const rec = loginAttempts.get(ip);
      if (rec && now < rec.resetAt && rec.count >= 10)
        return { ok: false, error: "尝试次数过多，请 1 分钟后再试。" };
      if (!passwordMatches(args.password)) {
        const next = rec && now < rec.resetAt ? rec : { count: 0, resetAt: now + 60000 };
        next.count += 1;
        loginAttempts.set(ip, next);
        return { ok: false, error: "教师密码不正确，请重试。" };
      }
      loginAttempts.delete(ip);
      const token = randomBytes(32).toString("hex");
      teacherSessions.set(token, now + 12 * 60 * 60 * 1000);
      return { ok: true, error: null, token };
    }
    case "teacherData": {
      // 服务器端授权：未通过教师密码登录一律返回空数据，学生持链接也看不到。
      if (!TEACHER_PASSWORD || !isTeacher(req)) return { denied: true, rooms: [] };
      return { denied: false, rooms: logic.teacherRooms(db, args.limit ?? 100) };
    }
    default:
      return null;
  }
}

// ---------- HTTP 服务（API + 静态文件 + CORS） ----------
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2",
};

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) return {};
  if (ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

function sendJson(req, res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...corsHeaders(req),
  });
  res.end(body);
}

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    return res.end();
  }

  if (path === "/api/health" && req.method === "GET") {
    return sendJson(req, res, 200, { ok: true, service: "word-chain", teacherEnabled: !!TEACHER_PASSWORD });
  }

  if (path.startsWith("/api/") && req.method === "POST") {
    const name = path.slice(5);
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024) { req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => {
      let args = {};
      try { args = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
      catch { return sendJson(req, res, 400, { error: "请求格式不正确" }); }
      const err = validate(name, args);
      if (err) return sendJson(req, res, 400, { error: err });
      try {
        const result = handleApi(name, args, req);
        if (result === null) return sendJson(req, res, 404, { error: "未知接口" });
        return sendJson(req, res, 200, result);
      } catch (e) {
        console.error(`[错误] /api/${name}:`, e);
        return sendJson(req, res, 500, { error: "服务器内部错误，请稍后重试" });
      }
    });
    return;
  }

  // 静态文件（dist/ 存在时同进程托管前端；纯 API 部署时没有 dist 也没关系）
  if (req.method === "GET" && existsSync(DIST_DIR)) {
    let filePath = normalize(join(DIST_DIR, path === "/" ? "index.html" : path));
    if (!filePath.startsWith(DIST_DIR)) { res.writeHead(403); return res.end("Forbidden"); }
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      filePath = join(DIST_DIR, "index.html"); // 单页应用回退
    }
    const ext = extname(filePath);
    const isAsset = path.startsWith("/assets/");
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    });
    return res.end(readFileSync(filePath));
  }

  if (req.method === "GET" && path === "/") {
    return sendJson(req, res, 200, {
      ok: true,
      service: "word-chain-api",
      note: "这是游戏后端 API。前端请部署到 GitHub Pages 并在 config.js 填本服务地址，或把 dist/ 放到本目录同进程托管。",
    });
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("Not Found");
});

server.listen(PORT, HOST, () => {
  console.log(`汉语词语接龙游戏后端已启动：http://${HOST}:${PORT}`);
  console.log(`数据文件：${DB_FILE}（房间/回合/教师数据，重启不丢，请定期备份）`);
  if (!TEACHER_PASSWORD)
    console.warn("[警告] 未设置 TEACHER_PASSWORD：教师后台已禁用。设置该环境变量并重启后才能登录教师后台。");
  else console.log("教师后台：已启用（密码由 TEACHER_PASSWORD 保护）。");
  if (!ALLOWED_ORIGINS.length)
    console.warn("[提示] 未设置 ALLOWED_ORIGINS：CORS 允许所有来源。正式上线建议设为你的 GitHub Pages 地址，如 https://你的用户名.github.io");
  else console.log(`CORS 白名单：${ALLOWED_ORIGINS.join(", ")}`);
  if (!existsSync(DIST_DIR))
    console.log("[提示] 未找到 dist/ 前端文件：当前为纯 API 模式（前端部署在 GitHub Pages 时这是正常的）。");
});
