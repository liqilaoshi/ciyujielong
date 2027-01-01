import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Mic,
  MicOff,
  Keyboard,
  LifeBuoy,
  Flag,
  Volume2,
  VolumeX,
  Users,
  Bot,
  GraduationCap,
  Copy,
  Check,
  Trophy,
  Timer,
  AlertTriangle,
  ChevronLeft,
  Download,
  Sparkles,
  Swords,
  Footprints,
  X,
} from "lucide-react";
import { api, getModeKind, subscribeRoom, type Room } from "./api";
import { Scene3D, type SceneEvent } from "./Scene3D";
import { buildInviteCopy } from "./invite";
import {
  judge,
  scoreFor,
  pickStartWord,
  helpCandidates,
  computerMove,
  voiceCandidates,
  continuationCount,
  DESTINATION_BY_STEPS,
  type WordEntry,
} from "./game";

// 输入限制与服务器校验保持一致（独立站版直接写明，不依赖构建宏）
const FIELDS = {
  createRoom: { codeName: { maxLength: 12, required: true } },
  joinRoom: { code: { maxLength: 8, required: true } },
  submitTurn: { word: { maxLength: 8 } },
};
type Mode = "easy" | "challenge";

interface Session {
  code: string;
  seat: number;
  token: string;
  computerToken: string | null;
  startWord: string;
}

const RESULT_LABEL: Record<string, string> = {
  pass: "通过",
  pending: "待老师确认",
  wrong_start: "首字错误",
  duplicate: "重复用词",
  not_in_dict: "词典未收录",
  timeout: "超时",
  too_short: "词语太短",
};

// ---------- 程序化音效 ----------
let audioCtx: AudioContext | null = null;
function tone(freq: number, dur: number, type: OscillatorType, gain = 0.12, delay = 0, slideTo?: number) {
  try {
    audioCtx ??= new AudioContext();
    if (audioCtx.state === "suspended") void audioCtx.resume();
    const t0 = audioCtx.currentTime + delay;
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
    g.gain.setValueAtTime(gain, t0);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    osc.connect(g).connect(audioCtx.destination);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  } catch {
    /* 无音频设备时静默 */
  }
}
const sfx = {
  step: () => { tone(180, 0.18, "sine", 0.2, 0, 90); tone(880, 0.22, "triangle", 0.1, 0.05); tone(1318, 0.3, "triangle", 0.08, 0.14); },
  fail: () => { tone(320, 0.9, "sawtooth", 0.1, 0, 55); tone(160, 1.1, "triangle", 0.14, 0.1, 40); },
  drone: () => { for (let i = 0; i < 6; i++) tone(140 + i * 26, 0.16, "square", 0.05, i * 0.17); tone(520, 0.7, "sine", 0.09, 0.9, 980); },
  win: () => { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, 0.42, "triangle", 0.13, i * 0.15)); },
  tick: () => tone(1150, 0.07, "square", 0.045),
  click: () => tone(660, 0.08, "triangle", 0.07),
};

// ---------- 语音识别类型 ----------
interface SpeechAlt { transcript: string }
interface SpeechResultItem { isFinal: boolean; length: number; [i: number]: SpeechAlt }
interface SpeechEventLike { resultIndex: number; results: { length: number; [i: number]: SpeechResultItem } }
interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((e: SpeechEventLike) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}
function getRecognitionCtor(): (new () => RecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = (w["SpeechRecognition"] ?? w["webkitSpeechRecognition"]) as
    | (new () => RecognitionLike)
    | undefined;
  return ctor ?? null;
}

// ---------- 麦克风权限 ----------
// 独立站作为顶层网页运行，浏览器会正常弹出麦克风权限询问。
// 注意：麦克风和语音识别要求 HTTPS（或 localhost），普通 HTTP 打开会被浏览器拦截。

type MicStatus = "granted" | "denied" | "notfound" | "unsupported" | "error";
interface MicResult {
  status: MicStatus;
  message: string;
}

const HTTPS_MIC_HINT =
  "麦克风需要 HTTPS 安全连接（或在本机 localhost 打开）：请用 https:// 开头的游戏链接打开，再点“测试麦克风”并允许权限；也可以先用文字输入试玩。";

async function requestMicrophone(): Promise<MicResult> {
  if (!window.isSecureContext) {
    return { status: "unsupported", message: HTTPS_MIC_HINT };
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return {
      status: "unsupported",
      message: "这个浏览器不支持打开麦克风，建议用 Chrome 打开游戏链接；也可以先用文字输入试玩。",
    };
  }
  try {
    // 权限请求可能一直没回应（例如弹窗被忽略），加超时避免按钮卡死没反馈
    const stream = await Promise.race([
      navigator.mediaDevices.getUserMedia({ audio: true }),
      new Promise<never>((_, reject) =>
        window.setTimeout(() => reject(new DOMException("timeout", "TimeoutError")), 12000),
      ),
    ]);
    stream.getTracks().forEach((t) => t.stop());
    if (!getRecognitionCtor()) {
      return {
        status: "unsupported",
        message: "麦克风已打开，但这个浏览器不支持语音识别，建议用 Chrome 打开游戏链接试语音；也可以先用文字输入试玩。",
      };
    }
    return { status: "granted", message: "麦克风已打开，可以语音接龙了。" };
  } catch (e) {
    const name = e instanceof DOMException ? e.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") {
      return {
        status: "denied",
        message:
          "麦克风权限被拒绝：请点地址栏左侧的图标，把麦克风改为“允许”，刷新页面后再试；也可以先用文字输入试玩。",
      };
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") {
      return {
        status: "notfound",
        message: "没有检测到麦克风设备，请检查耳机或麦克风是否连接好；也可以先用文字输入试玩。",
      };
    }
    if (name === "TimeoutError") {
      return {
        status: "denied",
        message:
          "麦克风权限一直没有回应：请检查浏览器是否弹出了权限询问并点“允许”，或点地址栏左侧图标把麦克风改为“允许”后刷新；也可以先用文字输入试玩。",
      };
    }
    if (name === "NotReadableError") {
      return {
        status: "error",
        message: "麦克风被其他应用占用或无法读取，请关闭占用它的应用后再试；也可以先用文字输入试玩。",
      };
    }
    return {
      status: "error",
      message: "麦克风打开失败，请重试，或先用文字输入试玩。",
    };
  }
}

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem("wordchain-session");
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

export function App() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<"home" | "game" | "teacher">("home");
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem("wordchain-sound") !== "off");
  const soundRef = useRef(soundOn);
  soundRef.current = soundOn;
  const play = useCallback((fn: () => void) => { if (soundRef.current) fn(); }, []);

  const roomQuery = useQuery({
    queryKey: ["room", session?.code],
    queryFn: () => api.getRoom({ code: session?.code ?? "" }),
    enabled: !!session && view === "game",
    refetchInterval: (q) => (q.state.data?.room?.status === "finished" ? false : 1200),
  });
  const room: Room | null = roomQuery.data?.room ?? null;

  const saveSession = (s: Session | null) => {
    setSession(s);
    try {
      if (s) localStorage.setItem("wordchain-session", JSON.stringify(s));
      else localStorage.removeItem("wordchain-session");
    } catch { /* ignore */ }
  };

  if (view === "teacher") {
    return <TeacherView onBack={() => setView(session ? "game" : "home")} />;
  }
  if (view === "game" && session) {
    return (
      <GameView
        session={session}
        room={room}
        roomLoading={roomQuery.isPending}
        soundOn={soundOn}
        toggleSound={() => {
          const next = !soundOn;
          setSoundOn(next);
          localStorage.setItem("wordchain-sound", next ? "on" : "off");
        }}
        play={play}
        onExit={() => { saveSession(null); setView("home"); }}
        onTeacher={() => setView("teacher")}
        refresh={() => void queryClient.invalidateQueries({ queryKey: ["room", session.code] })}
      />
    );
  }
  return (
    <HomeView
      existingSession={session}
      onEnter={(s) => { saveSession(s); setView("game"); }}
      onTeacher={() => setView("teacher")}
      play={play}
    />
  );
}

