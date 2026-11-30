-- 研究室追蹤系統：第 5 段 —— 「備份管理」不能再管理成員（安全性更新）
--
-- 修正的問題：
--   backup_admin（備份管理）原本跟 admin（主持人）共用同一組權限檢查，所以它能：
--     - 改任何人的角色，包含把自己升成主持人；
--     - 改研究室設定。
--   而 api/profiles.js 的「新增成員」遇到已經存在的 email 會重設密碼並回傳新密碼，
--   等於備份管理可以拿走主持人的帳號。文件說這個角色只「管理備份與還原」，
--   管理員會放心發給學生 —— 實際上卻是完整的管理權。
--
-- 這一段之後：
--   成員名冊（新增、改角色、停用）與研究室設定：只有 admin。
--   備份（匯入、還原、清理、讀稽核紀錄）：admin 與 backup_admin 都可以（照舊，用 is_lab_admin()）。
--
-- 這一段可以重複執行，貼兩次也不會壞。資料不受影響。
-- 注意：本檔必須在 004_security_fix.sql 之後執行（lab_schema_version() 要蓋掉 004 的版本）。

do $$ begin
  if to_regprocedure('public.is_lab_admin()') is null then
    raise exception '請先執行 004_security_fix.sql，再執行本檔。';
  end if;
end $$;

-- 「呼叫者是不是主持人」：只有 admin，角色是 NULL 時明確回 false。
create or replace function public.is_lab_owner()
returns boolean
language sql stable security definer set search_path = public
as $$
  select coalesce(public.current_lab_role()::text, '') = 'admin';
$$;

drop policy if exists "admins can insert profile" on public.lab_profiles;
create policy "admins can insert profile"
on public.lab_profiles for insert
with check (public.is_lab_owner());

drop policy if exists "admins can update profile" on public.lab_profiles;
create policy "admins can update profile"
on public.lab_profiles for update
using (public.is_lab_owner())
with check (public.is_lab_owner());

drop policy if exists "admins can update settings" on public.lab_settings;
create policy "admins can update settings"
on public.lab_settings for update
using (public.is_lab_owner())
with check (public.is_lab_owner());

-- 建表語法的版本號：5。引導網頁與系統設定頁用它判斷「這一段跑過了沒」。
create or replace function public.lab_schema_version()
returns integer
language sql immutable
as $$
  select 5;
$$;

grant execute on function public.lab_schema_version() to anon, authenticated, service_role;
