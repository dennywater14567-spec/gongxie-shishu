-- 在 Supabase 後台 SQL Editor 貼上執行一次即可
create table if not exists public.gongxie_store (
  id text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.gongxie_store enable row level security;
-- 不建立任何 policy：anon / authenticated 完全不能存取，
-- 只有後端用的 service_role key 能讀寫（key 只放後端環境變數）。
grant select, insert, update, delete on public.gongxie_store to service_role;
