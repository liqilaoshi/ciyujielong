-- 汉语词语接龙游戏 — Supabase 后端（主推部署路径）
-- 用法：Supabase 控制台 → SQL Editor → 粘贴本文件全部内容 → Run。
-- 或用 Supabase CLI：supabase db push（本文件放在 supabase/migrations/ 下）。
--
-- 安全模型：
-- * rooms / players / turns / teacher_allowlist 全部开启 RLS 且不给 anon/authenticated
--   任何直接读写策略：学生拿 anon key 也不能直查教师数据、不能篡改他人房间。
-- * 所有游戏操作走 security definer RPC，校验房间码 + 玩家令牌（令牌只存 SHA-256 哈希，
--   明文只在建房/加入时返回给本人一次）。
-- * 教师数据 RPC 只允许 Supabase Auth 登录且邮箱在 teacher_allowlist 白名单表
--   （或 app_metadata.role = 'teacher'）的账号读取。
-- * service_role key 只在服务器/控制台使用，绝不要放进前端或 GitHub 仓库。
-- * 双人同步：房间变化时通过 Realtime Broadcast 发一个极简通知（只有房间码），
--   前端收到后用 RPC 拉取本房间状态；Realtime 不可用时前端自动轮询兜底。

-- ================= 表 =================
create table if not exists public.rooms (
  id bigint generated always as identity primary key,
  code text not null unique,
  mode text not null check (mode in ('easy', 'challenge')),
  steps_target int not null check (steps_target in (10, 15, 20)),
  hsk_max int not null check (hsk_max between 1 and 6),
  allow_text boolean not null default true,
  solo boolean not null default false,
  status text not null default 'waiting' check (status in ('waiting', 'playing', 'finished')),
  current_word text not null,
  current_pinyin text not null default '',
  current_level int not null default 0,
  current_seat int not null default 1,
  turn_started_at timestamptz not null default now(),
  winner_seat int,
  continue_state text not null default 'none'
    check (continue_state in ('none', 'choice', 'continuing', 'ended')),
  completion_bonus int not null default 0,
  end_reason text not null default '',
  destination text not null default '',
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists public.players (
  id bigint generated always as identity primary key,
  room_id bigint not null references public.rooms (id) on delete cascade,
  seat int not null,
  code_name text not null,
  token_hash text not null,
  is_computer boolean not null default false,
  score int not null default 0,
  steps_done int not null default 0,
  helps_left int not null default 3,
  state text not null default 'playing'
    check (state in ('playing', 'finished', 'fallen', 'surrendered', 'left')),
  last_seen_at timestamptz not null default now(),
  unique (room_id, seat)
);

create table if not exists public.turns (
  id bigint generated always as identity primary key,
  room_id bigint not null references public.rooms (id) on delete cascade,
  seq int not null,
  seat int not null,
  code_name text not null,
  target_char text not null default '',
  word text not null default '',
  pinyin text not null default '',
  level int not null default 0,
  result text not null,
  score int not null default 0,
  used_help boolean not null default false,
  elapsed_ms int not null default 0,
  recognized_text text not null default '',
  input_method text not null default 'text',
  created_at timestamptz not null default now()
);

-- 教师白名单：把老师登录 Supabase Auth 用的邮箱加进来（见 README）
create table if not exists public.teacher_allowlist (
  email text primary key,
  note text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists players_room_idx on public.players (room_id);
create index if not exists turns_room_seq_idx on public.turns (room_id, seq);
create index if not exists rooms_created_idx on public.rooms (created_at desc);

-- ================= RLS：默认全部拒绝直连 =================
alter table public.rooms enable row level security;
alter table public.players enable row level security;
alter table public.turns enable row level security;
alter table public.teacher_allowlist enable row level security;
-- 不创建任何 anon/authenticated 策略 = 直连读写全部被拒；只走下面的 RPC。
revoke all on public.rooms, public.players, public.turns, public.teacher_allowlist
  from anon, authenticated;

-- ================= 内部辅助函数（不对外暴露） =================
create or replace function public.wc_token_hash(p_token text)
returns text language sql immutable as $$
  select encode(sha256(convert_to(p_token, 'utf8')), 'hex')
$$;

create or replace function public.wc_new_token()
returns text language sql volatile as $$
  select replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
$$;

create or replace function public.wc_ms(p_ts timestamptz)
returns bigint language sql immutable as $$
  select (extract(epoch from p_ts) * 1000)::bigint
$$;

create or replace function public.wc_room_payload(p_room_id bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'code', r.code,
    'mode', r.mode,
    'stepsTarget', r.steps_target,
    'hskMax', r.hsk_max,
    'allowText', r.allow_text,
    'solo', r.solo,
    'status', r.status,
    'currentWord', r.current_word,
    'currentPinyin', r.current_pinyin,
    'currentLevel', r.current_level,
    'currentSeat', r.current_seat,
    'turnStartedAt', public.wc_ms(r.turn_started_at),
    'winnerSeat', r.winner_seat,
    'continueState', r.continue_state,
    'completionBonus', r.completion_bonus,
    'endReason', r.end_reason,
    'destination', r.destination,
    'createdAt', public.wc_ms(r.created_at),
    'players', coalesce((
      select jsonb_agg(jsonb_build_object(
        'seat', p.seat, 'codeName', p.code_name, 'isComputer', p.is_computer,
        'score', p.score, 'stepsDone', p.steps_done, 'helpsLeft', p.helps_left,
        'state', p.state, 'lastSeenAt', public.wc_ms(p.last_seen_at)
      ) order by p.seat)
      from public.players p where p.room_id = r.id
    ), '[]'::jsonb),
    'turns', coalesce((
      select jsonb_agg(jsonb_build_object(
        'seq', t.seq, 'seat', t.seat, 'codeName', t.code_name,
        'targetChar', t.target_char, 'word', t.word, 'pinyin', t.pinyin,
        'level', t.level, 'result', t.result, 'score', t.score,
        'usedHelp', t.used_help, 'elapsedMs', t.elapsed_ms,
        'recognizedText', t.recognized_text, 'inputMethod', t.input_method,
        'createdAt', public.wc_ms(t.created_at)
      ) order by t.seq)
      from public.turns t where t.room_id = r.id
    ), '[]'::jsonb),
    'serverNow', public.wc_ms(now())
  )
  from public.rooms r where r.id = p_room_id
$$;

-- 结算房间
create or replace function public.wc_finish_room(p_room_id bigint, p_winner_seat int, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.rooms set
    status = 'finished',
    winner_seat = p_winner_seat,
    continue_state = case when continue_state = 'none' then 'none' else 'ended' end,
    end_reason = p_reason,
    finished_at = now()
  where id = p_room_id;
end $$;

-- 对方提前坠落/认输/离开：先锁定胜负；胜者（真人）未走满时进入 choice 可继续走完
create or replace function public.wc_lock_winner_or_finish(p_room_id bigint, p_winner_seat int, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_winner public.players;
begin
  select * into v_room from public.rooms where id = p_room_id;
  if p_winner_seat is null then
    perform public.wc_finish_room(p_room_id, null, p_reason);
    return;
  end if;
  select * into v_winner from public.players
   where room_id = p_room_id and seat = p_winner_seat;
  if v_winner.is_computer or v_winner.steps_done >= v_room.steps_target then
    perform public.wc_finish_room(p_room_id, p_winner_seat, p_reason);
    return;
  end if;
  update public.rooms set
    status = 'playing', winner_seat = p_winner_seat, continue_state = 'choice',
    current_seat = p_winner_seat, end_reason = p_reason, turn_started_at = now()
  where id = p_room_id;
end $$;

-- 选择兜底：胜者 12 秒未选择自动继续，绝不卡死
create or replace function public.wc_maybe_auto_continue(p_room_id bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.rooms set continue_state = 'continuing', turn_started_at = now()
   where id = p_room_id and continue_state = 'choice'
     and now() - turn_started_at >= interval '12 seconds';
end $$;

revoke execute on function public.wc_token_hash(text),
  public.wc_new_token(), public.wc_ms(timestamptz),
  public.wc_room_payload(bigint), public.wc_finish_room(bigint, int, text),
  public.wc_lock_winner_or_finish(bigint, int, text),
  public.wc_maybe_auto_continue(bigint)
  from public, anon, authenticated;

-- ================= 游戏 RPC（anon 可调用，内部校验房间码+令牌） =================
create or replace function public.wc_create_room(
  p_code_name text, p_mode text, p_steps_target int, p_hsk_max int,
  p_allow_text boolean, p_solo boolean, p_start_word text,
  p_start_pinyin text, p_start_level int, p_destination text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_room_id bigint;
  v_token text := public.wc_new_token();
  v_computer_token text := null;
  v_chars constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  i int;
begin
  if p_code_name is null or length(trim(p_code_name)) < 1 or length(p_code_name) > 12 then
    raise exception '玩家代号需为 1–12 个字';
  end if;
  if p_mode not in ('easy', 'challenge') or p_steps_target not in (10, 15, 20)
     or p_hsk_max not between 1 and 6 or p_start_level not between 0 and 6
     or length(coalesce(p_start_word, '')) not between 1 and 6
     or length(coalesce(p_start_pinyin, '')) > 40
     or length(coalesce(p_destination, '')) > 20 then
    raise exception '建房参数不正确';
  end if;
  for attempt in 1..8 loop
    v_code := '';
    for i in 1..6 loop
      v_code := v_code || substr(v_chars, 1 + floor(random() * length(v_chars))::int, 1);
    end loop;
    exit when not exists (select 1 from public.rooms where code = v_code);
  end loop;
  insert into public.rooms (
    code, mode, steps_target, hsk_max, allow_text, solo, status,
    current_word, current_pinyin, current_level, current_seat,
    turn_started_at, destination
  ) values (
    v_code, p_mode, p_steps_target, p_hsk_max, coalesce(p_allow_text, true),
    coalesce(p_solo, false), case when p_solo then 'playing' else 'waiting' end,
    p_start_word, coalesce(p_start_pinyin, ''), p_start_level, 1,
    -- 单人开局给 20 秒加载宽限，不吃掉第一回合思考时间
    case when p_solo then now() + interval '20 seconds' else now() end,
    coalesce(p_destination, '')
  ) returning id into v_room_id;
  insert into public.players (room_id, seat, code_name, token_hash, is_computer, helps_left)
  values (v_room_id, 1, trim(p_code_name), public.wc_token_hash(v_token), false,
          case when p_mode = 'easy' then 3 else 0 end);
  if p_solo then
    v_computer_token := public.wc_new_token();
    insert into public.players (room_id, seat, code_name, token_hash, is_computer, helps_left)
    values (v_room_id, 2, '电脑对手', public.wc_token_hash(v_computer_token), true, 0);
  end if;
  return jsonb_build_object('code', v_code, 'seat', 1, 'token', v_token,
                            'computerToken', v_computer_token);
end $$;

create or replace function public.wc_join_room(p_code text, p_code_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_token text := public.wc_new_token();
begin
  if p_code_name is null or length(trim(p_code_name)) < 1 or length(p_code_name) > 12 then
    return jsonb_build_object('ok', false, 'seat', null, 'token', null,
                              'error', '玩家代号需为 1–12 个字');
  end if;
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found then
    return jsonb_build_object('ok', false, 'seat', null, 'token', null,
                              'error', '找不到这个房间码，请检查后重试。');
  end if;
  if v_room.solo then
    return jsonb_build_object('ok', false, 'seat', null, 'token', null,
                              'error', '这是单人练习房间，不能加入。');
  end if;
  if v_room.status = 'finished' then
    return jsonb_build_object('ok', false, 'seat', null, 'token', null,
                              'error', '这场比赛已经结束，请让朋友新建一局。');
  end if;
  if (select count(*) from public.players where room_id = v_room.id) >= 2 then
    return jsonb_build_object('ok', false, 'seat', null, 'token', null,
                              'error', '房间已有两位玩家。');
  end if;
  insert into public.players (room_id, seat, code_name, token_hash, is_computer, helps_left)
  values (v_room.id, 2, trim(p_code_name), public.wc_token_hash(v_token), false,
          case when v_room.mode = 'easy' then 3 else 0 end);
  update public.rooms set status = 'playing',
         turn_started_at = now() + interval '10 seconds'
   where id = v_room.id;
  return jsonb_build_object('ok', true, 'seat', 2, 'token', v_token, 'error', null);
end $$;

create or replace function public.wc_get_room(p_code text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room_id bigint;
begin
  select id into v_room_id from public.rooms where code = upper(p_code);
  if v_room_id is null then
    return jsonb_build_object('room', null);
  end if;
  perform public.wc_maybe_auto_continue(v_room_id);
  return jsonb_build_object('room', public.wc_room_payload(v_room_id));
end $$;

create or replace function public.wc_ping(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_ok boolean;
begin
  update public.players p set last_seen_at = now()
    from public.rooms r
   where p.room_id = r.id and r.code = upper(p_code)
     and p.token_hash = public.wc_token_hash(p_token);
  get diagnostics v_ok = row_count;
  return jsonb_build_object('ok', v_ok > 0);
end $$;

create or replace function public.wc_use_help(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_me public.players;
begin
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found or v_room.status <> 'playing' or v_room.continue_state = 'choice' then
    return jsonb_build_object('ok', false, 'helpsLeft', 0);
  end if;
  select * into v_me from public.players
   where room_id = v_room.id and token_hash = public.wc_token_hash(p_token);
  if not found or v_me.seat <> v_room.current_seat or v_me.helps_left <= 0 then
    return jsonb_build_object('ok', false, 'helpsLeft', coalesce(v_me.helps_left, 0));
  end if;
  update public.players set helps_left = helps_left - 1 where id = v_me.id
    returning helps_left into v_me.helps_left;
  return jsonb_build_object('ok', true, 'helpsLeft', v_me.helps_left);
end $$;

create or replace function public.wc_submit_turn(
  p_code text, p_token text, p_word text, p_pinyin text, p_level int,
  p_result text, p_score int, p_used_help boolean, p_elapsed_ms int,
  p_recognized_text text, p_input_method text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_me public.players;
  v_other public.players;
  v_passed boolean := p_result in ('pass', 'pending');
  v_finished boolean;
  v_bonus int;
  v_winner int;
begin
  if p_result not in ('pass', 'pending', 'wrong_start', 'duplicate',
                      'not_in_dict', 'timeout', 'too_short')
     or p_input_method not in ('voice', 'text', 'help', 'computer', 'system')
     or length(coalesce(p_word, '')) > 8 or length(coalesce(p_pinyin, '')) > 40
     or p_level not between 0 and 6 or p_score not between 0 and 200
     or p_elapsed_ms not between 0 and 300000
     or length(coalesce(p_recognized_text, '')) > 60 then
    raise exception '提交参数不正确';
  end if;
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', '房间不存在', 'room', null);
  end if;
  perform public.wc_maybe_auto_continue(v_room.id);
  select * into v_room from public.rooms where id = v_room.id;
  if v_room.status <> 'playing' then
    return jsonb_build_object('ok', false, 'error', '比赛不在进行中',
                              'room', public.wc_room_payload(v_room.id));
  end if;
  if v_room.continue_state = 'choice' then
    return jsonb_build_object('ok', false, 'error', '胜负已锁定，正在选择是否继续走完',
                              'room', public.wc_room_payload(v_room.id));
  end if;
  select * into v_me from public.players
   where room_id = v_room.id and token_hash = public.wc_token_hash(p_token);
  if not found then
    return jsonb_build_object('ok', false, 'error', '玩家凭证无效', 'room', null);
  end if;
  if v_me.seat <> v_room.current_seat then
    return jsonb_build_object('ok', false, 'error', '还没轮到你',
                              'room', public.wc_room_payload(v_room.id));
  end if;
  select * into v_other from public.players
   where room_id = v_room.id and seat <> v_me.seat;

  insert into public.turns (
    room_id, seq, seat, code_name, target_char, word, pinyin, level,
    result, score, used_help, elapsed_ms, recognized_text, input_method
  ) values (
    v_room.id,
    (select count(*) + 1 from public.turns where room_id = v_room.id),
    v_me.seat, v_me.code_name, right(v_room.current_word, 1),
    coalesce(p_word, ''), coalesce(p_pinyin, ''), p_level, p_result,
    case when v_passed then p_score else 0 end,
    coalesce(p_used_help, false), p_elapsed_ms,
    coalesce(p_recognized_text, ''), p_input_method
  );
  update public.players set last_seen_at = now() where id = v_me.id;

  if not v_passed then
    update public.players set state = 'fallen' where id = v_me.id;
    if v_room.continue_state = 'continuing' then
      perform public.wc_finish_room(v_room.id, v_room.winner_seat,
                                    'continue_fall:' || p_result);
    else
      perform public.wc_lock_winner_or_finish(v_room.id, v_other.seat,
                                              'fall:' || p_result);
    end if;
  elsif v_room.continue_state = 'continuing' then
    v_finished := v_me.steps_done + 1 >= v_room.steps_target;
    v_bonus := case when v_finished then 50 else 0 end;
    update public.players set
      steps_done = steps_done + 1, score = score + p_score + v_bonus,
      state = case when v_finished then 'finished' else 'playing' end
    where id = v_me.id;
    update public.rooms set
      current_word = p_word, current_pinyin = coalesce(p_pinyin, ''),
      current_level = p_level, current_seat = v_me.seat,
      turn_started_at = now(), completion_bonus = v_bonus
    where id = v_room.id;
    if v_finished then
      perform public.wc_finish_room(v_room.id, v_me.seat, 'continue_complete');
    end if;
  else
    v_finished := v_me.steps_done + 1 >= v_room.steps_target;
    update public.players set
      steps_done = steps_done + 1, score = score + p_score,
      state = case when v_finished then 'finished' else 'playing' end
    where id = v_me.id;
    if v_finished and v_other.id is not null and v_other.state = 'finished' then
      v_winner := case
        when v_me.score + p_score = v_other.score then null
        when v_me.score + p_score > v_other.score then v_me.seat
        else v_other.seat end;
      update public.rooms set current_word = p_word,
             current_pinyin = coalesce(p_pinyin, ''), current_level = p_level
       where id = v_room.id;
      perform public.wc_finish_room(v_room.id, v_winner,
                                    case when v_winner is null then 'draw' else 'score' end);
    else
      update public.rooms set
        current_word = p_word, current_pinyin = coalesce(p_pinyin, ''),
        current_level = p_level,
        current_seat = case when v_other.id is not null and v_other.state <> 'finished'
                            then v_other.seat else v_me.seat end,
        turn_started_at = now()
      where id = v_room.id;
    end if;
  end if;
  return jsonb_build_object('ok', true, 'error', null,
                            'room', public.wc_room_payload(v_room.id));
end $$;

create or replace function public.wc_surrender(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_me public.players;
  v_other_seat int;
begin
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found or v_room.status = 'finished' then
    return jsonb_build_object('ok', false);
  end if;
  select * into v_me from public.players
   where room_id = v_room.id and token_hash = public.wc_token_hash(p_token);
  if not found then return jsonb_build_object('ok', false); end if;
  select seat into v_other_seat from public.players
   where room_id = v_room.id and seat <> v_me.seat;
  update public.players set state = 'surrendered' where id = v_me.id;
  if v_room.continue_state in ('choice', 'continuing') then
    if v_me.seat = v_room.winner_seat then
      perform public.wc_finish_room(v_room.id, v_room.winner_seat, 'continue_end_now');
    end if;
  else
    perform public.wc_lock_winner_or_finish(v_room.id, v_other_seat, 'surrender');
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.wc_claim_opponent_gone(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_me public.players;
  v_other public.players;
begin
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found or v_room.status <> 'playing' then
    return jsonb_build_object('ok', false, 'error', '比赛不在进行中');
  end if;
  select * into v_me from public.players
   where room_id = v_room.id and token_hash = public.wc_token_hash(p_token);
  if not found then
    return jsonb_build_object('ok', false, 'error', '无法判定');
  end if;
  select * into v_other from public.players
   where room_id = v_room.id and seat <> v_me.seat;
  if not found or v_other.is_computer then
    return jsonb_build_object('ok', false, 'error', '无法判定');
  end if;
  if v_room.continue_state <> 'none' then
    return jsonb_build_object('ok', false, 'error', '胜负已经锁定，不能改判。');
  end if;
  if now() - v_other.last_seen_at < interval '45 seconds' then
    return jsonb_build_object('ok', false, 'error', '对方刚刚还有活动，再等一会儿。');
  end if;
  update public.players set state = 'left' where id = v_other.id;
  perform public.wc_lock_winner_or_finish(v_room.id, v_me.seat, 'opponent_left');
  return jsonb_build_object('ok', true, 'error', null);
end $$;

create or replace function public.wc_choose_continue(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_me public.players;
begin
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', '房间不存在', 'room', null);
  end if;
  select * into v_me from public.players
   where room_id = v_room.id and token_hash = public.wc_token_hash(p_token);
  if not found or v_room.continue_state <> 'choice' or v_me.seat <> v_room.winner_seat then
    return jsonb_build_object('ok', false, 'error', '现在不能选择继续',
                              'room', public.wc_room_payload(v_room.id));
  end if;
  update public.rooms set continue_state = 'continuing',
         current_seat = v_me.seat, turn_started_at = now()
   where id = v_room.id;
  return jsonb_build_object('ok', true, 'error', null,
                            'room', public.wc_room_payload(v_room.id));
end $$;

create or replace function public.wc_end_now(p_code text, p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_room public.rooms;
  v_me public.players;
begin
  select * into v_room from public.rooms where code = upper(p_code) for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', '房间不存在', 'room', null);
  end if;
  select * into v_me from public.players
   where room_id = v_room.id and token_hash = public.wc_token_hash(p_token);
  if not found or v_room.continue_state not in ('choice', 'continuing')
     or v_me.seat <> v_room.winner_seat then
    return jsonb_build_object('ok', false, 'error', '现在不能结束',
                              'room', public.wc_room_payload(v_room.id));
  end if;
  perform public.wc_finish_room(
    v_room.id, v_room.winner_seat,
    case when v_room.continue_state = 'choice' then 'end_now' else 'continue_end_now' end);
  return jsonb_build_object('ok', true, 'error', null,
                            'room', public.wc_room_payload(v_room.id));
end $$;

-- ================= 教师数据（仅 Auth 登录的教师账号） =================
create or replace function public.wc_teacher_data(p_limit int default 100)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_role text := coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '');
  v_is_teacher boolean;
begin
  v_is_teacher := auth.uid() is not null and (
    v_role = 'teacher'
    or exists (select 1 from public.teacher_allowlist where lower(email) = v_email)
  );
  if not v_is_teacher then
    return jsonb_build_object('denied', true, 'rooms', '[]'::jsonb);
  end if;
  return jsonb_build_object(
    'denied', false,
    'rooms', coalesce((
      select jsonb_agg(room_json order by room_id desc) from (
        select r.id as room_id,
          (public.wc_room_payload(r.id) - 'serverNow' - 'currentWord'
            - 'currentPinyin' - 'currentLevel' - 'currentSeat'
            - 'turnStartedAt' - 'allowText')
          || jsonb_build_object('players', coalesce((
               select jsonb_agg(jsonb_build_object(
                 'seat', p.seat, 'codeName', p.code_name,
                 'isComputer', p.is_computer, 'score', p.score,
                 'stepsDone', p.steps_done, 'state', p.state
               ) order by p.seat)
               from public.players p where p.room_id = r.id
             ), '[]'::jsonb)) as room_json
        from public.rooms r
        order by r.id desc
        limit greatest(1, least(coalesce(p_limit, 100), 200))
      ) sub
    ), '[]'::jsonb)
  );
end $$;

-- RPC 执行权限：学生（anon）与已登录教师（authenticated）可调用，内部各自校验
grant execute on function
  public.wc_create_room(text, text, int, int, boolean, boolean, text, text, int, text),
  public.wc_join_room(text, text),
  public.wc_get_room(text),
  public.wc_ping(text, text),
  public.wc_use_help(text, text),
  public.wc_submit_turn(text, text, text, text, int, text, int, boolean, int, text, text),
  public.wc_surrender(text, text),
  public.wc_claim_opponent_gone(text, text),
  public.wc_choose_continue(text, text),
  public.wc_end_now(text, text),
  public.wc_teacher_data(int)
to anon, authenticated;

-- ================= Realtime 通知（只发房间码，不发数据） =================
create or replace function public.wc_broadcast_room_change()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_code text;
begin
  if tg_table_name = 'rooms' then
    v_code := new.code;
  else
    select code into v_code from public.rooms where id = new.room_id;
  end if;
  begin
    perform realtime.send(
      jsonb_build_object('code', v_code),
      'room_changed',
      'room:' || v_code,
      false
    );
  exception when others then
    null; -- Realtime 未启用时静默，前端轮询兜底
  end;
  return new;
end $$;
revoke execute on function public.wc_broadcast_room_change() from public, anon, authenticated;

drop trigger if exists wc_rooms_broadcast on public.rooms;
create trigger wc_rooms_broadcast
  after insert or update on public.rooms
  for each row execute function public.wc_broadcast_room_change();

drop trigger if exists wc_players_broadcast on public.players;
create trigger wc_players_broadcast
  after insert or update of score, steps_done, helps_left, state on public.players
  for each row execute function public.wc_broadcast_room_change();

-- ================= 教师白名单示例（改成老师自己的邮箱后去掉注释执行） =================
-- insert into public.teacher_allowlist (email, note)
-- values ('teacher@example.com', '老师本人')
-- on conflict (email) do nothing;
