# 汉语词语接龙游戏（独立站版）

为 15–17 岁学生设计的线上词语接龙游戏：语音接龙（zh-CN）、双人在线对抗、单人对电脑练习、
容易/挑战模式、10/15/20 步、HSK 1–6 词表（5334 词）判定、求助 3 次、
对方坠落后胜者可继续走完看终点美景、教师后台筛选 + CSV 导出。

为什么搬到独立站：游戏作为顶层网页运行时，浏览器会正常弹出麦克风权限询问；
GitHub Pages 提供 HTTPS，正好满足麦克风和语音识别的安全连接要求。

## 部署方式总览（三种模式，自动切换）

| 模式 | 前端 | 后端 | 双人在线 | 教师数据 |
| --- | --- | --- | --- | --- |
| **Supabase（主推）** | GitHub Pages | Supabase（数据库+RPC+Realtime） | ✅ | 服务器，教师账号登录 |
| Node 后端（可选） | GitHub Pages 或同机 | 自备 Node/Docker 服务 | ✅ | 服务器，教师密码登录 |
| 纯静态降级 | GitHub Pages | 无 | ❌ 明确提示需后端 | 浏览器本地，可导出 CSV |

前端启动时读 `config.js` 决定模式：填了 Supabase 两项走 Supabase；填了 `apiBase`
走 Node 后端；全空则纯静态（单人可完整游玩）。

---

## 主推路径：GitHub Pages + Supabase

### 第 1 步：创建 Supabase 项目并建表

