// 房间/回合核心逻辑（前后端共用同一份，避免规则不一致）
// - 后端 server.mjs：db 存 JSON 文件（data/db.json），双人同步 + 教师数据
// - 纯静态降级模式（GitHub Pages 无后端）：db 存浏览器 localStorage，只支持单人对电脑
// db 形状：{ nextRoomId, nextPlayerId, nextTurnId, rooms: [], players: [], turns: [] }
// 本模块只改内存中的 db 对象，持久化由调用方负责（写文件 / 写 localStorage）。

export function emptyDb() {
  return { nextRoomId: 1, nextPlayerId: 1, nextTurnId: 1, rooms: [], players: [], turns: [] };
}

function makeCode() {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}
function makeToken() {
  const rnd = () =>
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, "")
      : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return rnd() + Date.now().toString(36);
}

const loadRoom = (db, code) => db.rooms.find((r) => r.code === String(code).toUpperCase()) ?? null;
const roomPlayers = (db, roomId) =>
  db.players.filter((p) => p.roomId === roomId).sort((a, b) => a.seat - b.seat);
const roomTurns = (db, roomId) =>
  db.turns.filter((t) => t.roomId === roomId).sort((a, b) => a.seq - b.seq);

export function roomPayload(db, room) {
  return {
    code: room.code,
    mode: room.mode,
    stepsTarget: room.stepsTarget,
    hskMax: room.hskMax,
    allowText: room.allowText === 1,
    solo: room.solo === 1,
    status: room.status,
    currentWord: room.currentWord,
    currentPinyin: room.currentPinyin,
    currentLevel: room.currentLevel,
    currentSeat: room.currentSeat,
    turnStartedAt: room.turnStartedAt,
    winnerSeat: room.winnerSeat,
    continueState: room.continueState,
    completionBonus: room.completionBonus,
    endReason: room.endReason,
    destination: room.destination,
    createdAt: room.createdAt,
    players: roomPlayers(db, room.id).map((p) => ({
      seat: p.seat,
      codeName: p.codeName,
      isComputer: p.isComputer === 1,
      score: p.score,
      stepsDone: p.stepsDone,
      helpsLeft: p.helpsLeft,
      state: p.state,
      lastSeenAt: p.lastSeenAt,
    })),
    turns: roomTurns(db, room.id).map((t) => ({
      seq: t.seq,
      seat: t.seat,
      codeName: t.codeName,
      targetChar: t.targetChar,
      word: t.word,
      pinyin: t.pinyin,
      level: t.level,
      result: t.result,
      score: t.score,
      usedHelp: t.usedHelp === 1,
      elapsedMs: t.elapsedMs,
      recognizedText: t.recognizedText,
      inputMethod: t.inputMethod,
      createdAt: t.createdAt,
    })),
    serverNow: Date.now(),
  };
}

function finishRoom(room, winnerSeat, reason) {
  room.status = "finished";
  room.winnerSeat = winnerSeat;
  room.continueState = room.continueState === "none" ? "none" : "ended";
  room.endReason = reason;
  room.finishedAt = Date.now();
}

// 对方提前坠落/认输/离开：先锁定胜负。胜者（真人）未走满步数时进入 choice，
// 可选继续单人走完看完整美景；胜者已走满或胜者是电脑时直接结算。
function lockWinnerOrFinish(room, winner, reason) {
  if (!winner) return finishRoom(room, null, reason);
  if (winner.isComputer === 1 || winner.stepsDone >= room.stepsTarget) {
    return finishRoom(room, winner.seat, reason);
  }
  room.status = "playing";
  room.winnerSeat = winner.seat;
  room.continueState = "choice";
  room.currentSeat = winner.seat;
  room.endReason = reason;
  room.turnStartedAt = Date.now();
}

// 选择兜底：胜者 12 秒未选择，自动默认继续走完，绝不卡死；继续后仍可随时结束。
const CHOICE_TIMEOUT_MS = 12000;
function maybeAutoContinue(room) {
  if (room.continueState === "choice" && Date.now() - room.turnStartedAt >= CHOICE_TIMEOUT_MS) {
    room.continueState = "continuing";
    room.turnStartedAt = Date.now();
    return true;
  }
  return false;
}

export function createRoom(db, args) {
  let code = makeCode();
  for (let i = 0; i < 8 && loadRoom(db, code); i++) code = makeCode();
  const now = Date.now();
  const room = {
    id: db.nextRoomId++,
    code,
    mode: args.mode,
    stepsTarget: args.stepsTarget,
    hskMax: args.hskMax,
    allowText: args.allowText ? 1 : 0,
    solo: args.solo ? 1 : 0,
    status: args.solo ? "playing" : "waiting",
    currentWord: args.startWord,
    currentPinyin: args.startPinyin,
    currentLevel: args.startLevel,
    currentSeat: 1,
    // 单人开局给 20 秒加载宽限：3D 场景/慢网络加载期间不吃掉第一回合思考时间
    turnStartedAt: args.solo ? now + 20000 : now,
    winnerSeat: null,
    continueState: "none",
    completionBonus: 0,
    endReason: "",
    destination: args.destination,
    createdAt: now,
    finishedAt: null,
  };
  db.rooms.push(room);
  const token = makeToken();
  db.players.push({
    id: db.nextPlayerId++, roomId: room.id, seat: 1, codeName: args.codeName, token,
    isComputer: 0, score: 0, stepsDone: 0, helpsLeft: args.mode === "easy" ? 3 : 0,
    state: "playing", lastSeenAt: now,
  });
  let computerToken = null;
  if (args.solo) {
    computerToken = makeToken();
    db.players.push({
      id: db.nextPlayerId++, roomId: room.id, seat: 2, codeName: "电脑对手", token: computerToken,
      isComputer: 1, score: 0, stepsDone: 0, helpsLeft: 0, state: "playing", lastSeenAt: now,
    });
  }
  return { code, seat: 1, token, computerToken };
}

