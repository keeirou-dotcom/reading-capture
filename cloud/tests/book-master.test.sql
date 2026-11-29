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
