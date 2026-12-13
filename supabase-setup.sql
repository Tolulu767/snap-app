create extension if not exists pgcrypto with schema extensions;

create table if not exists public.circles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 60),
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.circle_members (
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (length(trim(display_name)) between 1 and 32),
  role text not null default 'member' check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  primary key (circle_id, user_id)
);

create table if not exists public.circle_invites (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  code_hash bytea not null unique,
  created_by uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null default (now() + interval '7 days'),
  used_by uuid references auth.users(id) on delete set null,
  used_at timestamptz
);

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  circle_id uuid not null references public.circles(id) on delete cascade,
  user_one uuid not null references auth.users(id) on delete cascade,
  user_two uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint different_conversation_members check (user_one < user_two),
  unique (circle_id, user_one, user_two)
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  body text check (body is null or length(body) <= 2000),
  image_path text,
  created_at timestamptz not null default now(),
  constraint message_has_content check (
    (body is not null and length(trim(body)) > 0) or image_path is not null
  )
);

create unique index if not exists circles_only_one_circle_idx
  on public.circles ((true));
create unique index if not exists circle_members_one_circle_per_user_idx
  on public.circle_members (user_id);

create index if not exists messages_conversation_created_idx
  on public.messages (conversation_id, created_at);
create index if not exists circle_members_user_idx
  on public.circle_members (user_id, circle_id);

create or replace function public.is_circle_member(p_circle_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.circle_members
    where circle_id = p_circle_id and user_id = auth.uid()
  );
$$;

create or replace function public.is_conversation_member(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.conversations c
    join public.circle_members m
      on m.circle_id = c.circle_id and m.user_id = auth.uid()
    where c.id = p_conversation_id
      and auth.uid() in (c.user_one, c.user_two)
  );
$$;

