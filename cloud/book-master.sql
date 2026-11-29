-- Additive migration, no existing record or image mutation.
begin;
lock table public.reading_entries in share row exclusive mode;
create table reading_private.books (
 owner_id uuid not null references auth.users(id),
 book_id text not null check(length(book_id) between 1 and 160),
 title text not null check(length(btrim(title)) between 1 and 200),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 state text not null default 'active' check(state in ('active','archived','merged')),
 merged_into text,
 primary key(owner_id,book_id),
 foreign key(owner_id,merged_into) references reading_private.books(owner_id,book_id),
 check((state='merged')=(merged_into is not null)),
 check(merged_into is distinct from book_id)
);
alter table reading_private.books enable row level security;
revoke all on reading_private.books from public,anon,authenticated;
insert into reading_private.books(owner_id,book_id,title,created_at,updated_at)
select owner_id,book_id,(array_agg(title order by registered_at desc,id desc))[1],min(registered_at),max(registered_at)
from public.reading_entries group by owner_id,book_id;
-- Legacy clients continue to sync without rewriting original record IDs.
create function reading_private.ensure_book_from_entry() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
 if not reading_private.is_writer() or new.owner_id is distinct from auth.uid() then raise insufficient_privilege; end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129,482);
 insert into reading_private.books(owner_id,book_id,title) values(new.owner_id,new.book_id,new.title)
 on conflict(owner_id,book_id) do nothing;
 return new;
end $$;
revoke all on function reading_private.ensure_book_from_entry() from public,anon,authenticated;
-- Runs after the existing reading_guard_entry_insert BEFORE trigger, only on inserted rows.
create trigger reading_master_after_insert after insert on public.reading_entries
for each row execute function reading_private.ensure_book_from_entry();

create function reading_private.book_catalog(max_rows integer,row_offset integer) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege;end if;
 if max_rows is null or max_rows not between 1 and 100 or row_offset is null or row_offset not between 0 and 100000 then raise exception 'Invalid range';end if;
 return (select coalesce(jsonb_agg(to_jsonb(t) order by t.book_id),'[]'::jsonb) from (
 select b.book_id,b.title,b.state,b.merged_into,b.created_at,b.updated_at,
 (select count(*) from public.reading_entries e where e.owner_id=b.owner_id and e.book_id=b.book_id) as sessions,
 (select coalesce(sum(cardinality(e.image_hashes)),0) from public.reading_entries e where e.owner_id=b.owner_id and e.book_id=b.book_id) as stored_images
 from reading_private.books b where b.owner_id=auth.uid() order by b.book_id limit max_rows offset row_offset
 ) t);
end $$;
create function reading_private.book_title_key(value text) returns text
language sql immutable set search_path='' as $$
 select lower(regexp_replace(btrim(normalize(value,NFKC)), '[[:space:]📕📘📗📙📚]+','','g'))
$$;
create function reading_private.register_book(requested_id text,book_title text,allow_same_title boolean default false) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare existing reading_private.books%rowtype; matches jsonb;
begin
 if not reading_private.is_writer() then raise insufficient_privilege;end if;
 if current_setting('transaction_isolation') <> 'read committed' then raise exception 'Read committed required';end if;
 if requested_id is null or requested_id !~ '^[A-Za-z0-9_-]{1,160}$' or book_title is null or length(btrim(book_title)) not between 1 and 200 or reading_private.book_title_key(book_title)='' then raise exception 'Invalid book';end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129,482);
 select * into existing from reading_private.books where owner_id=auth.uid() and book_id=requested_id;
 if found then
  return jsonb_build_object('status','existing','book_id',existing.book_id,'title',existing.title,'state',existing.state,'merged_into',existing.merged_into);
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('book_id',b.book_id,'title',b.title,'state',b.state) order by b.book_id),'[]'::jsonb) into matches
 from reading_private.books b where b.owner_id=auth.uid() and b.state<>'merged' and reading_private.book_title_key(b.title)=reading_private.book_title_key(book_title);
 if jsonb_array_length(matches)>0 and allow_same_title is distinct from true then
  return jsonb_build_object('status','choose_existing','candidates',matches);
 end if;
 insert into reading_private.books(owner_id,book_id,title) values(auth.uid(),requested_id,btrim(book_title));
 return jsonb_build_object('status','created','book_id',requested_id,'title',btrim(book_title),'state','active');
end $$;
create function public.reading_book_catalog(max_rows integer default 100,row_offset integer default 0) returns jsonb
language sql stable security invoker set search_path='' as $$ select reading_private.book_catalog(max_rows,row_offset) $$;
create function public.reading_register_book(requested_id text,book_title text,allow_same_title boolean default false) returns jsonb
language sql volatile security invoker set search_path='' as $$ select reading_private.register_book(requested_id,book_title,allow_same_title) $$;
revoke all on function reading_private.book_catalog(integer,integer),reading_private.register_book(text,text,boolean),reading_private.book_title_key(text),public.reading_book_catalog(integer,integer),public.reading_register_book(text,text,boolean) from public,anon,authenticated;
grant execute on function reading_private.book_catalog(integer,integer),reading_private.register_book(text,text,boolean),public.reading_book_catalog(integer,integer),public.reading_register_book(text,text,boolean) to authenticated;
commit;
