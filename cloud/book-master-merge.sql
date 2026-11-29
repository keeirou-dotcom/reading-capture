-- Apply only after book-master.sql. No destructive data changes.
begin;
create table reading_private.book_isolated_records (
 record_id text primary key references public.reading_entries(id),
 owner_id uuid not null references auth.users(id),
 isolated_at timestamptz not null default now()
);
alter table reading_private.book_isolated_records enable row level security;
revoke all on reading_private.book_isolated_records from public,anon,authenticated;
create function reading_private.canonical_book(who uuid, original text) returns text
language sql stable security invoker set search_path='' as $$
 select coalesce((select b.merged_into from reading_private.books b where b.owner_id=who and b.book_id=original),original)
$$;
revoke all on function reading_private.canonical_book(uuid,text) from public,anon,authenticated;
grant execute on function reading_private.canonical_book(uuid,text) to service_role;
grant select on reading_private.books,reading_private.book_isolated_records to service_role;
-- One-hop aliases; prevent chains and cycles. Original IDs and snapshots stay intact.
create function reading_private.merge_book(source_id text,target_id text,isolated_ids text[] default array[]::text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege;end if;
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'Read committed required';end if;
 if source_id is null or target_id is null or source_id=target_id or isolated_ids is null or cardinality(isolated_ids)>100 then raise exception 'Invalid merge';end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129,481);
 perform pg_catalog.pg_advisory_xact_lock(20261129,482);
 if not exists(select 1 from reading_private.books b where b.owner_id=auth.uid() and b.book_id=target_id and b.state='active')
 or not exists(select 1 from reading_private.books b where b.owner_id=auth.uid() and b.book_id=source_id and (b.state='active' or (b.state='merged' and b.merged_into=target_id)))
 or exists(select 1 from reading_private.books b where b.owner_id=auth.uid() and b.merged_into=source_id)
 then raise exception 'Invalid merge source or target';end if;
 if exists(select 1 from unnest(isolated_ids) x where x is null or not exists(select 1 from public.reading_entries e where e.id=x and e.owner_id=auth.uid() and e.book_id=source_id and e.last_page is null and e.capture_count=0 and cardinality(e.image_hashes)=0 and e.walltalk_completed_at is null))
 then raise exception 'Only empty uncompleted test records may be isolated';end if;
 insert into reading_private.book_isolated_records(record_id,owner_id)
 select distinct x,auth.uid() from unnest(isolated_ids) x on conflict(record_id) do nothing;
 update reading_private.books set state='merged',merged_into=target_id,updated_at=now() where owner_id=auth.uid() and book_id=source_id;
 return jsonb_build_object('status','merged','book_id',target_id);
end $$;
create function reading_private.undo_book_merge(source_id text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege;end if;
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'Read committed required';end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129,481);
 perform pg_catalog.pg_advisory_xact_lock(20261129,482);
 update reading_private.books set state='active',merged_into=null,updated_at=now() where owner_id=auth.uid() and book_id=source_id and state='merged';
 if not found then raise exception 'Merged book not found';end if;
 delete from reading_private.book_isolated_records q using public.reading_entries e where q.record_id=e.id and q.owner_id=auth.uid() and e.owner_id=auth.uid() and e.book_id=source_id;
 return jsonb_build_object('status','restored','book_id',source_id);