1. 打开 [supabase.com](https://supabase.com) 注册/登录，点 **New project**，
   选免费版（Free），地区选离学生近的（例如 Singapore），设好数据库密码并保存。
2. 项目建好后，左侧菜单 **SQL Editor** → **New query**，
   把本包 `supabase/migrations/20261231000000_word_chain.sql` 的全部内容粘贴进去，点 **Run**。
   这会创建 `rooms / players / turns / teacher_allowlist` 表、开启 RLS、
   创建全部游戏 RPC 函数和 Realtime 通知触发器。
3. 安全模型说明：学生拿公开的 anon key 也**不能**直接读表（RLS 默认拒绝），
   只能通过 RPC 用「房间码 + 玩家令牌」操作自己的房间；令牌在数据库里只存哈希。

### 第 2 步：创建教师账号并加入白名单

1. Supabase 控制台左侧 **Authentication → Users → Add user → Create new user**，
   填老师自己的邮箱和密码（勾选 Auto Confirm User）。
   建议同时在 **Authentication → Providers → Email** 里关闭公开注册
   （Allow new users to sign up 关掉），避免学生自己注册账号。
2. 回到 **SQL Editor**，把老师邮箱加入白名单（改成真实邮箱后执行）：

   ```sql
   insert into public.teacher_allowlist (email, note)
   values ('teacher@example.com', '老师本人')
   on conflict (email) do nothing;
   ```

   之后老师在游戏里点「教师后台」，用这个邮箱+密码登录即可看全部比赛数据并导出 CSV。
   非白名单账号即使登录成功也看不到任何数据。

### 第 3 步：填前端配置

1. Supabase 控制台 **Project Settings → API**，复制 **Project URL** 和
   **anon public**（新版叫 publishable）key。
2. 打开本包 `public/config.js`，填入这两项（示例见 `config.example.js`）：

   ```js
   window.__WORDCHAIN_CONFIG__ = {
     supabaseUrl: "https://你的项目编号.supabase.co",
     supabaseAnonKey: "anon public / publishable key",
     apiBase: "",
   };
   ```

   anon key 是公开钥匙，可以提交到 GitHub。**service_role key 绝不能**
   放进前端、config.js 或 GitHub 仓库——它能绕过全部权限。

### 第 4 步：发布到 GitHub Pages

1. 在 GitHub 新建仓库（例如 `word-chain-game`），把本包全部文件推送到 `main` 分支
   （不要提交 `.env` 和 `data/db.json`，`.gitignore` 已排除）。
2. 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**。
   本包已带 `.github/workflows/pages.yml`，推送后会自动构建前端并发布。
3. 发布完成后游戏地址是 `https://你的用户名.github.io/仓库名/`。
   前端构建使用相对路径，子路径下资源和邀请链接 `?room=房间码` 都正常；
   等待页「复制邀请链接」生成的就是带房间码的完整链接，同学点开自动填码。
4. 用 Chrome 打开游戏链接，点「测试麦克风」→ 允许，即可语音接龙
   （GitHub Pages 是 HTTPS 顶层页面，麦克风可正常请求权限）。

不想用 Actions 也可以：本地 `npm install && npm run build` 后，
把 `dist/` 里的全部文件放到仓库根目录（或 `gh-pages` 分支），
Pages Source 选 **Deploy from a branch**。改后端地址时直接改已发布的 `config.js` 即可，
不用重新构建。

### Supabase 免费版注意事项

- **一周无活动会暂停**：免费项目约 7 天没有任何请求会被自动暂停（Paused），
  期间游戏双人/教师后台连不上（单人纯静态仍可玩，但已配置 Supabase 时会报错）。
  恢复方法：登录 Supabase 控制台打开该项目，点 **Restore project**，
  等几分钟恢复后即可继续，数据不会丢。开课前一天先打开游戏建个房间确认一下；
  长期不用时也可以每周打开一次游戏保持活跃。
- **定期导出备份**：教师数据建议每周在游戏教师后台点「导出CSV」留档；
  数据库整库备份可在 Supabase 控制台 **Database → Backups** 查看（免费版保留有限），
  或在 SQL Editor 里导出 `rooms/players/turns` 表。学生只用代号，
  不存真实姓名和录音，备份文件仍请妥善保管。
- 免费额度对一个班级绰绰有余（数据库 500MB、Realtime 并发连接数百级）。

---

## 可选路径：Node / Docker 后端

适合已有 VPS 或支持 Node 的托管面板、想把数据完全放在自己服务器的情况。
后端是零第三方依赖的 Node 服务（`server.mjs`），数据存 `data/db.json`（文件型数据库，
原子写入，重启不丢）。前端仍可放 GitHub Pages，在 `config.js` 填 `apiBase` 指向后端。

### 本地运行

```bash
npm start            # 默认 http://localhost:3000，同时托管 dist/ 前端和 API
```

本地 `localhost` 也允许麦克风，可直接测语音。改前端源码后重新构建：

```bash
npm install
npm run build        # 产物输出到 dist/
```

### Docker 部署

```bash
cp .env.example .env   # 填好 TEACHER_PASSWORD 和 ALLOWED_ORIGINS
docker compose up -d --build
```

数据在 Docker 卷 `word-chain-data` 的 `db.json`，重启/升级不丢；
备份就是把这个文件拷出来，恢复时放回去重启即可。

### VPS / 面板部署要点

- 启动命令 `npm start`（或 `node server.mjs`），Node ≥ 18；
  端口读环境变量 `PORT`，托管平台注入即可。
- **HTTPS 必需**：前端在 GitHub Pages（HTTPS）时，后端也必须是 HTTPS，
  否则浏览器拦截混合内容，麦克风同样要求 HTTPS。用面板自带 SSL、
  或 Nginx/Caddy 反向代理 + Let's Encrypt 证书。
- 环境变量：

  | 变量 | 说明 |
  | --- | --- |
  | `TEACHER_PASSWORD` | 教师后台密码；**未设置时后台禁用**，启动日志会警告 |
  | `ALLOWED_ORIGINS` | CORS 白名单，逗号分隔，如 `https://你的用户名.github.io`；未设置时允许所有来源（正式上线请设置） |
  | `PORT` | 监听端口，默认 3000 |
  | `DATA_DIR` | 数据目录，默认 `./data`，务必持久化并定期备份 `db.json` |
  | `DEEPSEEK_API_KEY` | 预留：AI 疑难词判定尚未接入，当前版本不会读取它；将来接入也只在服务器端使用 |

- 更新方法：拉取新代码 → `npm run build`（前端有改动时）→ 重启服务；
  `data/db.json` 不要覆盖。Docker 则 `docker compose up -d --build`。

---

## 纯静态降级模式（无后端）

`config.js` 三项全空并部署到 GitHub Pages 时自动进入：

- 单人对电脑可完整游玩（全部规则、求助、继续走完、终点美景都在浏览器本地运行）；
- 教师数据存在这台浏览器的 localStorage，教师后台可看可导出 CSV（换浏览器/清缓存会丢）；
- 点「创建双人房间」会明确提示双人在线需要后端，不会假装能玩。

适合先让学生试玩单人版、后端稍后再接：之后只需在 `config.js` 填好
Supabase 两项并重新发布，前端代码不用改。

## 语音识别说明

- 推荐 Chrome（桌面/安卓）；识别语言 zh-CN。Safari 对语音识别支持有限，
  不可用时游戏会提示并可改用文字输入完整游玩。
- 麦克风需要 HTTPS 或 localhost；权限被拒时点地址栏左侧图标把麦克风改为「允许」后刷新。
- 判定以 HSK 1–6 词表为主；词表外的词在容易模式记「待老师确认」继续游戏，
  教师后台可看到这些词。AI 疑难词判定（DeepSeek）尚未接入，
  服务器端已预留位置说明，未写死任何密钥。

## 目录结构

```text
index.html / src/          前端源码（React + Three.js 3D 场景 + HSK 词库）
public/config.js           运行时配置（Supabase 地址/anon key 或 apiBase）
config.example.js          配置示例与密钥警告
shared/room-logic.mjs      房间规则（Node 后端与纯静态本地模式共用同一份）
supabase/migrations/       Supabase 建表 + RLS + RPC + Realtime SQL（主推后端）
server.mjs                 可选 Node 后端（零依赖，API + 可选托管 dist/）
Dockerfile / docker-compose.yml / .env.example
.github/workflows/pages.yml  GitHub Pages 自动构建发布
dist/                      已构建的前端静态文件（可直接静态部署）
data/                      Node 后端数据目录（db.json，运行时生成）
```

