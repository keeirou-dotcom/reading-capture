-- Apply once AFTER review/testing. Existing data.sql must not be rerun.
-- Single-owner reading application. Never DELETE storage.objects via SQL.
begin;
alter table public.reading_entries add column walltalk_completed_at timestamptz;
alter table public.reading_entries add constraint reading_completed_no_images
 check (walltalk_completed_at is null or cardinality(image_hashes)=0);
-- A durable tombstone prevents a delayed Storage DELETE from deleting a newly
-- referenced object with the same content-addressed path. Exact retired JPEGs
-- must be recaptured/re-encoded before a new sync.
create table reading_private.image_retirement (
 hash text primary key check(hash ~ '^[0-9a-f]{64}$'),
 owner_id uuid not null references auth.users(id),
 queued_at timestamptz not null default now(),
 deleted_at timestamptz
);
alter table reading_private.image_retirement enable row level security;
revoke all on reading_private.image_retirement from public,anon,authenticated;
-- Serialize reference creation and retirement. Reject non-default isolation
-- for writes so a stale transaction snapshot cannot miss a newly retired hash.
create function reading_private.guard_entry_insert() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
 if current_setting('transaction_isolation') <> 'read committed' then raise exception 'Reading sync requires read committed'; end if;
 if not reading_private.is_writer() or new.owner_id is distinct from auth.uid() then raise insufficient_privilege; end if;
 perform pg_catalog.pg_advisory_xact_lock(20261129, 481);
 if exists(select 1 from public.reading_entries e where e.id=new.id and e.owner_id=new.owner_id) then
   -- Preserve the original immutable snapshot and idempotent retry.
   return null;
 end if;
 if exists(select 1 from unnest(new.image_hashes) h
   where h is null or h !~ '^[0-9a-f]{64}$'
     or exists(select 1 from reading_private.image_retirement q where q.hash=h)
     or not exists(select 1 from storage.objects o where o.bucket_id='reading-captures' and o.name=h||'.jpg'))
 then raise exception 'Image missing or retired; recapture and retry'; end if;
 return new;
end $$;
revoke all on function reading_private.guard_entry_insert() from public,anon,authenticated;
create trigger reading_guard_entry_insert before insert on public.reading_entries
 for each row execute function reading_private.guard_entry_insert();

create function reading_private.complete_walltalk(ids text[]) returns jsonb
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
 if (select count(*) from public.reading_entries e where e.owner_id=auth.uid() and e.id=any(ids))<>cardinality(ids)
    or (select count(distinct e.book_id) from public.reading_entries e where e.owner_id=auth.uid() and e.id=any(ids))<>1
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

-- A pending object may be deleted only after ALL references were detached.
-- Keep the retirement row even after physical deletion (never reuse its key).
create function reading_private.may_delete_reading_image(object_name text) returns boolean
language sql stable security definer set search_path='' as $$
 select reading_private.is_writer()
 and exists(select 1 from reading_private.image_retirement q
  where q.owner_id=auth.uid() and object_name=q.hash||'.jpg')
 and not exists(select 1 from public.reading_entries e
  where left(object_name,64)=any(e.image_hashes))
$$;
create function reading_private.may_upload_reading_image(object_name text) returns boolean
language sql volatile security definer set search_path='' as $$
 select reading_private.is_writer()
 and not exists(select 1 from reading_private.image_retirement q where object_name=q.hash||'.jpg')
$$;
create policy reading_retired_insert_guard on storage.objects as restrictive for insert to authenticated
 with check(bucket_id <> 'reading-captures' or reading_private.may_upload_reading_image(name));
create policy reading_retired_update_guard on storage.objects as restrictive for update to authenticated
 using(bucket_id <> 'reading-captures' or reading_private.may_upload_reading_image(name))
 with check(bucket_id <> 'reading-captures' or reading_private.may_upload_reading_image(name));
create policy reading_retired_delete_guard on storage.objects as restrictive for delete to authenticated
 using(bucket_id <> 'reading-captures' or reading_private.may_delete_reading_image(name));
create policy reading_retired_delete on storage.objects for delete to authenticated
 using(bucket_id='reading-captures' and reading_private.may_delete_reading_image(name));

