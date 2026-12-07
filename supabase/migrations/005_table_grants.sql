-- 研究室追蹤系統：第 5 段 —— 資料表的存取權限（GRANT）
--
-- 修正的問題：
--   前面幾段只對函式下了 GRANT，資料表則依賴 Supabase「自動授權新資料表」的預設行為。
--   沒有那個預設行為的專案，連伺服器金鑰都會得到
--     42501 permission denied for table lab_settings
--   （service_role 能繞過 RLS，但仍然需要資料表本身的權限。）
--
-- GRANT 只決定「能不能碰這張表」，看得到哪些列仍由 RLS 決定。
-- 這一段可以重複執行，貼兩次也不會壞，也不會動到資料。

do $$ begin
  if to_regclass('public.lab_state') is null or to_regclass('public.lab_settings') is null then
    raise exception '請先執行 001 與 002，再執行本檔。';
  end if;
end $$;

grant usage on schema public to anon, authenticated, service_role;

-- 伺服器（secret / service_role 金鑰）。刪除備份走 prune_lab_backups()，不需要 delete。
grant select, insert, update on
  public.lab_profiles, public.lab_state, public.lab_settings,
  public.lab_audit_logs, public.lab_backups, public.lab_backup_runs
to service_role;

-- 已登入的成員。寫入共用資料一律走函式，只有研究室設定是直接更新（RLS 限管理員）。
grant select on
  public.lab_profiles, public.lab_state, public.lab_settings,
  public.lab_audit_logs, public.lab_backups, public.lab_backup_runs
to authenticated;
grant update on public.lab_settings to authenticated;

-- 未登入：引導網頁與 /api/setup-status 要確認表存在。RLS 會讓它讀到 0 列。
grant select on public.lab_profiles, public.lab_state, public.lab_settings to anon;

-- RLS 政策會以呼叫者的身分執行這兩個函式，沒有執行權限的話查詢一樣會失敗。
grant execute on function public.current_lab_role() to anon, authenticated, service_role;
grant execute on function public.can_use_lab_data() to anon, authenticated, service_role;

-- 讓 API 立刻重新讀取資料庫結構，不用等。
notify pgrst, 'reload schema';