create or replace function public.create_circle(p_name text, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  new_circle_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in before creating a circle.';
  end if;
  if length(trim(coalesce(p_name, ''))) not between 1 and 60
     or length(trim(coalesce(p_display_name, ''))) not between 1 and 32 then
    raise exception 'Enter a circle name and a display name.';
  end if;

  begin
    insert into public.circles (name, created_by)
    values (trim(p_name), auth.uid())
    returning id into new_circle_id;
  exception
    when unique_violation then
      raise exception 'The private circle is already set up. Ask its owner for an invite code.';
  end;

  insert into public.circle_members (circle_id, user_id, display_name, role)
  values (new_circle_id, auth.uid(), trim(p_display_name), 'owner');

  return new_circle_id;
end;
$$;

create or replace function public.create_circle_invite(p_circle_id uuid)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  invite_code text;
begin
  if auth.uid() is null or not exists (
    select 1 from public.circle_members
    where circle_id = p_circle_id and user_id = auth.uid() and role = 'owner'
  ) then
    raise exception 'Only the circle owner can create invites.';
  end if;

  invite_code := encode(extensions.gen_random_bytes(16), 'hex');
  insert into public.circle_invites (circle_id, code_hash, created_by)
  values (p_circle_id, extensions.digest(invite_code, 'sha256'), auth.uid());
  return invite_code;
end;
$$;

create or replace function public.claim_circle_invite(p_code text, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  invite_row public.circle_invites%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Sign in before joining a circle.';
  end if;
  if length(trim(coalesce(p_display_name, ''))) not between 1 and 32 then
    raise exception 'Enter a display name between 1 and 32 characters.';
  end if;
  if length(trim(coalesce(p_code, ''))) < 20 then
    raise exception 'That invite code is not valid.';
  end if;

  select * into invite_row
  from public.circle_invites
  where code_hash = extensions.digest(lower(trim(p_code)), 'sha256')
    and expires_at > now()
    and used_by is null
  for update;

  if not found then
    raise exception 'That invite code is invalid, expired, or already used.';
  end if;

  insert into public.circle_members (circle_id, user_id, display_name, role)
  values (invite_row.circle_id, auth.uid(), trim(p_display_name), 'member');

  update public.circle_invites
  set used_by = auth.uid(), used_at = now()
  where id = invite_row.id;

  return invite_row.circle_id;
end;
$$;

create or replace function public.create_direct_conversation(
  p_circle_id uuid,
  p_other_user_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  first_user uuid;
  second_user uuid;
  conversation_id uuid;
begin
  if auth.uid() is null or p_other_user_id = auth.uid()
     or not public.is_circle_member(p_circle_id)
     or not exists (
       select 1 from public.circle_members
       where circle_id = p_circle_id and user_id = p_other_user_id
     ) then
    raise exception 'You can only chat with someone in your circle.';
  end if;

  first_user := least(auth.uid(), p_other_user_id);
  second_user := greatest(auth.uid(), p_other_user_id);

  insert into public.conversations (circle_id, user_one, user_two)
  values (p_circle_id, first_user, second_user)
  on conflict (circle_id, user_one, user_two) do nothing;

  select id into conversation_id
  from public.conversations
  where circle_id = p_circle_id
    and user_one = first_user
    and user_two = second_user;

  return conversation_id;
end;
$$;

alter table public.circles enable row level security;
alter table public.circle_members enable row level security;
alter table public.circle_invites enable row level security;
alter table public.conversations enable row level security;
alter table public.messages enable row level security;

drop policy if exists "Circle members can read their circles" on public.circles;
create policy "Circle members can read their circles"
  on public.circles for select to authenticated
  using (public.is_circle_member(id));

drop policy if exists "Circle members can read their member list" on public.circle_members;
create policy "Circle members can read their member list"
  on public.circle_members for select to authenticated
  using (public.is_circle_member(circle_id));

drop policy if exists "Participants can read their conversations" on public.conversations;
create policy "Participants can read their conversations"
  on public.conversations for select to authenticated
  using (public.is_conversation_member(id));

drop policy if exists "Participants can read messages" on public.messages;
create policy "Participants can read messages"
  on public.messages for select to authenticated
  using (public.is_conversation_member(conversation_id));

drop policy if exists "Participants can send messages as themselves" on public.messages;
create policy "Participants can send messages as themselves"
  on public.messages for insert to authenticated
  with check (
    sender_id = auth.uid()
    and public.is_conversation_member(conversation_id)
    and (
      image_path is null
      or (
        split_part(image_path, '/', 1) = conversation_id::text
        and split_part(image_path, '/', 2) = auth.uid()::text
      )
    )
  );

revoke all on public.circles, public.circle_members, public.circle_invites, public.conversations, public.messages
  from public, anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.circles, public.circle_members, public.conversations, public.messages to authenticated;
grant insert on public.messages to authenticated;
revoke all on function public.is_circle_member(uuid) from public, anon;
revoke all on function public.is_conversation_member(uuid) from public, anon;
revoke all on function public.create_circle(text, text) from public, anon;
revoke all on function public.create_circle_invite(uuid) from public, anon;
revoke all on function public.claim_circle_invite(text, text) from public, anon;
revoke all on function public.create_direct_conversation(uuid, uuid) from public, anon;
grant execute on function public.is_circle_member(uuid) to authenticated;
grant execute on function public.is_conversation_member(uuid) to authenticated;
grant execute on function public.create_circle(text, text) to authenticated;
grant execute on function public.create_circle_invite(uuid) to authenticated;
grant execute on function public.claim_circle_invite(text, text) to authenticated;
grant execute on function public.create_direct_conversation(uuid, uuid) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-photos',
  'chat-photos',
  false,
  8388608,
  array['image/jpeg', 'image/png', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Circle chat participants can view photos" on storage.objects;
create policy "Circle chat participants can view photos"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'chat-photos'
    and case
      when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_conversation_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );

drop policy if exists "Participants can upload their own chat photos" on storage.objects;
create policy "Participants can upload their own chat photos"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'chat-photos'
    and (storage.foldername(name))[2] = auth.uid()::text
    and case
      when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_conversation_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );

drop policy if exists "Users can remove their own chat photos" on storage.objects;
create policy "Users can remove their own chat photos"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'chat-photos'
    and (storage.foldername(name))[2] = auth.uid()::text
    and case
      when (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_conversation_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table public.messages;
  end if;
end
$$;