create function reading_private.pending_reading_images(max_rows integer) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege; end if;
 if max_rows is null or max_rows not between 1 and 100 then raise exception 'Invalid batch size'; end if;
 return (select coalesce(jsonb_agg(t.hash||'.jpg' order by t.queued_at,t.hash),'[]'::jsonb)
 from (select q.hash,q.queued_at from reading_private.image_retirement q
 where q.owner_id=auth.uid() and (q.deleted_at is null or exists(select 1 from storage.objects o
 where o.bucket_id='reading-captures' and o.name=q.hash||'.jpg'))
 order by q.queued_at,q.hash limit max_rows) t);
end $$;
create function reading_private.confirm_reading_deletion(paths text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare absent integer;
begin
 if not reading_private.is_writer() then raise insufficient_privilege; end if;
 if paths is null or cardinality(paths) not between 1 and 100
 or exists(select 1 from unnest(paths) x where x is null or x !~ '^[0-9a-f]{64}[.]jpg$')
 then raise exception 'Invalid paths'; end if;
 if exists(select 1 from unnest(paths) x where not exists(select 1 from reading_private.image_retirement q
  where q.owner_id=auth.uid() and x=q.hash||'.jpg')) then raise insufficient_privilege; end if;
 update reading_private.image_retirement q set deleted_at=coalesce(q.deleted_at,now())
 where q.owner_id=auth.uid() and q.hash||'.jpg'=any(paths)
 and not exists(select 1 from storage.objects o where o.bucket_id='reading-captures' and o.name=q.hash||'.jpg');
 select count(*) into absent from reading_private.image_retirement q
 where q.owner_id=auth.uid() and q.hash||'.jpg'=any(paths)
 and not exists(select 1 from storage.objects o where o.bucket_id='reading-captures' and o.name=q.hash||'.jpg');
 return jsonb_build_object('absent',absent);
end $$;

create function reading_private.reading_storage_usage() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not reading_private.is_writer() then raise insufficient_privilege; end if;
 return (select jsonb_build_object('objects',count(*),'bytes',coalesce(sum((o.metadata->>'size')::bigint),0),
 'unreferenced_objects',count(*) filter(where not exists(select 1 from public.reading_entries e where left(o.name,64)=any(e.image_hashes))),
 'retired_objects',count(*) filter(where exists(select 1 from reading_private.image_retirement q where q.owner_id=auth.uid() and o.name=q.hash||'.jpg')))
 from storage.objects o where o.bucket_id='reading-captures');
end $$;

-- Exposed wrappers are invoker-only; privileged implementation is private.
create function public.reading_complete_walltalk(ids text[]) returns jsonb language sql volatile security invoker set search_path='' as $$select reading_private.complete_walltalk(ids)$$;
create function public.reading_pending_deletions(max_rows integer default 100) returns jsonb language sql volatile security invoker set search_path='' as $$select reading_private.pending_reading_images(max_rows)$$;
create function public.reading_confirm_deletion(paths text[]) returns jsonb language sql volatile security invoker set search_path='' as $$select reading_private.confirm_reading_deletion(paths)$$;
create function public.reading_storage_usage() returns jsonb language sql stable security invoker set search_path='' as $$select reading_private.reading_storage_usage()$$;

revoke all on function reading_private.complete_walltalk(text[]),reading_private.may_delete_reading_image(text),reading_private.may_upload_reading_image(text),reading_private.pending_reading_images(integer),reading_private.confirm_reading_deletion(text[]),reading_private.reading_storage_usage(),public.reading_complete_walltalk(text[]),public.reading_pending_deletions(integer),public.reading_confirm_deletion(text[]),public.reading_storage_usage() from public,anon,authenticated;
grant execute on function reading_private.complete_walltalk(text[]),reading_private.may_delete_reading_image(text),reading_private.may_upload_reading_image(text),reading_private.pending_reading_images(integer),reading_private.confirm_reading_deletion(text[]),reading_private.reading_storage_usage(),public.reading_complete_walltalk(text[]),public.reading_pending_deletions(integer),public.reading_confirm_deletion(text[]),public.reading_storage_usage() to authenticated;
commit;