export function joinRoom(db, args) {
  const room = loadRoom(db, args.code);
  if (!room) return { ok: false, seat: null, token: null, error: "找不到这个房间码，请检查后重试。" };
  if (room.solo === 1) return { ok: false, seat: null, token: null, error: "这是单人练习房间，不能加入。" };
  if (room.status === "finished")
    return { ok: false, seat: null, token: null, error: "这场比赛已经结束，请让朋友新建一局。" };
  if (roomPlayers(db, room.id).length >= 2)
    return { ok: false, seat: null, token: null, error: "房间已有两位玩家。" };
  const token = makeToken();
  const now = Date.now();
  db.players.push({
    id: db.nextPlayerId++, roomId: room.id, seat: 2, codeName: args.codeName, token,
    isComputer: 0, score: 0, stepsDone: 0, helpsLeft: room.mode === "easy" ? 3 : 0,
    state: "playing", lastSeenAt: now,
  });
  room.status = "playing";
  room.turnStartedAt = now + 10000;
  return { ok: true, seat: 2, token, error: null };
}

export function getRoom(db, args) {
  const room = loadRoom(db, args.code);
  if (!room) return { room: null, changed: false };
  const changed = maybeAutoContinue(room);
  return { room: roomPayload(db, room), changed };
}

function findMe(db, room, token) {
  return roomPlayers(db, room.id).find((p) => p.token === token) ?? null;
}

export function ping(db, args) {
  const room = loadRoom(db, args.code);
  if (!room) return { ok: false };
  const me = findMe(db, room, args.token);
  if (!me) return { ok: false };
  me.lastSeenAt = Date.now();
  return { ok: true };
}

export function useHelp(db, args) {
  const room = loadRoom(db, args.code);
  if (!room || room.status !== "playing" || room.continueState === "choice")
    return { ok: false, helpsLeft: 0 };
  const me = findMe(db, room, args.token);
  if (!me || me.seat !== room.currentSeat || me.helpsLeft <= 0)
    return { ok: false, helpsLeft: me?.helpsLeft ?? 0 };
  me.helpsLeft -= 1;
  return { ok: true, helpsLeft: me.helpsLeft };
}

export function submitTurn(db, args) {
  const room = loadRoom(db, args.code);
  if (!room) return { ok: false, error: "房间不存在", room: null };
  maybeAutoContinue(room);
  if (room.status !== "playing")
    return { ok: false, error: "比赛不在进行中", room: roomPayload(db, room) };
  if (room.continueState === "choice")
    return { ok: false, error: "胜负已锁定，正在选择是否继续走完", room: roomPayload(db, room) };
  const ps = roomPlayers(db, room.id);
  const me = ps.find((p) => p.token === args.token);
  if (!me) return { ok: false, error: "玩家凭证无效", room: null };
  if (me.seat !== room.currentSeat)
    return { ok: false, error: "还没轮到你", room: roomPayload(db, room) };
  const other = ps.find((p) => p.seat !== me.seat);
  const targetChar = room.currentWord.slice(-1);
  const passed = args.result === "pass" || args.result === "pending";
  db.turns.push({
    id: db.nextTurnId++,
    roomId: room.id,
    seq: roomTurns(db, room.id).length + 1,
    seat: me.seat,
    codeName: me.codeName,
    targetChar,
    word: args.word,
    pinyin: args.pinyin,
    level: args.level,
    result: args.result,
    score: passed ? args.score : 0,
    usedHelp: args.usedHelp ? 1 : 0,
    elapsedMs: args.elapsedMs,
    recognizedText: args.recognizedText,
    inputMethod: args.inputMethod,
    createdAt: Date.now(),
  });
  me.lastSeenAt = Date.now();

  if (!passed) {
    me.state = "fallen";
    if (room.continueState === "continuing") {
      // 继续途中坠落：比赛胜利保留，只是没能走完整条路（美景按步数比例揭示）
      finishRoom(room, room.winnerSeat, `continue_fall:${args.result}`);
    } else {
      lockWinnerOrFinish(room, other ?? null, `fall:${args.result}`);
    }
  } else if (room.continueState === "continuing") {
    // 胜者单人继续：回合永远回到自己，直到走满步数（完成奖励 +50）
    me.stepsDone += 1;
    const iFinished = me.stepsDone >= room.stepsTarget;
    const bonus = iFinished ? 50 : 0;
    me.score += args.score + bonus;
    me.state = iFinished ? "finished" : "playing";
    room.currentWord = args.word;
    room.currentPinyin = args.pinyin;
    room.currentLevel = args.level;
    room.currentSeat = me.seat;
    room.turnStartedAt = Date.now();
    room.completionBonus = bonus;
    if (iFinished) finishRoom(room, me.seat, "continue_complete");
  } else {
    me.stepsDone += 1;
    me.score += args.score;
    const iFinished = me.stepsDone >= room.stepsTarget;
    me.state = iFinished ? "finished" : "playing";
    const otherFinished = other ? other.state === "finished" : true;
    if (iFinished && otherFinished && other) {
      const winner = me.score === other.score ? null : me.score > other.score ? me.seat : other.seat;
      room.currentWord = args.word;
      room.currentPinyin = args.pinyin;
      room.currentLevel = args.level;
      finishRoom(room, winner, winner === null ? "draw" : "score");
    } else {
      // 下一回合：对方未走完则轮到对方；对方已走完则继续由我走完剩余步数
      room.currentWord = args.word;
      room.currentPinyin = args.pinyin;
      room.currentLevel = args.level;
      room.currentSeat = other && other.state !== "finished" ? other.seat : me.seat;
      room.turnStartedAt = Date.now();
    }
  }
  return { ok: true, error: null, room: roomPayload(db, room) };
}

