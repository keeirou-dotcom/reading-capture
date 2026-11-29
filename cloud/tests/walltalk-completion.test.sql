-- Run against disposable PostgreSQL fixture only, after data.sql and walltalk-completion.sql.
insert into reading_private.owner(user_id) values('11111111-1111-4111-8111-111111111111');
insert into storage.objects(bucket_id,name,metadata) values
('reading-captures',repeat('a',64)||'.jpg','{"size":100}'),
('reading-captures',repeat('b',64)||'.jpg','{"size":200}'),
('reading-captures',repeat('c',64)||'.jpg','{"size":300}');
set role authenticated;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',false);
select set_config('request.jwt.claims','{"session_id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}',false);
insert into public.reading_entries(id,book_id,title,last_page,note,capture_count,image_hashes) values
(repeat('1',64),'book-a','Test',10,'keep me',2,array[repeat('a',64),repeat('b',64)]),
(repeat('2',64),'book-a','Test',20,'keep me too',1,array[repeat('a',64)]),
(repeat('3',64),'book-b','Other',30,'other',0,array[]::text[]);
do $$begin
 if (public.reading_storage_usage()->>'bytes')::int <> 600 then raise exception 'usage mismatch'; end if;
 if public.reading_pending_deletions() <> '[]'::jsonb then raise exception 'initial queue nonempty'; end if;
 begin perform public.reading_complete_walltalk(array[repeat('1',64),repeat('3',64)]);raise exception 'mixed book accepted';exception when others then if sqlerrm <> 'Record selection does not match one owned book' then raise;end if;end;
 if (select count(*) from public.reading_entries where walltalk_completed_at is not null)<>0 then raise exception 'invalid selection changed records';end if;
 if (public.reading_complete_walltalk(array[repeat('1',64)])->>'completed')::int<>1 then raise exception 'completion failed';end if;
 if public.reading_pending_deletions()<>jsonb_build_array(repeat('b',64)||'.jpg') then raise exception 'shared or orphan image queued';end if;
 if reading_private.may_delete_reading_image(repeat('a',64)||'.jpg') or reading_private.may_delete_reading_image(repeat('c',64)||'.jpg') then raise exception 'unsafe deletion allowed';end if;
 if not reading_private.may_delete_reading_image(repeat('b',64)||'.jpg') then raise exception 'queued deletion denied';end if;
 if (select note from public.reading_entries where id=repeat('1',64))<>'keep me' then raise exception 'note changed';end if;
 if (public.reading_complete_walltalk(array[repeat('1',64)])->>'completed')::int<>0 then raise exception 'retry not idempotent';end if;
 if (public.reading_confirm_deletion(array[repeat('b',64)||'.jpg'])->>'absent')::int<>0 then raise exception 'existing object reported absent';end if;
 begin
 insert into public.reading_entries(id,book_id,title,note,capture_count,image_hashes) values(repeat('4',64),'book-a','Test','new',1,array[repeat('b',64)]);
 raise exception 'retired reference accepted';
 exception when others then if sqlerrm<>'Image missing or retired; recapture and retry' then raise;end if;end;
 if (public.reading_complete_walltalk(array[repeat('2',64)])->>'completed')::int<>1 then raise exception 'second completion failed';end if;
 if jsonb_array_length(public.reading_pending_deletions())<>2 then raise exception 'last shared reference not queued';end if;
end $$;
-- Check actual RLS visibility of deletion eligibility using helper, not physical deletion.
select set_config('request.jwt.claims','{"session_id":"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb","client_id":"cccccccc-cccc-4ccc-8ccc-cccccccccccc"}',false);
do $$begin
 if reading_private.may_delete_reading_image(repeat('a',64)||'.jpg') then raise exception 'OAuth delete allowed';end if;
 begin perform public.reading_complete_walltalk(array[repeat('3',64)]);raise exception 'OAuth completion allowed';exception when insufficient_privilege then null;end;
 begin perform public.reading_storage_usage();raise exception 'OAuth usage allowed';exception when insufficient_privilege then null;end;
end $$;
select set_config('request.jwt.claims','{"session_id":"dddddddd-dddd-4ddd-8ddd-dddddddddddd"}',false);
do $$begin
 begin perform public.reading_pending_deletions();raise exception 'expired session allowed';exception when insufficient_privilege then null;end;
end $$;
select set_config('request.jwt.claim.sub','22222222-2222-4222-8222-222222222222',false);
select set_config('request.jwt.claims','{"session_id":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"}',false);
do $$begin
 begin perform public.reading_complete_walltalk(array[repeat('3',64)]);raise exception 'other user allowed';exception when insufficient_privilege then null;end;
end $$;
reset role;
set role anon;
do $$begin
 begin perform public.reading_storage_usage();raise exception 'anon allowed';exception when insufficient_privilege then null;end;
end $$;
reset role;
select 'SQL fixture assertions passed' result;
