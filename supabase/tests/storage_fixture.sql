-- Minimal Supabase Auth and Storage interfaces for disposable PostgreSQL policy tests.
create schema storage;
create function auth.jwt() returns jsonb language sql stable
as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable
as $$ select (auth.jwt()->>'sub')::uuid $$;
create function storage.allow_any_operation(operations text[]) returns boolean language sql stable
as $$ select regexp_replace(current_setting('storage.operation', true), '^storage\.', '') = any(operations) $$;
create table storage.buckets (id text primary key, name text not null, public boolean not null);
create table storage.objects (
    bucket_id text not null references storage.buckets (id), name text not null,
    primary key (bucket_id, name)
);
alter table storage.objects enable row level security;
grant usage on schema auth, storage to authenticated;
grant select, insert, update, delete on storage.objects to authenticated;