end $$;
create function public.reading_merge_book(source_id text,target_id text,isolated_ids text[] default array[]::text[]) returns jsonb language sql volatile security invoker set search_path='' as $$select reading_private.merge_book(source_id,target_id,isolated_ids)$$;
create function public.reading_undo_book_merge(source_id text) returns jsonb language sql volatile security invoker set search_path='' as $$select reading_private.undo_book_merge(source_id)$$;
revoke all on function reading_private.merge_book(text,text,text[]),reading_private.undo_book_merge(text),public.reading_merge_book(text,text,text[]),public.reading_undo_book_merge(text) from public,anon,authenticated;
grant execute on function reading_private.merge_book(text,text,text[]),reading_private.undo_book_merge(text),public.reading_merge_book(text,text,text[]),public.reading_undo_book_merge(text) to authenticated;
-- Owner-only history includes original IDs, excludes isolated records by default.
create function reading_private.book_records(book text,max_rows integer,row_offset integer,include_isolated boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege;end if;
 if book is null or max_rows is null or max_rows not between 1 and 100 or row_offset is null or row_offset not between 0 and 100000 then raise exception 'Invalid range';end if;
 return (select coalesce(jsonb_agg(to_jsonb(t) order by t.registered_at,t.id),'[]'::jsonb) from (
 select e.id,e.book_id,e.title,e.registered_at,e.last_page,e.note,e.capture_count,cardinality(e.image_hashes) stored_images,e.walltalk_completed_at,(q.record_id is not null) isolated
 from public.reading_entries e left join reading_private.book_isolated_records q on q.record_id=e.id and q.owner_id=e.owner_id
 where e.owner_id=auth.uid() and reading_private.canonical_book(e.owner_id,e.book_id)=reading_private.canonical_book(e.owner_id,book)
 and (include_isolated is true or q.record_id is null) order by e.registered_at,e.id limit max_rows offset row_offset
 ) t);
end $$;
create function public.reading_book_records(book text,max_rows integer default 100,row_offset integer default 0,include_isolated boolean default false) returns jsonb language sql stable security invoker set search_path='' as $$select reading_private.book_records(book,max_rows,row_offset,include_isolated)$$;
revoke all on function reading_private.book_records(text,integer,integer,boolean),public.reading_book_records(text,integer,integer,boolean) from public,anon,authenticated;
grant execute on function reading_private.book_records(text,integer,integer,boolean),public.reading_book_records(text,integer,integer,boolean) to authenticated;
create or replace function reading_private.complete_walltalk(ids text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare hashes text[]; affected integer;
begin
 if not reading_private.is_writer() then raise insufficient_privilege; end if;
 if current_setting('transaction_isolation') <> 'read committed' then raise exception 'Reading completion requires read committed'; end if;
 if ids is null or cardinality(ids) not between 1 and 100
    or exists(select 1 from unnest(ids) x where x is null or x !~ '^[0-9a-f]{64}$')
    or cardinality(ids)<>(select count(distinct x) from unnest(ids) x)
 then raise exception 'Invalid record selection'; end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129,481);
 perform pg_catalog.pg_advisory_xact_lock(20261129,482);
 if exists(select 1 from reading_private.book_isolated_records q where q.owner_id=auth.uid() and q.record_id=any(ids)) then raise exception 'Isolated record'; end if;
 if (select count(*) from public.reading_entries e where e.owner_id=auth.uid() and e.id=any(ids))<>cardinality(ids)
    or (select count(distinct reading_private.canonical_book(e.owner_id,e.book_id)) from public.reading_entries e where e.owner_id=auth.uid() and e.id=any(ids))<>1
 then raise exception 'Record selection does not match one owned book'; end if;
 select coalesce(array_agg(distinct h),array[]::text[]) into hashes
 from public.reading_entries e cross join lateral unnest(e.image_hashes) h
 where e.owner_id=auth.uid() and e.id=any(ids) and e.walltalk_completed_at is null;
 update public.reading_entries e set walltalk_completed_at=now(),image_hashes=array[]::text[]
 where e.owner_id=auth.uid() and e.id=any(ids) and e.walltalk_completed_at is null;
 get diagnostics affected=row_count;
 insert into reading_private.image_retirement(hash,owner_id)
 select h,auth.uid() from unnest(hashes) h
 where h ~ '^[0-9a-f]{64}$' and not exists(select 1 from public.reading_entries e where h=any(e.image_hashes))
 on conflict(hash) do nothing;
 return jsonb_build_object('completed',affected);
end $$;


-- Existing authorized MCP wrapper still calls this service-only function.
create or replace function public.reading_lookup(tool text,book text default null,term text default null,max_rows integer default 20,row_offset integer default 0) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare records jsonb;
begin
 if max_rows is null or max_rows not between 1 and 50 or row_offset is null or row_offset not between 0 and 100000 then raise exception 'Invalid range';end if;
 if tool in ('get_book_details','get_reading_progress') and nullif(book,'') is null then raise exception 'Book required';end if;
 if tool='search_reading_notes' and (term is null or length(trim(term)) not between 1 and 120) then raise exception 'Search term required';end if;
 if tool in ('get_books','get_book_details') then
 select jsonb_agg(to_jsonb(t) order by t.latest desc nulls last,t.book_id) into records from (
 select b.book_id,b.title,count(e.id) sessions,max(e.registered_at) latest
 from reading_private.books b join reading_private.owner o on o.user_id=b.owner_id
 left join public.reading_entries e on e.owner_id=b.owner_id and reading_private.canonical_book(e.owner_id,e.book_id)=b.book_id and not exists(select 1 from reading_private.book_isolated_records q where q.record_id=e.id)
 where b.state='active' and (book is null or b.book_id=reading_private.canonical_book(b.owner_id,book))
 group by b.book_id,b.title order by latest desc nulls last,b.book_id limit max_rows offset row_offset
 ) t;
 elsif tool in ('get_reading_sessions','get_recent_captures','search_reading_notes','get_reading_progress') then
 select jsonb_agg(to_jsonb(t) order by t.registered_at desc,t.id desc) into records from (
 select e.id,b.book_id,b.title,e.registered_at,e.last_page,case when tool in ('get_reading_sessions','search_reading_notes','get_reading_progress') then e.note end note,e.capture_count,cardinality(e.image_hashes) stored_images
 from public.reading_entries e join reading_private.owner o on o.user_id=e.owner_id join reading_private.books b on b.owner_id=e.owner_id and b.book_id=reading_private.canonical_book(e.owner_id,e.book_id)
 where b.state='active' and not exists(select 1 from reading_private.book_isolated_records q where q.record_id=e.id)
 and (book is null or b.book_id=reading_private.canonical_book(b.owner_id,book))
 and (tool<>'get_recent_captures' or e.capture_count>0)
 and (tool<>'search_reading_notes' or strpos(lower(e.note),lower(trim(term)))>0)
 and (tool<>'get_reading_progress' or e.last_page is not null)
 order by e.registered_at desc,e.id desc limit case when tool='get_reading_progress' then 1 else max_rows end offset row_offset
 ) t;
 else raise exception 'Unknown tool';end if;
 return coalesce(records,'[]'::jsonb);
end $$;
revoke all on function public.reading_lookup(text,text,text,integer,integer) from public,anon,authenticated;
grant execute on function public.reading_lookup(text,text,text,integer,integer) to service_role;
-- Rename only an active owned canonical ID, never update historical snapshots.
create function reading_private.rename_book(book text,new_title text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege;end if;
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'Read committed required';end if;
 if new_title is null or length(btrim(new_title)) not between 1 and 200 or reading_private.book_title_key(new_title)='' then raise exception 'Invalid title';end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129,482);
 if exists(select 1 from reading_private.books b where b.owner_id=auth.uid() and b.book_id<>book and b.state<>'merged' and reading_private.book_title_key(b.title)=reading_private.book_title_key(new_title)) then raise exception 'Same title exists';end if;
 update reading_private.books b set title=btrim(new_title),updated_at=now() where b.owner_id=auth.uid() and b.book_id=book and b.state='active';
 if not found then raise exception 'Active book not found';end if;
 return jsonb_build_object('book_id',book,'title',btrim(new_title));
end $$;
create function public.reading_rename_book(book text,new_title text) returns jsonb language sql volatile security invoker set search_path='' as $$select reading_private.rename_book(book,new_title)$$;
revoke all on function reading_private.rename_book(text,text),public.reading_rename_book(text,text) from public,anon,authenticated;
grant execute on function reading_private.rename_book(text,text),public.reading_rename_book(text,text) to authenticated;
commit;