// ================= 首页 / 大厅 =================
function HomeView({
  existingSession,
  onEnter,
  onTeacher,
  play,
}: {
  existingSession: Session | null;
  onEnter: (s: Session) => void;
  onTeacher: () => void;
  play: (fn: () => void) => void;
}) {
  const params = new URLSearchParams(window.location.search);
  const [codeName, setCodeName] = useState(() => localStorage.getItem("wordchain-name") ?? "");
  const [mode, setMode] = useState<Mode>("easy");
  const [steps, setSteps] = useState<10 | 15 | 20>(10);
  const [hskMax, setHskMax] = useState(4);
  const [allowText, setAllowText] = useState(true);
  const [joinCode, setJoinCode] = useState(params.get("room") ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [mic, setMic] = useState<MicResult | null>(null);
  const [micTesting, setMicTesting] = useState(false);
  const [micHintDismissed, setMicHintDismissed] = useState(false);
  const [localMode, setLocalMode] = useState(false);
  useEffect(() => { void getModeKind().then((k) => setLocalMode(k === "local")); }, []);

  const testMic = async () => {
    setMicTesting(true);
    setMic(null);
    setMicHintDismissed(false);
    const res = await requestMicrophone();
    setMic(res);
    setMicTesting(false);
    play(res.status === "granted" ? sfx.click : sfx.tick);
  };
  const sceneEvent = useRef<SceneEvent>({ seq: 0, type: "idle" }).current;

  const requireName = (): boolean => {
    if (!codeName.trim()) {
      setError("先填一个玩家代号吧（不用真实姓名，例如：小龙、阿杰）。");
      return false;
    }
    localStorage.setItem("wordchain-name", codeName.trim());
    return true;
  };

  const create = async (solo: boolean) => {
    if (!requireName()) return;
    setBusy(true);
    setError("");
    try {
      const start = pickStartWord(hskMax);
      const dest = DESTINATION_BY_STEPS[steps];
      const res = await api.createRoom({
        codeName: codeName.trim(),
        mode,
        stepsTarget: steps,
        hskMax,
        allowText,
        solo,
        startWord: start.word,
        startPinyin: start.pinyin,
        startLevel: start.level,
        destination: dest?.id ?? "greatwall",
      });
      play(sfx.click);
      onEnter({ code: res.code, seat: res.seat, token: res.token, computerToken: res.computerToken, startWord: start.word });
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建房间失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const join = async () => {
    if (!requireName()) return;
    if (joinCode.trim().length < 4) {
      setError("请输入朋友给你的6位房间码。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await api.joinRoom({ code: joinCode.trim().toUpperCase(), codeName: codeName.trim() });
      if (!res.ok || !res.token || !res.seat) {
        setError(res.error ?? "加入失败。");
        return;
      }
      const roomRes = await api.getRoom({ code: joinCode.trim().toUpperCase() });
      play(sfx.click);
      onEnter({
        code: joinCode.trim().toUpperCase(),
        seat: res.seat,
        token: res.token,
        computerToken: null,
        startWord: roomRes.room?.currentWord ?? "",
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "加入失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative min-h-dvh overflow-hidden bg-[#070b16] text-slate-100">
      <Scene3D mySteps={2} oppSteps={1} stepsTarget={15} event={sceneEvent} />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#070b16]/70 via-transparent to-[#070b16]/90" />
      <main className="relative z-10 mx-auto flex min-h-dvh w-full max-w-xl flex-col px-4 pb-safe pt-safe">
        <header className="pt-8 text-center">
          <p className="text-sm tracking-[0.35em] text-cyan-300/90">深渊之上 · 词语为路</p>
          <h1 className="mt-2 font-serif text-4xl font-black leading-tight text-white drop-shadow-[0_2px_18px_rgba(34,211,238,0.45)] sm:text-5xl">
            汉语词语接龙
          </h1>
          <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-slate-300">
            前方浓雾，看不见终点。每接上一个词，就踏上下一块悬浮石板；
            接不上——石板裂开坠入深渊，或被无人机抓走。对方坠落后，胜者还能继续自己走完看完整美景；只有胜者能看见终点的惊喜。
          </p>
        </header>

        <section className="mt-6 rounded-3xl border border-white/12 bg-[#0b1224]/88 p-4 shadow-2xl backdrop-blur-md sm:p-5" aria-label="开始游戏">
          <label className="block text-sm font-semibold text-slate-200" htmlFor="codename">
            玩家代号（不用真实姓名）
          </label>
          <input
            id="codename"
            value={codeName}
            onChange={(e) => setCodeName(e.target.value)}
            {...FIELDS.createRoom.codeName}
            placeholder="例如：小龙"
            className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/8 px-3.5 py-3 text-lg text-white placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
          />

          <div className="mt-4 grid grid-cols-2 gap-2" role="group" aria-label="选择模式">
            <button
              type="button"
              aria-pressed={mode === "easy"}
              onClick={() => setMode("easy")}
              className={`rounded-2xl border px-3 py-3 text-left transition ${mode === "easy" ? "border-emerald-400 bg-emerald-400/15" : "border-white/12 bg-white/5"}`}
            >
              <span className="text-lg font-bold text-emerald-300">容易</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-slate-300">同字或同音接龙 · 30秒 · 可求助3次</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === "challenge"}
              onClick={() => setMode("challenge")}
              className={`rounded-2xl border px-3 py-3 text-left transition ${mode === "challenge" ? "border-orange-400 bg-orange-400/15" : "border-white/12 bg-white/5"}`}
            >
              <span className="text-lg font-bold text-orange-300">挑战</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-slate-300">必须同字 · 15秒 · 无求助 · 多字词</span>
            </button>
          </div>

          <div className="mt-4">
            <span className="text-sm font-semibold text-slate-200">每人要走的步数</span>
            <div className="mt-1.5 grid grid-cols-3 gap-2" role="group" aria-label="选择步数">
              {([10, 15, 20] as const).map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={steps === n}
                  onClick={() => setSteps(n)}
                  className={`rounded-2xl border px-2 py-2.5 transition ${steps === n ? "border-cyan-400 bg-cyan-400/15" : "border-white/12 bg-white/5"}`}
                >
                  <span className="block text-xl font-black text-white">{n}步</span>
                  <span className="block text-[11px] text-slate-400">{DESTINATION_BY_STEPS[n]?.hint}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3">
            <label className="flex items-center gap-2 text-sm text-slate-200">
              词语难度上限
              <select
                aria-label="HSK难度上限"
                value={hskMax}
                onChange={(e) => setHskMax(Number(e.target.value))}
                className="rounded-lg border border-white/15 bg-[#131c33] px-2 py-2 text-white"
              >
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>HSK {n}级</option>
                ))}
              </select>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={allowText}
                onChange={(e) => setAllowText(e.target.checked)}
                className="h-5 w-5 accent-cyan-400"
              />
              允许文字输入（麦克风打不开时用这个试玩）
            </label>
          </div>

          <div className="mt-4 rounded-2xl border border-white/12 bg-black/30 p-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void testMic()}
                disabled={micTesting}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-cyan-400/50 bg-cyan-400/12 px-4 font-bold text-cyan-100 disabled:opacity-50"
              >
                {mic?.status === "granted" ? <Mic className="h-5 w-5 text-emerald-300" /> : <MicOff className="h-5 w-5" />}
                {micTesting ? "正在请求麦克风权限…" : "测试麦克风"}
              </button>
              <span className="text-xs leading-relaxed text-slate-400">
                开局前先测一下：点按钮后在弹窗里选“允许”。
              </span>
            </div>
            {!micHintDismissed && mic && (
              <p
                role="status"
                className={`mt-2.5 flex items-start gap-1.5 rounded-xl px-3 py-2 text-[13px] font-semibold leading-relaxed ${
                  mic?.status === "granted"
                    ? "bg-emerald-500/18 text-emerald-100"
                    : "bg-red-500/15 text-red-100"
                }`}
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="flex-1">{mic.message}</span>
                <button
                  type="button"
                  aria-label="关闭麦克风提示"
                  onClick={() => setMicHintDismissed(true)}
                  className="shrink-0 rounded-md p-0.5 text-current opacity-70"
                >
                  <X className="h-4 w-4" />
                </button>
              </p>
            )}
          </div>

          {error && (
            <p role="alert" className="mt-3 rounded-xl bg-red-500/15 px-3 py-2 text-sm text-red-200">{error}</p>
          )}

          <div className="mt-5 grid gap-2.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void create(false)}
              className="flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-cyan-500 to-sky-600 text-lg font-black text-white shadow-lg shadow-cyan-500/30 transition active:scale-[0.99] disabled:opacity-50"
            >
              <Users className="h-5 w-5" /> 创建双人房间
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void create(true)}
              className="flex min-h-12 items-center justify-center gap-2 rounded-2xl border border-white/18 bg-white/8 text-base font-bold text-white transition active:scale-[0.99] disabled:opacity-50"
            >
              <Bot className="h-5 w-5 text-emerald-300" /> 单人练习（对电脑）
            </button>
            <p className="text-center text-xs text-slate-400">
              只想先试试？点「单人练习」，麦克风打不开时用文字输入也能完整试玩一局。
            </p>
            {localMode && (
              <p role="status" className="rounded-xl bg-amber-500/15 px-3 py-2 text-center text-xs font-semibold leading-relaxed text-amber-100">
                当前为纯静态模式（未连接后端）：单人练习可完整游玩，教师数据存在这台浏览器；
                双人在线对战需要老师部署后端并在 config.js 填好地址。
              </p>
            )}
          </div>

          <div className="my-5 flex items-center gap-3 text-xs text-slate-500">
            <span className="h-px flex-1 bg-white/12" /> 朋友已建好房间？<span className="h-px flex-1 bg-white/12" />
          </div>
          <div className="flex gap-2">
            <input
              aria-label="房间码"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              {...FIELDS.joinRoom.code}
              placeholder="输入6位房间码"
              className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/8 px-3.5 py-3 text-center text-lg font-bold tracking-[0.3em] text-white placeholder:text-sm placeholder:font-normal placeholder:tracking-normal placeholder:text-slate-500 focus:border-orange-400 focus:outline-none"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void join()}
              className="shrink-0 rounded-xl bg-gradient-to-r from-orange-500 to-amber-600 px-5 text-base font-black text-white shadow-lg shadow-orange-500/25 disabled:opacity-50"
            >
              加入对战
            </button>
          </div>

          {existingSession && (
            <button
              type="button"
              onClick={() => onEnter(existingSession)}
              className="mt-4 w-full rounded-xl border border-cyan-400/40 bg-cyan-400/10 px-3 py-2.5 text-sm font-semibold text-cyan-200"
            >
              回到上一局（房间 {existingSession.code}）
            </button>
          )}
        </section>

        <footer className="mt-auto pb-5 pt-6 text-center">
          <button
            type="button"
            onClick={onTeacher}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-black/35 px-4 py-2 text-sm font-semibold text-slate-200 backdrop-blur"
          >
            <GraduationCap className="h-4 w-4 text-amber-300" /> 教师后台
          </button>
          <p className="mx-auto mt-3 max-w-md text-[11px] leading-relaxed text-slate-500">
            判定：HSK 1–6 词表（5334词）为主；词表外的词在容易模式记为“待老师确认”。
            AI 疑难词判定：待接入。语音接龙请用 Chrome 打开本页并允许麦克风（需要 HTTPS 连接）；
            麦克风不可用时也可以用文字输入完整试玩。
          </p>
        </footer>
      </main>
    </div>
  );
}

// ================= 游戏 =================
function GameView({
  session,
  room,
  roomLoading,
  soundOn,
  toggleSound,
  play,
  onExit,
  onTeacher,
  refresh,
}: {
  session: Session;
  room: Room | null;
  roomLoading: boolean;
  soundOn: boolean;
  toggleSound: () => void;
  play: (fn: () => void) => void;
  onExit: () => void;
  onTeacher: () => void;
  refresh: () => void;
}) {
  const [sceneEvent, setSceneEvent] = useState<SceneEvent>({ seq: 0, type: "idle" });
  const [feedback, setFeedback] = useState<{ text: string; kind: "good" | "bad" | "info" } | null>(null);
  const [textInput, setTextInput] = useState("");
  const [voicePhase, setVoicePhase] = useState<"idle" | "requesting" | "listening">("idle");
  const listening = voicePhase === "listening";
  const [mic, setMic] = useState<MicResult | null>(null);
  const [micHintDismissed, setMicHintDismissed] = useState(false);
  const [interim, setInterim] = useState("");
  const [candidates, setCandidates] = useState<{ word: string; entry: WordEntry | null }[] | null>(null);
  const [recognized, setRecognized] = useState("");
  const [helpWords, setHelpWords] = useState<WordEntry[] | null>(null);
  const [helpPick, setHelpPick] = useState<WordEntry | null>(null);
  const [nowTick, setNowTick] = useState(Date.now());
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [confirmSurrender, setConfirmSurrender] = useState(false);
  // 胜者结算：先让美景全屏停留，底部结算条延迟出现，成绩点开才展开
  const [settlementReady, setSettlementReady] = useState(false);
  const [continueBusy, setContinueBusy] = useState(false);
  const [showScore, setShowScore] = useState(false);
  const [voiceSupported] = useState(() => getRecognitionCtor() !== null);
  const recognitionRef = useRef<RecognitionLike | null>(null);
  const submittingRef = useRef(false);
  const timeoutGuardRef = useRef("");
  const computerGuardRef = useRef("");
  const prevRoomRef = useRef<Room | null>(null);
  const serverOffsetRef = useRef(0);
  // 求助选词/朗读、语音候选确认期间暂停倒计时
  const pauseStartRef = useRef<number | null>(null);
  const pauseOffsetRef = useRef(0);
  const pauseTurnRef = useRef(0);

  const me = room?.players.find((p) => p.seat === session.seat) ?? null;
  const opp = room?.players.find((p) => p.seat !== session.seat) ?? null;
  const myTurn = !!room && room.status === "playing" && room.continueState !== "choice" && room.currentSeat === session.seat;
  const limitSec = room?.mode === "challenge" ? 15 : 30;
  const targetChar = room ? room.currentWord.slice(-1) : "";
  const usedWords = useMemo(() => {
    const s = new Set<string>();
    if (session.startWord) s.add(session.startWord);
    room?.turns.forEach((t) => { if (t.word) s.add(t.word); });
    return s;
  }, [room, session.startWord]);

  if (room && pauseTurnRef.current !== room.turnStartedAt) {
    pauseTurnRef.current = room.turnStartedAt;
    pauseOffsetRef.current = 0;
    pauseStartRef.current = null;
  }
  const pausedNow = !!(helpWords || helpPick || candidates);
  if (pausedNow && pauseStartRef.current === null) pauseStartRef.current = Date.now();
  if (!pausedNow && pauseStartRef.current !== null) {
    pauseOffsetRef.current += (Date.now() - pauseStartRef.current) / 1000;
    pauseStartRef.current = null;
  }
  const pauseExtraSec =
    pauseOffsetRef.current +
    (pauseStartRef.current !== null ? (nowTick - pauseStartRef.current) / 1000 : 0);
  const elapsedSec = room
    ? Math.max(0, (nowTick + serverOffsetRef.current - room.turnStartedAt) / 1000 - pauseExtraSec)
    : 0;
  const remainingSec = Math.min(limitSec, Math.max(0, limitSec - elapsedSec));
  const dangerOptions = room ? continuationCount(targetChar) : 99;

  // 胜负与终点：所有获胜路径（对方/电脑失败、对方认输或离开、走满步数比分数）
  // 都收敛到 winnerSeat，揭示只看这个状态，不依赖结束原因或状态变化的瞬间。
  const finished = room?.status === "finished";
  const iWon = !!finished && room?.winnerSeat === session.seat;
  const isDraw = !!finished && room?.winnerSeat === null;
  const destId =
    room && Object.values(DESTINATION_BY_STEPS).some((d) => d.id === room.destination)
      ? room.destination
      : (DESTINATION_BY_STEPS[room?.stepsTarget ?? 10]?.id ?? "greatwall");
  const destName = Object.values(DESTINATION_BY_STEPS).find((d) => d.id === destId)?.name ?? "神秘之地";
  const winKey = iWon && room ? `${room.code}-${room.winnerSeat}-${destId}` : "";
  // 对方提前坠落后的继续挑战状态
  const continueState = room?.continueState ?? "none";
  const iAmWinner = !!room && room.winnerSeat === session.seat;
  const choicePending = continueState === "choice";
  const continuing = continueState === "continuing";
  const revealRatio = room ? Math.max(0.15, Math.min(1, (me?.stepsDone ?? 0) / room.stepsTarget)) : 1;
  const fullReveal = revealRatio >= 0.99;
  const showReveal = iWon || (choicePending && iAmWinner);
  useEffect(() => {
    if (!winKey) {
      setSettlementReady(false);
      setShowScore(false);
      return;
    }
    setSettlementReady(false);
    setShowScore(false);
    const id = window.setTimeout(() => setSettlementReady(true), 2600);
    return () => window.clearTimeout(id);
  }, [winKey]);

  const fireScene = useCallback((type: SceneEvent["type"], destination?: string) => {
    setSceneEvent((prev) => ({ seq: prev.seq + 1, type, destination }));
  }, []);

  const showFeedback = useCallback((text: string, kind: "good" | "bad" | "info") => {
    setFeedback({ text, kind });
    window.setTimeout(() => setFeedback((f) => (f?.text === text ? null : f)), 5200);
  }, []);

  // 服务器时钟偏移 + 计时器
  useEffect(() => {
    if (room) serverOffsetRef.current = room.serverNow - Date.now();
  }, [room]);
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 200);
    return () => window.clearInterval(id);
  }, []);

  // Supabase Realtime 订阅房间变化（收到通知立即刷新）；失败时靠轮询兜底
  useEffect(() => subscribeRoom(session.code, refresh), [session.code, refresh]);

  // 心跳
  useEffect(() => {
    const ping = () => void api.ping({ code: session.code, token: session.token }).catch(() => undefined);
    ping();
    const id = window.setInterval(ping, 8000);
    return () => window.clearInterval(id);
  }, [session.code, session.token]);

  const submit = useCallback(
    async (opts: {
      word: string;
      usedHelp: boolean;
      inputMethod: "voice" | "text" | "help" | "computer" | "system";
      recognizedText: string;
      token?: string;
      forceResult?: "timeout";
    }): Promise<boolean> => {
      if (!room || submittingRef.current) return false;
      submittingRef.current = true;
      try {
        const isMe = !opts.token || opts.token === session.token;
        let result: "pass" | "pending" | "wrong_start" | "duplicate" | "not_in_dict" | "timeout" | "too_short";
        let entry: WordEntry | null = null;
        let message = "";
        if (opts.forceResult === "timeout") {
          result = "timeout";
          message = isMe ? "时间到！" : "对方超时了！";
        } else {
          const j = judge(opts.word, targetChar, usedWords, room.mode);
          result = j.result;
          entry = j.entry;
          message = j.message;
        }
        const cleanWord = opts.word.replace(/[^\u4e00-\u9fff]/g, "");
        const score = scoreFor(cleanWord, entry?.level ?? 0, result === "timeout" ? "wrong_start" : result, remainingSec, opts.usedHelp);
        const res = await api.submitTurn({
          code: session.code,
          token: opts.token ?? session.token,
          word: cleanWord,
          pinyin: entry?.pinyin ?? "",
          level: entry?.level ?? 0,
          result,
          score: result === "pass" || result === "pending" ? score : 0,
          usedHelp: opts.usedHelp,
          elapsedMs: Math.round(elapsedSec * 1000),
          recognizedText: opts.recognizedText.slice(0, 60),
          inputMethod: opts.inputMethod,
        });
        if (!res.ok) {
          showFeedback(res.error ?? "提交失败，请重试。", "info");
          refresh();
          return false;
        }
        const passed = result === "pass" || result === "pending";
        if (isMe) {
          if (passed) {
            play(sfx.step);
            fireScene("step");
            showFeedback(`${message} +${score}分，踏上下一块石板！`, "good");
          } else {
            const drone = Math.random() < 0.4;
            play(drone ? sfx.drone : sfx.fail);
            fireScene(drone ? "drone" : "fall");
            showFeedback(
              room.continueState === "continuing"
                ? "继续途中坠落了——比赛胜利保留，可惜没能走完整条路。"
                : drone ? `${message} 无人机把你抓走了！` : `${message} 你坠入了深渊……`,
              "bad",
            );
          }
        } else if (!passed) {
          play(sfx.fail);
          fireScene("oppfall");
          showFeedback("电脑坠落了！你已获胜——可以继续走完看美景，或现在结束。", "good");
        } else {
          showFeedback(`电脑接了「${cleanWord}」${entry ? ` ${entry.pinyin}` : ""}，轮到你了！`, "info");
        }
        setCandidates(null);
        setHelpWords(null);
        setHelpPick(null);
        setTextInput("");
        setRecognized("");
        refresh();
        return true;
      } catch (e) {
        showFeedback(e instanceof Error ? e.message : "提交失败，请重试。", "info");
        return false;
      } finally {
        submittingRef.current = false;
      }
    },
    [room, session, targetChar, usedWords, remainingSec, elapsedSec, play, fireScene, showFeedback, refresh],
  );

  // 最新值放进 ref：电脑回合的定时器不能依赖每0.2秒就变的倒计时/房间对象，
  // 否则 effect 反复清理会把电脑出词的定时器清掉，电脑永远不回应。
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const roomRef = useRef(room);
  roomRef.current = room;
  const usedWordsRef = useRef(usedWords);
  usedWordsRef.current = usedWords;

  // 我的回合超时
  useEffect(() => {
    if (!room || !myTurn || room.status !== "playing") return;
    const key = `${room.turnStartedAt}-${room.currentSeat}`;
    if (remainingSec <= 5.2 && remainingSec > 0 && Math.ceil(remainingSec) !== Math.ceil(remainingSec + 0.2)) play(sfx.tick);
    if (remainingSec <= 0 && timeoutGuardRef.current !== key) {
      timeoutGuardRef.current = key;
      void submit({ word: "", usedHelp: false, inputMethod: "system", recognizedText: "", forceResult: "timeout" })
        .then((ok) => { if (!ok && timeoutGuardRef.current === key) timeoutGuardRef.current = ""; });
    }
  }, [room, myTurn, remainingSec, submit, play]);

  // 电脑回合：只依赖稳定的回合标识（回合开始时间+已走回合数），
  // 倒计时刷新和房间轮询都不会打断电脑出词；提交失败自动重试几次。
  const isComputerTurn =
    !!room && room.solo && room.status === "playing" && room.currentSeat !== session.seat;
  const computerTurnKey = isComputerTurn && room ? `${room.turnStartedAt}-${room.turns.length}` : "";
  useEffect(() => {
    if (!isComputerTurn || !computerTurnKey) return;
    if (computerGuardRef.current === computerTurnKey) return;
    computerGuardRef.current = computerTurnKey;
    let cancelled = false;
    let timer = 0;
    const attempt = (triesLeft: number) => {
      timer = window.setTimeout(() => {
        if (cancelled) return;
        const cur = roomRef.current;
        // 回合已经变了（电脑已出词/比赛结束）就停手
        if (!cur || cur.status !== "playing" || cur.currentSeat === session.seat) return;
        if (`${cur.turnStartedAt}-${cur.turns.length}` !== computerTurnKey) return;
        if (!session.computerToken) {
          showFeedback("电脑对手凭证丢失，请退出后重新开一局单人练习。", "bad");
          return;
        }
        const oppSteps = cur.players.find((p) => p.seat !== session.seat)?.stepsDone ?? 0;
        const move = computerMove(
          cur.currentWord.slice(-1),
          usedWordsRef.current,
          cur.mode,
          cur.hskMax,
          oppSteps,
        );
        void submitRef
          .current(
            move
              ? { word: move.word, usedHelp: false, inputMethod: "computer", recognizedText: "", token: session.computerToken }
              : { word: "", usedHelp: false, inputMethod: "computer", recognizedText: "电脑接不上", token: session.computerToken, forceResult: "timeout" },
          )
          .then((ok) => {
            if (ok || cancelled) return;
            if (triesLeft > 0) attempt(triesLeft - 1);
            else {
              computerGuardRef.current = "";
              showFeedback("电脑这一回合提交失败，请稍等或退出后重新开一局。", "bad");
            }
          });
      }, triesLeft === 5 ? 1400 + Math.random() * 1200 : 1500);
    };
    attempt(5);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isComputerTurn, computerTurnKey, session.seat, session.computerToken, showFeedback]);

  // 观察对方动作与比赛结束
  useEffect(() => {
    const prev = prevRoomRef.current;
    prevRoomRef.current = room;
    if (!room || !prev) return;
    if (prev.continueState !== "choice" && room.continueState === "choice" && room.winnerSeat === session.seat) {
      play(sfx.win);
    }
    if (prev.status !== "finished" && room.status === "finished") {
      if (room.winnerSeat === session.seat) {
        // 美景揭示由 iWon 状态传给 Scene3D 持续驱动，这里只放胜利音效，
        // 不再靠一次性定时事件（错过状态变化瞬间就会看不到美景）。
        play(sfx.win);
      } else if (room.winnerSeat === null) {
        showFeedback("平局！浓雾没有散开——再来一局分胜负吧。", "info");
      }
    }
    // 对方刚接上一个词（双人）
    if (!room.solo && room.turns.length > prev.turns.length) {
      const last = room.turns[room.turns.length - 1];
      if (last && last.seat !== session.seat) {
        if (last.result === "pass" || last.result === "pending") {
          showFeedback(`对方接了「${last.word}」${last.pinyin ? ` ${last.pinyin}` : ""}，轮到你！`, "info");
        } else if (room.status === "finished" || room.continueState === "choice") {
          fireScene("oppfall");
        }
      }
    }
  }, [room, session.seat, play, fireScene, showFeedback]);

  // ---------- 语音 ----------
  const stopListening = useCallback(() => {
    try { recognitionRef.current?.stop(); } catch { /* ignore */ }
    setVoicePhase("idle");
  }, []);

  const startListening = useCallback(async () => {
    if (!room) return;
    const Ctor = getRecognitionCtor();
    if (!Ctor) {
      const res: MicResult = {
        status: "unsupported",
        message: "这个浏览器不支持语音识别，建议用 Chrome 打开游戏链接试语音；也可以先用文字输入试玩。",
      };
      setMic(res);
      setMicHintDismissed(false);
      return;
    }
    // 先请求麦克风权限，拿到后再启动识别；每一步都给即时反馈，错误不静默
    if (mic?.status !== "granted") {
      setVoicePhase("requesting");
      showFeedback("正在请求麦克风权限，请在弹窗里点“允许”…", "info");
      const res = await requestMicrophone();
      setMic(res);
      if (res.status !== "granted") {
        setVoicePhase("idle");
        setMicHintDismissed(false);
        return;
      }
      showFeedback("麦克风已打开，正在启动语音识别…", "info");
    }
    stopListening();
    const rec = new Ctor();
    rec.lang = "zh-CN";
    rec.interimResults = true;
    rec.maxAlternatives = 4;
    rec.continuous = false;
    recognitionRef.current = rec;
    setInterim("");
    rec.onresult = (e) => {
      let interimText = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (!r) continue;
        if (r.isFinal) {
          const alts: string[] = [];
          for (let k = 0; k < r.length; k++) {
            const alt = r[k];
            if (alt) alts.push(alt.transcript);
          }
          const transcript = alts[0] ?? "";
          setRecognized(transcript);
          setInterim("");
          // 已有候选时，说“一/二/三”选择
          if (candidates && candidates.length > 0) {
            const m = transcript.replace(/[^\u4e00-\u9fff0-9]/g, "");
            const idx = ["一", "二", "三", "四"].indexOf(m[0] ?? "") >= 0
              ? ["一", "二", "三", "四"].indexOf(m[0] ?? "")
              : /^[1-4]$/.test(m[0] ?? "") ? Number(m[0]) - 1 : -1;
            const pick = idx >= 0 ? candidates[idx] : undefined;
            if (pick) {
              void submit({ word: pick.word, usedHelp: false, inputMethod: "voice", recognizedText: transcript });
              return;
            }
          }
          const cands = voiceCandidates(transcript, alts.slice(1), targetChar, usedWords, room.mode);
          if (cands.length === 0) {
            showFeedback(`听到了「${transcript}」，但没找到能接「${targetChar}」的词——这不算你错，请重说或换个词。`, "info");
            setCandidates(null);
          } else {
            setCandidates(cands);
            showFeedback("听到了！点选你说的词，或说“一、二、三”确认。", "info");
          }
        } else {
          interimText += r[0]?.transcript ?? "";
        }
      }
      if (interimText) setInterim(interimText);
    };
    rec.onstart = () => {
      setVoicePhase("listening");
      showFeedback("正在听，请说出接龙词…", "info");
    };
    rec.onerror = (e) => {
      setVoicePhase("idle");
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        const res: MicResult = {
          status: "denied",
          message:
            "麦克风权限被拒绝：请点地址栏左侧的图标，把麦克风改为“允许”，刷新页面后再试；也可以先用文字输入试玩。",
        };
        setMic(res);
        setMicHintDismissed(false);
      } else if (e.error === "audio-capture") {
        const res: MicResult = {
          status: "notfound",
          message: "没有检测到麦克风设备，请检查耳机或麦克风是否连接好；也可以先用文字输入试玩。",
        };
        setMic(res);
        setMicHintDismissed(false);
      } else if (e.error === "no-speech") {
        showFeedback("没听清：没有听到声音，请靠近麦克风，点按钮再说一次。", "info");
      } else if (e.error === "network") {
        showFeedback("语音识别服务连不上，请检查网络后重试，或先用文字输入试玩。", "bad");
      } else if (e.error !== "aborted") {
        showFeedback("语音识别出错，请点按钮重试，或用文字输入试玩。", "info");
      }
    };
    rec.onend = () => setVoicePhase((p) => (p === "listening" ? "idle" : p));
    try {
      rec.start();
      setVoicePhase("listening");
    } catch {
      setVoicePhase("idle");
      showFeedback("语音识别启动失败，请点按钮重试，或用文字输入试玩。", "info");
    }
  }, [room, candidates, targetChar, usedWords, submit, showFeedback, stopListening, mic]);

  const requestHelp = async () => {
    if (!room || !me || me.helpsLeft <= 0) return;
    try {
      const res = await api.useHelp({ code: session.code, token: session.token });
      if (!res.ok) {
        showFeedback("求助额度已用完。", "info");
        refresh();
        return;
      }
      play(sfx.click);
      setHelpWords(helpCandidates(targetChar, usedWords, room.hskMax));
      setHelpPick(null);
      refresh();
    } catch {
      showFeedback("求助失败，请重试。", "info");
    }
  };

  const surrender = async () => {
    try {
      await api.surrender({ code: session.code, token: session.token });
      play(sfx.fail);
      fireScene("fall");
      setConfirmSurrender(false);
      refresh();
    } catch {
      showFeedback("认输失败，请重试。", "info");
    }
  };

  const claimGone = async () => {
    try {
      const res = await api.claimOpponentGone({ code: session.code, token: session.token });
      if (!res.ok) showFeedback(res.error ?? "还不能判定对方离开。", "info");
      refresh();
    } catch {
      showFeedback("操作失败，请重试。", "info");
    }
  };

  const chooseContinue = async () => {
    setContinueBusy(true);
    try {
      const res = await api.chooseContinue({ code: session.code, token: session.token });
      if (!res.ok) showFeedback(res.error ?? "选择继续失败，请重试。", "info");
      else {
        play(sfx.click);
        showFeedback("继续挑战！走满步数就能看完整美景，还有完成奖励分。", "good");
      }
      refresh();
    } catch {
      showFeedback("选择继续失败，请重试。", "info");
    } finally {
      setContinueBusy(false);
    }
  };

  const endNow = async () => {
    setContinueBusy(true);
    try {
      const res = await api.endNow({ code: session.code, token: session.token });
      if (!res.ok) showFeedback(res.error ?? "结束失败，请重试。", "info");
      refresh();
    } catch {
      showFeedback("结束失败，请重试。", "info");
    } finally {
      setContinueBusy(false);
    }
  };

  if (!room) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#070b16] px-4 text-center text-slate-200">
        <div>
          <Footprints className="mx-auto h-10 w-10 animate-pulse text-cyan-300" />
          <p className="mt-3">{roomLoading ? "正在进入深渊石板路……" : "找不到这个房间，可能已过期。"}</p>
          {!roomLoading && (
            <button type="button" onClick={onExit} className="mt-4 rounded-xl bg-cyan-600 px-5 py-2.5 font-bold text-white">
              回到首页
            </button>
          )}
        </div>
      </div>
    );
  }

  const oppGoneSec = opp && !opp.isComputer ? Math.floor((Date.now() + serverOffsetRef.current - opp.lastSeenAt) / 1000) : 0;
  const chain = [session.startWord, ...room.turns.filter((t) => t.result === "pass" || t.result === "pending").map((t) => t.word)].filter(Boolean);

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-[#070b16] text-slate-100">
      <Scene3D
        mySteps={me?.stepsDone ?? 0}
        oppSteps={opp?.stepsDone ?? 0}
        stepsTarget={room.stepsTarget}
        event={sceneEvent}
        revealDestination={showReveal ? destId : null}
        revealRatio={revealRatio}
        followOpponent={continuing && !iAmWinner}
      />
      <div className={`pointer-events-none absolute inset-x-0 top-0 bg-gradient-to-b to-transparent ${showReveal ? "h-24 from-black/45" : "h-28 from-black/70"}`} />
      <div className={`pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t to-transparent ${showReveal ? "h-28 from-black/50" : "h-56 from-black/85 via-black/45"}`} />

      {/* 顶部HUD */}
      <header className="relative z-10 shrink-0 px-3 pt-safe">
        <div className="mx-auto flex max-w-3xl items-stretch gap-2 pt-2">
          <PlayerPlate
            name={me?.codeName ?? "我"}
            score={me?.score ?? 0}
            steps={me?.stepsDone ?? 0}
            target={room.stepsTarget}
            color="cyan"
            active={myTurn}
            state={me?.state ?? ""}
            helpsLeft={room.mode === "easy" ? me?.helpsLeft : undefined}
          />
          <div className="flex shrink-0 flex-col items-center justify-center rounded-2xl border border-white/12 bg-black/55 px-2.5 backdrop-blur">
            <span className="text-[10px] font-bold tracking-widest text-slate-400">
              {room.mode === "easy" ? "容易" : "挑战"} · {room.stepsTarget}步
            </span>
            <span className="font-serif text-lg font-black text-white">VS</span>
            <span className="hidden text-[10px] text-slate-400 sm:block">房间 {room.code}</span>
          </div>
          <PlayerPlate
            name={opp?.codeName ?? "等待对手…"}
            score={opp?.score ?? 0}
            steps={opp?.stepsDone ?? 0}
            target={room.stepsTarget}
            color="orange"
            active={!myTurn && room.status === "playing" && !!opp}
            state={opp?.state ?? ""}
            helpsLeft={room.mode === "easy" && opp && !opp.isComputer ? opp.helpsLeft : undefined}
            gone={oppGoneSec > 20 && room.status === "playing"}
          />
          <div className="flex shrink-0 flex-col gap-1.5">
            <button
              type="button"
              aria-label={soundOn ? "关闭音效" : "打开音效"}
              onClick={toggleSound}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/12 bg-black/55 text-slate-200 backdrop-blur"
            >
              {soundOn ? <Volume2 className="h-5 w-5" /> : <VolumeX className="h-5 w-5" />}
            </button>
            <button
              type="button"
              aria-label="离开房间回首页"
              onClick={onExit}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/12 bg-black/55 text-slate-200 backdrop-blur"
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
          </div>
        </div>
      </header>

      {/* 中部：当前词与目标字 */}
      <section className="relative z-10 flex min-h-0 flex-1 flex-col items-center justify-start overflow-hidden px-4 pt-3 text-center" aria-live="polite">
        {room.status === "waiting" ? (
          <div className="mt-6 w-full max-w-md rounded-3xl border border-white/14 bg-[#0b1224]/90 p-5 shadow-2xl backdrop-blur-md">
            <Users className="mx-auto h-9 w-9 text-cyan-300" />
            <h2 className="mt-2 text-xl font-black text-white">等待对手加入</h2>
            {(() => {
              // 独立站是顶层网页，直接复制带房间码的完整邀请链接，同学点开自动填码。
              const invite = buildInviteCopy({
                currentUrl: window.location.href,
                roomCode: room.code,
              });
              const copyInvite = async () => {
                try {
                  if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(invite.text);
                  } else {
                    const ta = document.createElement("textarea");
                    ta.value = invite.text;
                    ta.style.position = "fixed";
                    ta.style.opacity = "0";
                    document.body.appendChild(ta);
                    ta.select();
                    const ok = document.execCommand("copy");
                    ta.remove();
                    if (!ok) throw new Error("copy failed");
                  }
                  setCopyState("copied");
                } catch {
                  setCopyState("failed");
                }
                window.setTimeout(() => setCopyState("idle"), 2600);
              };
              return (
                <>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-300">
                    {"复制下面的邀请链接发给同学，他点开就会自动填好房间码，填好玩家代号就能和你对战。"}
                  </p>
                  <div className="mt-4 flex items-center justify-center gap-2">
                    <span className="rounded-2xl bg-white/10 px-5 py-3 font-mono text-3xl font-black tracking-[0.25em] text-white">{room.code}</span>
                  </div>
                  <button
                    type="button"
                    aria-label={invite.buttonLabel}
                    onClick={() => void copyInvite()}
                    className="mt-3 flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-cyan-600 font-black text-white"
                  >
                    {copyState === "copied" ? <Check className="h-5 w-5" /> : <Copy className="h-5 w-5" />}
                    {copyState === "copied" ? invite.copiedLabel : invite.buttonLabel}
                  </button>
                  <p role="status" className="mt-2.5 text-xs leading-relaxed text-slate-400">
                    {copyState === "failed"
                      ? "复制失败：请长按选中下面这条链接手动复制，或让同学打开游戏链接后输入上面的房间码。"
                      : invite.hint}
                  </p>
                  {copyState === "failed" && (
                    <p className="mt-1.5 break-all rounded-xl bg-black/40 px-3 py-2 text-left font-mono text-[11px] leading-relaxed text-cyan-100 select-all">
                      {invite.text}
                    </p>
                  )}
                </>
              );
            })()}
            <p className="mt-3 text-xs text-slate-400">
              {room.mode === "easy" ? "容易模式" : "挑战模式"} · 每人{room.stepsTarget}步 · HSK {room.hskMax}级以内 · 起始词「{room.currentWord}」
            </p>
          </div>
        ) : iWon || choicePending ? (
          <div className="pointer-events-none mt-1 px-2">
            <p className="inline-flex items-center gap-1.5 rounded-full bg-black/45 px-3.5 py-1.5 text-sm font-black tracking-[0.25em] text-amber-200 backdrop-blur">
              <Trophy className="h-4 w-4" /> {choicePending ? (iAmWinner ? "你已经获胜！" : "对方已获胜") : "你赢了！"}
            </p>
            <h2 className="mt-2.5 font-serif text-4xl font-black leading-tight text-white drop-shadow-[0_3px_22px_rgba(0,0,0,0.85)] sm:text-5xl">
              {choicePending
                ? iAmWinner
                  ? room.endReason === "surrender"
                    ? "对方认输了"
                    : room.endReason === "opponent_left"
                      ? "对方离开了"
                      : "对方坠落了"
                  : "浓雾依旧"
                : room.endReason.startsWith("continue_fall")
                  ? "比赛已获胜，可惜没能走完整条路"
                  : fullReveal
                    ? `你抵达了${destName}`
                    : `你看到了${destName}的一部分`}
            </h2>
            <p className="mt-1.5 text-sm font-semibold text-slate-100 drop-shadow-[0_2px_10px_rgba(0,0,0,0.9)]">
              {choicePending
                ? iAmWinner
                  ? `胜负已锁定。你已走 ${me?.stepsDone}/${room.stepsTarget} 步——继续走完看完整美景，还是现在结束？`
                  : "对方正在选择是否继续走完。终点美景只有胜者能看到。"
                : room.endReason.startsWith("continue_fall")
                  ? `雾还没有完全散开，你看到了${destName}的一部分。`
                  : fullReveal
                    ? "浓雾散开——这片美景只有胜者能看到。"
                    : "按已走步数揭示了一部分美景，雾还没有完全散开。"}
            </p>
            {feedback && (
              <p role="status" className="mx-auto mt-2.5 max-w-md rounded-full bg-black/50 px-4 py-1.5 text-[13px] font-semibold text-slate-100 backdrop-blur">
                {feedback.text}
              </p>
            )}
          </div>
        ) : (
          <>
            {continuing && (
              <p className="mb-2 rounded-full bg-amber-400/20 px-3.5 py-1.5 text-[13px] font-black text-amber-100 backdrop-blur">
                {iAmWinner
                  ? `已锁定胜利 · 继续走完看完整美景（还剩 ${room.stepsTarget - (me?.stepsDone ?? 0)} 步）`
                  : `对方继续挑战中 · 已走 ${opp?.stepsDone}/${room.stepsTarget} 步`}
              </p>
            )}
            <p className="text-xs font-bold tracking-[0.3em] text-slate-300/90">
              {finished ? "比赛结束" : continuing ? (iAmWinner ? "继续挑战 · 轮到你了" : "对方继续挑战中") : myTurn ? "轮到你了" : opp?.isComputer ? "电脑思考中…" : "对方回合"}
            </p>
            <div className="mt-1 flex items-end justify-center gap-2">
              <span className="font-serif text-5xl font-black text-white drop-shadow-[0_3px_20px_rgba(0,0,0,0.8)] sm:text-6xl">
                {room.currentWord}
              </span>
              {room.currentPinyin && (
                <span className="pb-1.5 text-base font-semibold text-cyan-200">{room.currentPinyin}</span>
              )}
              {room.currentLevel > 0 && (
                <span className="mb-1.5 rounded-full bg-amber-400/20 px-2 py-0.5 text-[11px] font-bold text-amber-200">
                  HSK {room.currentLevel}
                </span>
              )}
            </div>
            {!finished && (
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                <span className="rounded-full border border-cyan-300/40 bg-cyan-400/15 px-3 py-1 text-sm font-bold text-cyan-100">
                  用「<span className="font-serif text-lg">{targetChar}</span>」{room.mode === "easy" ? "或同音字" : ""}开头接龙
                </span>
                {dangerOptions <= 10 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-red-400/50 bg-red-500/20 px-3 py-1 text-sm font-bold text-red-100">
                    <AlertTriangle className="h-4 w-4" /> 危险末字：只剩约{dangerOptions}个词可接
                  </span>
                )}
              </div>
            )}
            {!finished && room.status === "playing" && !choicePending && (
              <div className="mt-3 w-full max-w-sm" aria-label={`剩余时间 ${Math.ceil(remainingSec)} 秒`}>
                <div className="flex items-center justify-between text-xs font-bold text-slate-300">
                  <span className="inline-flex items-center gap-1"><Timer className="h-3.5 w-3.5" /> {myTurn ? "你的时间" : "对方时间"}</span>
                  <span className={remainingSec <= 5 && !pausedNow ? "text-red-300" : ""}>
                    {Math.ceil(remainingSec)}秒{pausedNow ? " · 已暂停" : ""}
                  </span>
                </div>
                <div className="mt-1 h-2 overflow-hidden rounded-full bg-white/15">
                  <div
                    className={`h-full rounded-full transition-[width] duration-200 ${remainingSec <= 5 ? "bg-red-500" : myTurn ? "bg-cyan-400" : "bg-orange-400"}`}
                    style={{ width: `${Math.max(0, Math.min(100, (remainingSec / limitSec) * 100))}%` }}
                  />
                </div>
              </div>
            )}
            {feedback && (
              <p
                role="status"
                className={`mt-3 max-w-md rounded-2xl px-4 py-2.5 text-sm font-semibold backdrop-blur ${
                  feedback.kind === "good"
                    ? "bg-emerald-500/25 text-emerald-50"
                    : feedback.kind === "bad"
                      ? "bg-red-500/30 text-red-50"
                      : "bg-black/55 text-slate-100"
                }`}
              >
                {feedback.text}
              </p>
            )}
            {finished && !iWon && (
              <div className="mt-4 w-full max-w-md rounded-3xl border border-white/14 bg-[#0b1224]/88 p-5 shadow-2xl backdrop-blur-md">
                {isDraw ? (
                  <>
                    <Swords className="mx-auto h-10 w-10 text-slate-300" />
                    <h2 className="mt-1 font-serif text-3xl font-black text-white">平局</h2>
                    <p className="mt-1 text-sm text-slate-200">分数相同，浓雾没有散开。再来一局分胜负！</p>
                  </>
                ) : (
                  <>
                    <h2 className="mt-1 font-serif text-3xl font-black text-white">浓雾依旧</h2>
                    <p className="mt-1 text-sm text-slate-200">
                      {room.endReason === "surrender" && me?.state === "surrendered"
                        ? "你认输了，终点的惊喜留给了胜者。"
                        : "这一局输了，终点的惊喜只有胜者能看到。再接再厉！"}
                    </p>
                  </>
                )}
                <p className="mt-3 text-sm text-slate-300">
                  {me?.codeName} {me?.score}分 · {me?.stepsDone}步　|　{opp?.codeName} {opp?.score}分 · {opp?.stepsDone}步
                </p>
                <div className="mt-4 grid grid-cols-2 gap-2">
                  <button type="button" onClick={onExit} className="min-h-12 rounded-2xl bg-gradient-to-r from-cyan-500 to-sky-600 font-black text-white">
                    再来一局
                  </button>
                  <button type="button" onClick={onTeacher} className="min-h-12 rounded-2xl border border-white/18 bg-white/8 font-bold text-white">
                    教师后台看数据
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* 底部控制区 */}
      <footer className="relative z-10 shrink-0 px-3 pb-safe">
        <div className="mx-auto max-w-3xl pb-3">
          {chain.length > 1 && !showReveal && (
            <div className="mb-2 flex gap-1.5 overflow-x-auto pb-1" aria-label="接龙记录">
              {chain.map((w, i) => (
                <span key={`${w}-${i}`} className="shrink-0 rounded-full bg-black/55 px-2.5 py-1 font-serif text-sm font-bold text-slate-100 backdrop-blur">
                  {i > 0 && <span className="mr-1 text-cyan-400">→</span>}{w}
                </span>
              ))}
            </div>
          )}

          {iWon && !settlementReady && (
            <p role="status" className="mx-auto w-fit rounded-full bg-black/50 px-4 py-2 text-sm font-semibold text-amber-100 backdrop-blur">
              欣赏美景 · {destName}（浓雾正在散开……）
            </p>
          )}
          {iWon && settlementReady && (
            <div className="mx-auto max-w-xl rounded-3xl border border-amber-300/35 bg-[#0b1224]/72 p-3 shadow-2xl backdrop-blur-md sm:p-4">
              {showScore ? (
                <>
                  <div className="grid grid-cols-2 gap-2 text-center">
                    <div className="rounded-2xl bg-cyan-400/12 px-3 py-2.5">
                      <p className="truncate text-sm font-bold text-cyan-100">{me?.codeName}（你）</p>
                      <p className="mt-0.5 text-2xl font-black text-white">{me?.score}分</p>
                      <p className="text-xs text-slate-300">走了 {me?.stepsDone}/{room.stepsTarget} 步</p>
                    </div>
                    <div className="rounded-2xl bg-orange-400/12 px-3 py-2.5">
                      <p className="truncate text-sm font-bold text-orange-100">{opp?.codeName}</p>
                      <p className="mt-0.5 text-2xl font-black text-white">{opp?.score}分</p>
                      <p className="text-xs text-slate-300">走了 {opp?.stepsDone}/{room.stepsTarget} 步</p>
                    </div>
                  </div>
                  <p className="mt-2.5 text-center text-xs leading-relaxed text-slate-300">
                    {room.mode === "easy" ? "容易模式" : "挑战模式"} · 每人{room.stepsTarget}步 ·{" "}
                    {room.endReason === "continue_complete"
                      ? `继续走满步数，完成奖励 +${room.completionBonus}分`
                      : room.endReason.startsWith("continue_fall")
                        ? "继续途中坠落，胜利保留"
                        : room.endReason === "end_now" || room.endReason === "continue_end_now"
                          ? "选择现在结束，按步数揭示美景"
                          : room.endReason === "score"
                            ? "走满步数，分数获胜"
                            : room.endReason === "surrender"
                              ? "对方认输"
                              : room.endReason === "opponent_left"
                                ? "对方离开"
                                : opp?.isComputer
                                  ? "电脑接不上，坠入深渊"
                                  : "对方接不上"}
                    {" "}· 终点「{destName}」
                  </p>
                  {chain.length > 1 && (
                    <p className="mt-1.5 max-h-16 overflow-y-auto text-center font-serif text-sm leading-relaxed text-slate-200">
                      {chain.join(" → ")}
                    </p>
                  )}
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button type="button" onClick={onExit} className="min-h-12 rounded-2xl bg-gradient-to-r from-amber-500 to-orange-600 font-black text-white">
                      再来一局
                    </button>
                    <button type="button" onClick={onTeacher} className="min-h-12 rounded-2xl border border-white/18 bg-white/8 font-bold text-white">
                      教师后台看数据
                    </button>
                  </div>
                </>
              ) : (
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                  <p className="flex-1 text-center text-sm font-semibold text-slate-100 sm:text-left">
                    欣赏美景：<span className="font-serif text-base font-black text-amber-200">{destName}</span>
                    <span className="block text-xs font-normal text-slate-300">慢慢看，看够了再查看成绩。</span>
                  </p>
                  <div className="grid shrink-0 grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setShowScore(true)}
                      className="min-h-12 rounded-2xl border border-amber-300/50 bg-amber-400/15 px-5 font-black text-amber-100"
                    >
                      查看成绩
                    </button>
                    <button type="button" onClick={onExit} className="min-h-12 rounded-2xl bg-gradient-to-r from-amber-500 to-orange-600 px-5 font-black text-white">
                      再来一局
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {choicePending && (
            <div className="mx-auto max-w-xl rounded-3xl border border-amber-300/35 bg-[#0b1224]/72 p-3 shadow-2xl backdrop-blur-md sm:p-4">
              {iAmWinner ? (
                <>
                  <p className="text-center text-sm font-semibold leading-relaxed text-slate-100">
                    你已经获胜！已走 {me?.stepsDone}/{room.stepsTarget} 步
                    {room.mode === "easy" ? `，求助还剩 ${me?.helpsLeft ?? 0} 次` : ""}。
                    继续自己走完，就能看完整美景并拿完成奖励分；现在结束则按已走步数揭示一部分。
                    <span className="mt-1 block text-xs text-amber-200">
                      选择期间倒计时已暂停；{Math.max(0, Math.ceil((room.turnStartedAt + 12000 - (nowTick + serverOffsetRef.current)) / 1000))} 秒后未选择将自动继续走完（之后仍可点“现在结束”）。
                    </span>
                  </p>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={continueBusy}
                      onClick={() => void chooseContinue()}
                      className="min-h-14 rounded-2xl bg-gradient-to-r from-amber-500 to-orange-600 px-3 text-base font-black text-white disabled:opacity-50"
                    >
                      继续走完看美景
                    </button>
                    <button
                      type="button"
                      disabled={continueBusy}
                      onClick={() => void endNow()}
                      className="min-h-14 rounded-2xl border border-white/20 bg-white/10 px-3 text-base font-black text-white disabled:opacity-50"
                    >
                      现在结束
                    </button>
                  </div>
                </>
              ) : (
                <p role="status" className="py-1.5 text-center text-sm font-semibold leading-relaxed text-slate-200">
                  对方已获胜，正在选择是否继续走完剩余步数。你可以留下来看对方继续挑战的进度，终点美景仍在浓雾之后。
                </p>
              )}
            </div>
          )}

          {room.status === "playing" && !choicePending && (
            <div className="rounded-3xl border border-white/12 bg-[#0b1224]/88 p-3 shadow-2xl backdrop-blur-md sm:p-4">
              {!myTurn ? (
                <p className="py-2 text-center text-sm font-semibold text-slate-300">
                  {continuing && !iAmWinner
                    ? `对方继续挑战中：已走 ${opp?.stepsDone}/${room.stepsTarget} 步，镜头跟着他在石板路上前进。终点美景只有胜者能看到。`
                    : opp?.isComputer ? "电脑正在想词……看它在侧面的石板路上踏步。" : "等待对方接龙……盯着侧面赛道，看他走到哪一步。"}
                  {oppGoneSec > 45 && !room.solo && continueState === "none" && (
                    <button type="button" onClick={() => void claimGone()} className="ml-2 rounded-lg bg-orange-600 px-3 py-1.5 font-bold text-white">
                      对方已离开，判定我获胜
                    </button>
                  )}
                </p>
              ) : helpPick ? (
                <div className="text-center">
                  <p className="text-sm text-slate-300">求助词（得分减半）——大声读出来：</p>
                  <p className="mt-1 font-serif text-4xl font-black text-white">
                    {helpPick.word}
                    <span className="ml-2 align-middle text-base font-semibold text-cyan-200">{helpPick.pinyin} · HSK {helpPick.level}级</span>
                  </p>
                  <div className="mt-3 flex justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => void submit({ word: helpPick.word, usedHelp: true, inputMethod: "help", recognizedText: "" })}
                      className="min-h-12 rounded-2xl bg-emerald-600 px-5 font-black text-white"
                    >
                      我读好了，前进！
                    </button>
                    <button type="button" onClick={() => setHelpPick(null)} className="min-h-12 rounded-2xl border border-white/18 bg-white/8 px-4 font-bold text-white">
                      换一个
                    </button>
                  </div>
                </div>
              ) : helpWords ? (
                <div>
                  <p className="text-center text-sm font-semibold text-slate-200">选一个求助词（读出来就能前进，得分减半）：</p>
                  <div className="mt-2 grid grid-cols-3 gap-2">
                    {helpWords.map((w, i) => (
                      <button
                        key={w.word}
                        type="button"
                        onClick={() => setHelpPick(w)}
                        className="rounded-2xl border border-emerald-400/40 bg-emerald-400/10 px-2 py-3 text-center transition active:scale-[0.98]"
                        aria-label={`求助词${i + 1} ${w.word}`}
                      >
                        <span className="block font-serif text-2xl font-black text-white">{w.word}</span>
                        <span className="mt-0.5 block text-xs text-cyan-200">{w.pinyin}</span>
                        <span className="block text-[11px] text-amber-200">HSK {w.level}级</span>
                      </button>
                    ))}
                  </div>
                  <button type="button" onClick={() => setHelpWords(null)} className="mt-2 w-full py-1.5 text-sm font-semibold text-slate-400">
                    不用求助，自己想
                  </button>
                </div>
              ) : candidates ? (
                <div>
                  <p className="text-center text-sm font-semibold text-slate-200">
                    识别到「{recognized}」——你说的是哪个？点选确认，或说“一、二、三”。
                  </p>
                  <div className="mt-2 flex flex-wrap justify-center gap-2">
                    {candidates.map((c, i) => (
                      <button
                        key={c.word}
                        type="button"
                        onClick={() => void submit({ word: c.word, usedHelp: false, inputMethod: "voice", recognizedText: recognized })}
                        className="rounded-2xl border border-cyan-400/50 bg-cyan-400/15 px-4 py-2.5 text-center transition active:scale-[0.98]"
                        aria-label={`候选${i + 1} ${c.word}`}
                      >
                        <span className="font-serif text-2xl font-black text-white">{c.word}</span>
                        <span className="block text-[11px] text-cyan-200">
                          {c.entry ? `${c.entry.pinyin} · HSK ${c.entry.level}级` : "词表外 · 待老师确认"}
                        </span>
                      </button>
                    ))}
                  </div>
                  <div className="mt-2 flex justify-center gap-2">
                    <button type="button" onClick={() => { setCandidates(null); void startListening(); }} className="rounded-xl border border-white/18 bg-white/8 px-4 py-2 text-sm font-bold text-white">
                      都不是，重说
                    </button>
                    <button type="button" onClick={() => setCandidates(null)} className="rounded-xl px-4 py-2 text-sm font-semibold text-slate-400">
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {!micHintDismissed && mic?.status !== "granted" && mic && (
                    <p
                      role="status"
                      className={`mb-2.5 flex items-start gap-1.5 rounded-xl px-3 py-2 text-[13px] font-semibold leading-relaxed ${
                        mic ? "bg-red-500/15 text-red-100" : "bg-amber-500/15 text-amber-100"
                      }`}
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span className="flex-1">{mic.message}</span>
                      <button
                        type="button"
                        aria-label="关闭麦克风提示"
                        onClick={() => setMicHintDismissed(true)}
                        className="shrink-0 rounded-md p-0.5 text-current opacity-70"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </p>
                  )}
                  <div className="flex items-center gap-2.5">
                    {voiceSupported ? (
                      <button
                        type="button"
                        aria-label={listening ? "点一下结束说话" : "点一下说话说出接龙词"}
                        disabled={voicePhase === "requesting"}
                        onClick={() => { if (listening) stopListening(); else void startListening(); }}
                        className={`flex min-h-16 flex-1 select-none items-center justify-center gap-2 rounded-2xl px-3 text-center text-lg font-black text-white shadow-lg transition disabled:opacity-70 ${
                          listening
                            ? "scale-[0.99] bg-gradient-to-r from-red-500 to-rose-600 shadow-red-500/40"
                            : "bg-gradient-to-r from-cyan-500 to-sky-600 shadow-cyan-500/30"
                        }`}
                      >
                        {listening ? <Mic className="h-6 w-6 shrink-0 animate-pulse" /> : <Mic className="h-6 w-6 shrink-0" />}
                        {voicePhase === "requesting"
                          ? "正在请求麦克风权限…"
                          : listening
                            ? interim ? `听到：${interim}` : "正在听…说完点一下结束"
                            : `点一下说话：用「${targetChar}」接龙`}
                      </button>
                    ) : (
                      <p className="flex min-h-16 flex-1 items-center gap-2 rounded-2xl bg-amber-500/15 px-3 text-sm font-semibold text-amber-100">
                        <MicOff className="h-5 w-5 shrink-0" />
                        这个浏览器不支持语音识别，建议用 Chrome 打开游戏链接；现在可先用文字输入试玩。
                      </p>
                    )}
                    {room.mode === "easy" && (
                      <button
                        type="button"
                        onClick={() => void requestHelp()}
                        disabled={(me?.helpsLeft ?? 0) <= 0}
                        className="flex min-h-16 shrink-0 flex-col items-center justify-center rounded-2xl border border-emerald-400/45 bg-emerald-400/12 px-3.5 font-bold text-emerald-100 disabled:opacity-40"
                        aria-label={`求助，剩余${me?.helpsLeft ?? 0}次`}
                      >
                        <LifeBuoy className="h-6 w-6" />
                        <span className="text-xs">求助 ×{me?.helpsLeft ?? 0}</span>
                      </button>
                    )}
                  </div>
                  {room.allowText || !voiceSupported || (mic !== null && mic.status !== "granted") ? (
                    <>
                    {!room.allowText && (
                      <p className="mt-2 text-center text-xs font-semibold text-amber-200">
                        麦克风不可用，已临时开启文字输入（教师后台会记录为文字输入）。
                      </p>
                    )}
                    <form
                      className="mt-2.5 flex gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const w = textInput.trim();
                        if (!w) {
                          showFeedback("先输入一个词语。", "info");
                          return;
                        }
                        void submit({ word: w, usedHelp: false, inputMethod: "text", recognizedText: "" });
                      }}
                    >
                      <label className="sr-only" htmlFor="text-word">文字输入接龙词（备用）</label>
                      <input
                        id="text-word"
                        value={textInput}
                        onChange={(e) => setTextInput(e.target.value)}
                        {...FIELDS.submitTurn.word}
                        placeholder={`文字输入试玩：以「${targetChar}」开头`}
                        className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/8 px-3.5 py-3 text-base text-white placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
                      />
                      <button type="submit" className="flex shrink-0 items-center gap-1.5 rounded-xl bg-white/14 px-4 font-black text-white">
                        <Keyboard className="h-4 w-4" /> 提交
                      </button>
                    </form>
                    </>
                  ) : (
                    <p className="mt-2 text-center text-xs text-slate-400">本局已关闭文字输入，只能语音接龙。</p>
                  )}
                </>
              )}

              <div className="mt-2.5 flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                  <Sparkles className="h-3.5 w-3.5" /> AI疑难词判定：待接入
                </span>
                {continuing && iAmWinner ? (
                  <button
                    type="button"
                    disabled={continueBusy}
                    onClick={() => void endNow()}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-300/40 bg-amber-400/12 px-3 py-1.5 text-sm font-bold text-amber-100 disabled:opacity-50"
                  >
                    <Flag className="h-4 w-4" /> 现在结束
                  </button>
                ) : confirmSurrender ? (
                  <span className="flex items-center gap-2 text-sm">
                    <span className="text-slate-300">确定认输？</span>
                    <button type="button" onClick={() => void surrender()} className="rounded-lg bg-red-600 px-3 py-1.5 font-bold text-white">认输</button>
                    <button type="button" onClick={() => setConfirmSurrender(false)} className="rounded-lg bg-white/12 px-3 py-1.5 font-bold text-white">继续战斗</button>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmSurrender(true)}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm font-semibold text-slate-400"
                  >
                    <Flag className="h-4 w-4" /> 认输
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </footer>
    </div>
  );
}

function PlayerPlate({
  name,
  score,
  steps,
  target,
  color,
  active,
  state,
  helpsLeft,
  gone,
}: {
  name: string;
  score: number;
  steps: number;
  target: number;
  color: "cyan" | "orange";
  active: boolean;
  state: string;
  helpsLeft?: number;
  gone?: boolean;
}) {
  const accent = color === "cyan" ? "text-cyan-300" : "text-orange-300";
  const bar = color === "cyan" ? "bg-cyan-400" : "bg-orange-400";
  const ring = active ? (color === "cyan" ? "border-cyan-300 shadow-[0_0_18px_rgba(34,211,238,0.45)]" : "border-orange-300 shadow-[0_0_18px_rgba(251,146,60,0.45)]") : "border-white/12";
  return (
    <div className={`min-w-0 flex-1 rounded-2xl border bg-black/55 px-3 py-2 backdrop-blur transition ${ring}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-[13px] font-black text-white">
          {name}
          {state === "fallen" && <span className="ml-1 text-xs text-red-300">已坠落</span>}
          {state === "finished" && <span className="ml-1 text-xs text-emerald-300">已走完</span>}
          {state === "surrendered" && <span className="ml-1 text-xs text-slate-400">已认输</span>}
          {gone && state === "playing" && <span className="ml-1 text-xs text-amber-300">似乎离开了</span>}
        </span>
        <span className={`shrink-0 text-base font-black tabular-nums ${accent}`}>{score}分</span>
      </div>
      <div className="mt-1 flex items-center gap-2">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/15">
          <div className={`h-full rounded-full ${bar} transition-[width] duration-500`} style={{ width: `${Math.min(100, (steps / target) * 100)}%` }} />
        </div>
        <span className="shrink-0 text-[11px] font-bold tabular-nums text-slate-300">
          {steps}/{target}步{helpsLeft !== undefined ? ` · 求助×${helpsLeft}` : ""}
        </span>
      </div>
    </div>
  );
}

// ================= 教师后台 =================
function TeacherView({ onBack }: { onBack: () => void }) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [modeKind, setModeKind] = useState<"supabase" | "api" | "local">("api");
  useEffect(() => { void getModeKind().then(setModeKind); }, []);
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);
  const [search, setSearch] = useState("");
  const [modeFilter, setModeFilter] = useState<"all" | Mode>("all");
  const [dateFilter, setDateFilter] = useState("");
  const [soloFilter, setSoloFilter] = useState<"all" | "solo" | "duo">("all");
  const [openCode, setOpenCode] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["teacher"],
    queryFn: () => api.teacherData({ limit: 100 }),
    refetchInterval: 15000,
  });
  const rooms = useMemo(() => query.data?.rooms ?? [], [query.data]);

  const filtered = rooms.filter((r) => {
    if (modeFilter !== "all" && r.mode !== modeFilter) return false;
    if (soloFilter === "solo" && !r.solo) return false;
    if (soloFilter === "duo" && r.solo) return false;
    if (dateFilter) {
      const d = new Date(r.createdAt);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      if (key !== dateFilter) return false;
    }
    if (search.trim()) {
      const q = search.trim();
      if (!r.players.some((p) => p.codeName.includes(q)) && !r.code.includes(q.toUpperCase())) return false;
    }
    return true;
  });

  const studentStats = useMemo(() => {
    const map = new Map<string, {
      games: number; wins: number; words: Set<string>; levels: number[]; helps: number;
      stuck: Map<string, number>; pending: string[]; fails: number; turns: number;
    }>();
    for (const r of filtered) {
      for (const p of r.players) {
        if (p.isComputer) continue;
        let s = map.get(p.codeName);
        if (!s) {
          s = { games: 0, wins: 0, words: new Set(), levels: [0, 0, 0, 0, 0, 0], helps: 0, stuck: new Map(), pending: [], fails: 0, turns: 0 };
          map.set(p.codeName, s);
        }
        s.games += 1;
        if (r.winnerSeat === p.seat) s.wins += 1;
      }
      for (const t of r.turns) {
        const s = map.get(t.codeName);
        if (!s) continue;
        s.turns += 1;
        if (t.usedHelp) s.helps += 1;
        if (t.result === "pass" && t.word) {
          s.words.add(t.word);
          if (t.level >= 1 && t.level <= 6) s.levels[t.level - 1] = (s.levels[t.level - 1] ?? 0) + 1;
        } else if (t.result === "pending" && t.word) {
          s.words.add(t.word);
          if (!s.pending.includes(t.word)) s.pending.push(t.word);
        } else {
          s.fails += 1;
          if (t.targetChar) s.stuck.set(t.targetChar, (s.stuck.get(t.targetChar) ?? 0) + 1);
        }
      }
    }
    return [...map.entries()].sort((a, b) => b[1].games - a[1].games);
  }, [filtered]);

  const exportCsv = () => {
    // 数据本身由服务器按教师密码校验后才返回；未登录时 rooms 为空，这里再挡一层
    if (!query.data || query.data.denied) return;
    const rows: string[][] = [["房间码", "日期时间", "模式", "类型", "玩家代号", "回合", "目标首字", "词语", "拼音", "HSK等级", "结果", "得分", "求助", "用时秒", "输入方式", "语音识别文本"]];
    for (const r of filtered) {
      for (const t of r.turns) {
        rows.push([
          r.code,
          new Date(t.createdAt).toLocaleString("zh-CN"),
          r.mode === "easy" ? "容易" : "挑战",
          r.solo ? "单人" : "双人",
          t.codeName,
          String(t.seq),
          t.targetChar,
          t.word,
          t.pinyin,
          t.level ? String(t.level) : "",
          RESULT_LABEL[t.result] ?? t.result,
          String(t.score),
          t.usedHelp ? "是" : "否",
          (t.elapsedMs / 1000).toFixed(1),
          t.inputMethod,
          t.recognizedText,
        ]);
      }
    }
    const csv = "﻿" + rows.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `词语接龙-教师数据-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-dvh bg-[#0a0f1e] text-slate-100">
      <header className="sticky top-0 z-10 border-b border-white/10 bg-[#0a0f1e]/92 pt-safe backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 py-3">
          <button type="button" onClick={onBack} aria-label="返回" className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/8">
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="flex items-center gap-2 text-lg font-black">
              <GraduationCap className="h-5 w-5 text-amber-300" /> 教师后台
            </h1>
            <p className="text-xs text-slate-400">只存玩家代号，不存真实姓名和录音。教师后台由服务器密码保护，学生持游戏链接也看不到这里的数据。</p>
          </div>
          {query.data && !query.data.denied && (
            <button
              type="button"
              onClick={exportCsv}
              className="flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2.5 text-sm font-bold text-white"
            >
              <Download className="h-4 w-4" /> 导出CSV
            </button>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 pb-safe">
        <section className="mt-4 flex flex-wrap gap-2" aria-label="筛选">
          <input
            aria-label="按学生代号或房间码搜索"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索学生代号 / 房间码"
            className="min-w-44 flex-1 rounded-xl border border-white/14 bg-white/6 px-3.5 py-2.5 text-white placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none"
          />
          <select aria-label="按模式筛选" value={modeFilter} onChange={(e) => setModeFilter(e.target.value as "all" | Mode)} className="rounded-xl border border-white/14 bg-[#131c33] px-3 py-2.5">
            <option value="all">全部模式</option>
            <option value="easy">容易</option>
            <option value="challenge">挑战</option>
          </select>
          <select aria-label="按类型筛选" value={soloFilter} onChange={(e) => setSoloFilter(e.target.value as "all" | "solo" | "duo")} className="rounded-xl border border-white/14 bg-[#131c33] px-3 py-2.5">
            <option value="all">双人+单人</option>
            <option value="duo">只看双人</option>
            <option value="solo">只看单人</option>
          </select>
          <input
            aria-label="按日期筛选"
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className="rounded-xl border border-white/14 bg-[#131c33] px-3 py-2.5 text-white [color-scheme:dark]"
          />
          {dateFilter && (
            <button type="button" onClick={() => setDateFilter("")} className="rounded-xl bg-white/8 px-3 py-2.5 text-sm font-semibold">
              清除日期
            </button>
          )}
        </section>

        {query.data?.local && (
          <p role="status" className="mt-4 rounded-2xl bg-amber-500/15 px-4 py-3 text-sm font-semibold leading-relaxed text-amber-100">
            本地模式：尚未连接后端，下面只显示这台浏览器里单人练习的数据，可正常导出 CSV。
            部署后端并在 config.js 填好地址后，这里会显示所有学生的双人/单人比赛数据（需教师密码登录）。
          </p>
        )}
        {query.isPending && <p className="mt-10 text-center text-slate-400">正在加载比赛数据……</p>}
        {query.data?.denied && (
          <form
            className="mx-auto mt-10 max-w-sm rounded-3xl border border-amber-400/40 bg-amber-400/10 px-5 py-8 text-center"
            onSubmit={(e) => {
              e.preventDefault();
              if (!password) { setLoginError("请输入教师密码。"); return; }
              setLoggingIn(true);
              setLoginError("");
              void api.teacherLogin({ email, password })
                .then(async (res) => {
                  if (!res.ok) { setLoginError(res.error ?? "密码不正确，请重试。"); return; }
                  setPassword("");
                  await queryClient.invalidateQueries({ queryKey: ["teacher"] });
                })
                .catch(() => setLoginError("登录失败，请检查网络后重试。"))
                .finally(() => setLoggingIn(false));
            }}
          >
            <p className="text-lg font-black text-amber-100">教师后台需要密码</p>
            <p className="mt-1 text-sm leading-relaxed text-slate-300">
              {modeKind === "supabase"
                ? "请输入老师的 Supabase 教师账号（邮箱+密码）。账号需先在 Supabase 控制台创建，并把邮箱加入教师白名单表，详见 README。"
                : "请输入老师在服务器上设置的教师密码（环境变量 TEACHER_PASSWORD）。若还没设置，教师后台处于禁用状态，请先按 README 设置后重启服务。"}
            </p>
            {modeKind === "supabase" && (
              <>
                <label className="mt-4 block text-left text-sm font-semibold text-slate-200" htmlFor="teacher-email">
                  教师账号邮箱
                </label>
                <input
                  id="teacher-email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="teacher@example.com"
                  className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/8 px-3.5 py-3 text-white placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
                />
              </>
            )}
            <label className="mt-4 block text-left text-sm font-semibold text-slate-200" htmlFor="teacher-password">
              教师密码
            </label>
            <input
              id="teacher-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="输入教师密码"
              className="mt-1.5 w-full rounded-xl border border-white/15 bg-white/8 px-3.5 py-3 text-white placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
            />
            {loginError && <p role="alert" className="mt-2 text-left text-sm text-red-300">{loginError}</p>}
            <button
              type="submit"
              disabled={loggingIn}
              className="mt-4 flex min-h-12 w-full items-center justify-center rounded-2xl bg-amber-500 font-black text-white disabled:opacity-50"
            >
              {loggingIn ? "正在登录…" : "登录教师后台"}
            </button>
          </form>
        )}
        {query.error && <p className="mt-10 text-center text-red-300">数据加载失败，请刷新重试。</p>}
        {!query.isPending && !query.data?.denied && filtered.length === 0 && (
          <div className="mt-10 rounded-3xl border border-dashed border-white/18 px-4 py-10 text-center text-slate-400">
            还没有比赛记录。先开一局单人练习试玩，数据会自动出现在这里。
          </div>
        )}

        {studentStats.length > 0 && (
          <section className="mt-6" aria-label="学生汇总">
            <h2 className="text-base font-black">学生汇总（当前筛选）</h2>
            <div className="mt-2 grid gap-2.5 sm:grid-cols-2">
              {studentStats.map(([name, s]) => {
                const stuckTop = [...s.stuck.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
                const maxLevel = Math.max(1, ...s.levels);
                return (
                  <article key={name} className="rounded-2xl border border-white/10 bg-white/5 p-4">
                    <div className="flex items-baseline justify-between">
                      <h3 className="text-lg font-black text-white">{name}</h3>
                      <span className="text-xs text-slate-400">{s.games}局 · 胜{s.wins} · 回合{s.turns}</span>
                    </div>
                    <div className="mt-2 grid grid-cols-4 gap-2 text-center">
                      <Stat label="词汇量" value={String(s.words.size)} />
                      <Stat label="求助次数" value={String(s.helps)} />
                      <Stat label="失败回合" value={String(s.fails)} />
                      <Stat label="待确认词" value={String(s.pending.length)} />
                    </div>
                    <div className="mt-3">
                      <p className="text-xs font-semibold text-slate-400">用词HSK等级分布</p>
                      <div className="mt-1 flex items-end gap-1.5">
                        {s.levels.map((n, i) => (
                          <div key={i} className="flex flex-1 flex-col items-center gap-1">
                            <span className="text-[10px] tabular-nums text-slate-400">{n}</span>
                            <div className="w-full rounded-t bg-cyan-400/70" style={{ height: `${6 + (n / maxLevel) * 34}px` }} />
                            <span className="text-[10px] text-slate-500">{i + 1}级</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    {stuckTop.length > 0 && (
                      <p className="mt-2.5 text-xs text-slate-300">
                        常卡首字：{stuckTop.map(([ch, n]) => `「${ch}」×${n}`).join("　")}
                      </p>
                    )}
                    {s.pending.length > 0 && (
                      <p className="mt-1 text-xs text-amber-200">待老师确认的词：{s.pending.join("、")}</p>
                    )}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        <section className="mt-6 pb-8" aria-label="比赛列表">
          <h2 className="text-base font-black">比赛记录（{filtered.length}局）</h2>
          <div className="mt-2 grid gap-2.5">
            {filtered.map((r) => {
              const open = openCode === r.code;
              const winner = r.players.find((p) => p.seat === r.winnerSeat);
              return (
                <article key={r.code} className="overflow-hidden rounded-2xl border border-white/10 bg-white/5">
                  <button
                    type="button"
                    onClick={() => setOpenCode(open ? null : r.code)}
                    aria-expanded={open}
                    className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left"
                  >
                    <span className="font-mono font-black tracking-wider text-white">{r.code}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${r.mode === "easy" ? "bg-emerald-400/18 text-emerald-200" : "bg-orange-400/18 text-orange-200"}`}>
                      {r.mode === "easy" ? "容易" : "挑战"}
                    </span>
                    <span className="rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-bold text-slate-300">{r.solo ? "单人" : "双人"}</span>
                    <span className="text-sm font-semibold text-slate-200">
                      {r.players.map((p) => `${p.codeName} ${p.score}分/${p.stepsDone}步`).join("　vs　")}
                    </span>
                    <span className="ml-auto text-xs text-slate-400">
                      {r.status === "finished"
                        ? winner ? `胜者：${winner.codeName}` : "平局"
                        : r.status === "waiting" ? "等待加入" : "进行中"}
                      {" · "}{new Date(r.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </button>
                  {open && (
                    <div className="border-t border-white/8 px-4 py-3">
                      <p className="text-xs text-slate-400">
                        每人{r.stepsTarget}步 · HSK {r.hskMax}级以内 · 结束原因：{endReasonLabel(r.endReason)}
                      </p>
                      {r.turns.length === 0 ? (
                        <p className="mt-2 text-sm text-slate-400">暂无回合。</p>
                      ) : (
                        <div className="mt-2 grid gap-1.5">
                          {r.turns.map((t) => (
                            <div key={t.seq} className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-xl bg-black/25 px-3 py-2 text-sm">
                              <span className="text-xs tabular-nums text-slate-500">#{t.seq}</span>
                              <span className="font-bold text-white">{t.codeName}</span>
                              <span className="text-slate-400">接「{t.targetChar}」→</span>
                              <span className="font-serif text-base font-black text-white">{t.word || "（无）"}</span>
                              {t.pinyin && <span className="text-xs text-cyan-200">{t.pinyin}</span>}
                              {t.level > 0 && <span className="rounded-full bg-amber-400/18 px-1.5 py-0.5 text-[10px] font-bold text-amber-200">HSK {t.level}</span>}
                              <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                                t.result === "pass" ? "bg-emerald-400/18 text-emerald-200"
                                : t.result === "pending" ? "bg-amber-400/20 text-amber-100"
                                : "bg-red-400/18 text-red-200"
                              }`}>
                                {RESULT_LABEL[t.result] ?? t.result}
                              </span>
                              {t.usedHelp && <span className="text-[11px] font-bold text-emerald-300">求助</span>}
                              <span className="ml-auto text-xs tabular-nums text-slate-400">
                                +{t.score}分 · {(t.elapsedMs / 1000).toFixed(1)}秒 · {inputLabel(t.inputMethod)}
                                {t.recognizedText && ` · 识别「${t.recognizedText}」`}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      </main>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-black/30 px-1 py-2">
      <div className="text-lg font-black tabular-nums text-white">{value}</div>
      <div className="text-[10px] text-slate-400">{label}</div>
    </div>
  );
}

function inputLabel(m: string): string {
  return { voice: "语音", text: "文字", help: "求助", computer: "电脑", system: "系统" }[m] ?? m;
}
function endReasonLabel(r: string): string {
  if (!r) return "—";
  if (r === "surrender") return "一方认输";
  if (r === "continue_complete") return "继续走满步数";
  if (r.startsWith("continue_fall")) return "继续途中坠落（胜利保留）";
  if (r === "end_now" || r === "continue_end_now") return "胜者选择现在结束";
  if (r === "score") return "双方走完，比分数";
  if (r === "draw") return "平局";
  if (r === "opponent_left") return "对方离开";
  if (r.startsWith("fall:")) return `一方坠落（${RESULT_LABEL[r.slice(5)] ?? r.slice(5)}）`;
  return r;
}
