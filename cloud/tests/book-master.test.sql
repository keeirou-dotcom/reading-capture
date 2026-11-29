-- Disposable PostgreSQL fixture only. Seed legacy records BEFORE migration using owner context.
insert into reading_private.owner(user_id) values('11111111-1111-4111-8111-111111111111') on conflict do nothing;
set role authenticated;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',false);
select set_config('request.jwt.claims','{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}',false);
insert into public.reading_entries(id,book_id,title,last_page,note,capture_count,image_hashes) values
(repeat('1',64),'legacy-a','📕 Sample',49,'keep',0,array[]::text[]),
(repeat('2',64),'legacy-b','Sample',null,'test',0,array[]::text[]);
reset role;
\ir ../book-master.sql
set role authenticated;
do $$declare v jsonb;begin
 v:=public.reading_book_catalog();
 if jsonb_array_length(v)<>2 then raise exception 'legacy backfill failed';end if;
 v:=public.reading_register_book('new-a','Ｓａｍｐｌｅ',false);
 if v->>'status'<>'choose_existing' or jsonb_array_length(v->'candidates')<>2 then raise exception 'same title resolution failed';end if;
 v:=public.reading_register_book('legacy-a','wrong',false);
 if v->>'status'<>'existing' or v->>'title'<>'📕 Sample' then raise exception 'existing ID changed';end if;
 v:=public.reading_register_book('new-a','Sample',true);
 if v->>'status'<>'created' then raise exception 'explicit separate edition failed';end if;
 v:=public.reading_register_book('new-a','Sample',true);
 if v->>'status'<>'existing' then raise exception 'registration retry failed';end if;
 if (select count(*) from public.reading_entries)<>2 then raise exception 'history changed';end if;
end $$;
insert into public.reading_entries(id,book_id,title,last_page,note,capture_count,image_hashes) values
(repeat('3',64),'legacy-c','Legacy client',50,'keep',0,array[]::text[]);
do $$begin if jsonb_array_length(public.reading_book_catalog())<>4 then raise exception 'legacy sync missing master';end if;end $$;
select set_config('request.jwt.claims','{"session_id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","client_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc"}',false);
do $$begin
 begin perform public.reading_book_catalog();raise exception 'OAuth catalog allowed';exception when insufficient_privilege then null;end;
 begin perform public.reading_register_book('bad','Bad');raise exception 'OAuth write allowed';exception when insufficient_privilege then null;end;
end $$;
reset role;
set role anon;
do $$begin begin perform public.reading_book_catalog();raise exception 'anonymous catalog allowed';exception when insufficient_privilege then null;end;end $$;
reset role;
select 'Book master assertions passed' result;

-- Logical merge, preserve original IDs, shared images, reversible isolation.
\ir ../book-master-merge.sql
set role authenticated;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',false);
select set_config('request.jwt.claims','{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}',false);
insert into storage.objects(bucket_id,name,metadata) values('reading-captures',repeat('a',64)||'.jpg','{"size":100}');
insert into public.reading_entries(id,book_id,title,last_page,note,capture_count,image_hashes) values
(repeat('4',64),'legacy-a','Sample',51,'keep',1,array[repeat('a',64)]),
(repeat('5',64),'legacy-b','Sample',52,'keep',1,array[repeat('a',64)]),
(repeat('6',64),'legacy-c','Other',53,'keep',1,array[repeat('a',64)]);
select public.reading_merge_book('legacy-b','legacy-a',array[repeat('2',64)]);
do $$declare v jsonb;begin
 v:=public.reading_book_records('legacy-a');
 if jsonb_array_length(v)<>3 then raise exception 'canonical records mismatch %',v;end if;
 if jsonb_array_length(public.reading_book_records('legacy-b',100,0,true))<>4 then raise exception 'isolated record missing';end if;
 if (select book_id from public.reading_entries where id=repeat('5',64))<>'legacy-b' then raise exception 'original ID changed';end if;
 begin perform public.reading_merge_book('legacy-a','legacy-c');raise exception 'alias chain allowed';exception when others then if sqlerrm='alias chain allowed' then raise;end if;end;
 begin perform public.reading_complete_walltalk(array[repeat('2',64)]);raise exception 'isolated completion allowed';exception when others then if sqlerrm='isolated completion allowed' then raise;end if;end;
end $$;
reset role;
set role service_role;
do $$declare v jsonb;begin
 v:=public.reading_lookup('get_books');
 if jsonb_array_length(v)<>3 then raise exception 'canonical catalog mismatch %',v;end if;
 v:=public.reading_lookup('get_reading_progress','legacy-b');
 if v->0->>'book_id'<>'legacy-a' or (v->0->>'last_page')::integer<>52 then raise exception 'alias progress mismatch %',v;end if;
 if jsonb_array_length(public.reading_lookup('get_reading_sessions','legacy-a'))<>3 then raise exception 'isolated MCP visibility';end if;
 if jsonb_array_length(public.reading_lookup('get_recent_captures','legacy-a'))<>2 then raise exception 'capture mismatch';end if;
 if jsonb_array_length(public.reading_lookup('search_reading_notes','legacy-a','test'))<>0 then raise exception 'isolated search visibility';end if;
 if public.reading_lookup('get_book_details','legacy-b')->0->>'book_id'<>'legacy-a' then raise exception 'alias detail mismatch';end if;
end $$;
reset role;
set role authenticated;
select public.reading_complete_walltalk(array[repeat('4',64),repeat('5',64)]);
do $$begin
 if jsonb_array_length(public.reading_pending_deletions())<>0 then raise exception 'shared image retired early';end if;
 if (select count(*) from public.reading_entries where walltalk_completed_at is not null)<>2 then raise exception 'completion mismatch';end if;
end $$;
select public.reading_undo_book_merge('legacy-b');
do $$begin
 if jsonb_array_length(public.reading_book_records('legacy-b'))<>2 then raise exception 'undo failed';end if;
 if (select count(*) from public.reading_entries)<>6 then raise exception 'records lost';end if;
end $$;
select set_config('request.jwt.claims','{"session_id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","client_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc"}',false);
do $$begin
 begin perform public.reading_merge_book('legacy-b','legacy-a');raise exception 'OAuth merge allowed';exception when insufficient_privilege then null;end;
 begin perform public.reading_book_records('legacy-a');raise exception 'OAuth history allowed';exception when insufficient_privilege then null;end;
end $$;
reset role;
select 'Book master merge and history assertions passed' result;

set role authenticated;
select set_config('request.jwt.claims','{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}',false);
select public.reading_rename_book('legacy-c','Renamed');
do $$begin
 if (select title from public.reading_entries where id=repeat('3',64))<>'Legacy client' then raise exception 'Historical title changed';end if;
 begin perform public.reading_rename_book('legacy-c','Sample');raise exception 'duplicate rename allowed';exception when others then if sqlerrm='duplicate rename allowed' then raise;end if;end;
end $$;
reset role;
set role service_role;
do $$begin if public.reading_lookup('get_book_details','legacy-c')->0->>'title'<>'Renamed' then raise exception 'Canonical rename missing';end if;end $$;
reset role;