export function surrender(db, args) {
  const room = loadRoom(db, args.code);
  if (!room || room.status === "finished") return { ok: false };
  const me = findMe(db, room, args.token);
  if (!me) return { ok: false };
  const other = roomPlayers(db, room.id).find((p) => p.seat !== me.seat);
  me.state = "surrendered";
  if (room.continueState === "choice" || room.continueState === "continuing") {
    // 胜负已锁定：败者退出不影响胜者继续；胜者认输按“现在结束”结算，胜利保留
    if (me.seat === room.winnerSeat) finishRoom(room, room.winnerSeat, "continue_end_now");
  } else {
    lockWinnerOrFinish(room, other ?? null, "surrender");
  }
  return { ok: true };
}

export function claimOpponentGone(db, args) {
  const room = loadRoom(db, args.code);
  if (!room || room.status !== "playing") return { ok: false, error: "比赛不在进行中" };
  const ps = roomPlayers(db, room.id);
  const me = ps.find((p) => p.token === args.token);
  const other = ps.find((p) => p.seat !== me?.seat);
  if (!me || !other || other.isComputer === 1) return { ok: false, error: "无法判定" };
  if (room.continueState !== "none") return { ok: false, error: "胜负已经锁定，不能改判。" };
  if (Date.now() - other.lastSeenAt < 45000)
    return { ok: false, error: "对方刚刚还有活动，再等一会儿。" };
  other.state = "left";
  lockWinnerOrFinish(room, me, "opponent_left");
  return { ok: true, error: null };
}

export function chooseContinue(db, args) {
  const room = loadRoom(db, args.code);
  if (!room) return { ok: false, error: "房间不存在", room: null };
  const me = findMe(db, room, args.token);
  if (!me || room.continueState !== "choice" || me.seat !== room.winnerSeat)
    return { ok: false, error: "现在不能选择继续", room: roomPayload(db, room) };
  room.continueState = "continuing";
  room.currentSeat = me.seat;
  room.turnStartedAt = Date.now();
  return { ok: true, error: null, room: roomPayload(db, room) };
}

export function endNow(db, args) {
  const room = loadRoom(db, args.code);
  if (!room) return { ok: false, error: "房间不存在", room: null };
  const me = findMe(db, room, args.token);
  if (
    !me ||
    (room.continueState !== "choice" && room.continueState !== "continuing") ||
    me.seat !== room.winnerSeat
  )
    return { ok: false, error: "现在不能结束", room: roomPayload(db, room) };
  finishRoom(room, room.winnerSeat, room.continueState === "choice" ? "end_now" : "continue_end_now");
  return { ok: true, error: null, room: roomPayload(db, room) };
}

// 教师数据（调用方负责先做密码校验；纯静态本地模式下数据只在本机浏览器）
export function teacherRooms(db, limit = 100) {
  return [...db.rooms]
    .sort((a, b) => b.id - a.id)
    .slice(0, limit)
    .map((room) => {
      const payload = roomPayload(db, room);
      return {
        code: payload.code,
        mode: payload.mode,
        stepsTarget: payload.stepsTarget,
        hskMax: payload.hskMax,
        solo: payload.solo,
        status: payload.status,
        winnerSeat: payload.winnerSeat,
        continueState: payload.continueState,
        completionBonus: payload.completionBonus,
        endReason: payload.endReason,
        destination: payload.destination,
        createdAt: payload.createdAt,
        players: payload.players.map((p) => ({
          seat: p.seat,
          codeName: p.codeName,
          isComputer: p.isComputer,
          score: p.score,
          stepsDone: p.stepsDone,
          state: p.state,
        })),
        turns: payload.turns,
      };
    });
}
