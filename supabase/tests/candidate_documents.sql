-- Run against the disposable PostgreSQL fixture with storage_fixture.sql and all migrations.
begin;

create role ojt_document_api_test nologin in role ojt_api;
create role ojt_document_check_test nologin in role ojt_document_check;
create role ojt_document_scheduler_test nologin in role ojt_scheduler;

select '92100000-0000-4000-8000-000000000001' as owner_a,
    '92100000-0000-4000-8000-000000000002' as owner_b,
    '92100000-0000-4000-8000-000000000003' as storage_actor,
    '92200000-0000-4000-8000-000000000001' as document,
    '92200000-0000-4000-8000-000000000002' as abandoned_document,
    '92300000-0000-4000-8000-000000000001' as attempt_a,
    '92300000-0000-4000-8000-000000000002' as attempt_b,
    '92300000-0000-4000-8000-000000000003' as attempt_c,
    '92300000-0000-4000-8000-000000000004' as abandoned_attempt,
    '92400000-0000-4000-8000-000000000001' as rule_id,
    '92500000-0000-4000-8000-000000000001' as cv,
    '92600000-0000-4000-8000-000000000001' as opportunity,
    '92700000-0000-4000-8000-000000000001' as source,
    '92800000-0000-4000-8000-000000000001' as application,
    '92900000-0000-4000-8000-000000000001' as draft,
    '92900000-0000-4000-8000-000000000002' as revised_draft,
    '92900000-0000-4000-8000-000000000003' as unreviewed_draft,
    repeat('ab', 32) as digest,
    repeat('cd', 32) as different_digest
\gset

insert into auth.users (id) values (:'owner_a'), (:'owner_b'), (:'storage_actor');
insert into app.profiles (user_id) values (:'owner_a'), (:'owner_b');
insert into app.rules (user_id,id,name,target_titles,request_digest)
values (:'owner_a', :'rule_id', 'Fixture', array['Intern'], decode(:'digest','hex'));
insert into app.cv_versions (user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest)
values (:'owner_a', :'cv', 'cv.pdf','application/pdf', :'owner_a' || '/cv/' || :'cv' || '/cv.pdf', 1,
    decode(:'digest','hex'), decode(:'digest','hex'));
insert into app.opportunities (user_id,id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
values (:'owner_a', :'opportunity', 'fixture company', 'intern', 'Fixture Company', 'Intern', now(), now());
insert into app.listing_sources (user_id,id,opportunity_id,platform,adapter_id,external_key,company,title,description,
    instructions,content_sha256,first_seen_at,last_seen_at,availability)
values (:'owner_a', :'source', :'opportunity', 'linkedin', 'fixture', 'id:documents', 'Fixture Company', 'Intern',
    'Include your endorsement letter', '{}', decode(:'digest','hex'), now(), now(), 'open');
insert into app.applications (id,user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,
    cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
values (:'application', :'owner_a', :'opportunity', 'fixture company', 'intern', :'rule_id', 1, :'cv', :'source',
    '{}', '{}', '{}', 'fixture', 100, 'needs_review');
insert into app.drafts (id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
    portal_answers,claim_citations,created_by,document_review_required,document_requirements)
select revision.id::uuid, :'owner_a', :'application', revision.n, :'cv', :'source', '{}', 'fixture', '[]', '[]',
    'candidate', revision.review, case when revision.review then
    '[{"id":"endorsement","category":"endorsement_letter","label":"Endorsement letter","source_quote":"Include your endorsement letter"}]'::jsonb
    else '[]'::jsonb end
from (values (:'draft',1,true), (:'revised_draft',2,true), (:'unreviewed_draft',3,false)) revision(id,n,review);

create function pg_temp.verify(ok boolean, description text) returns void language plpgsql as $$
begin
    if ok is distinct from true then raise exception '%', description; end if;
end;
$$;

set session authorization ojt_document_api_test;
select pg_temp.verify(not exists (select id from app.documents), 'A connection without a subject could read documents');
select set_config('app.user_id', :'owner_a', true);
select app.prepare_document_upload(:'document', :'attempt_a', :'storage_actor','pdf', :'application') as object_key \gset
select pg_temp.verify(app.finalize_document_upload(:'document', :'attempt_a', 'endorsement_letter', 'submission',
    :'application', 'endorsement.pdf', 'application/pdf', 1, decode(:'digest','hex'), decode(:'digest','hex')) = 'created',
    'Upload did not reserve exactly one original');
select pg_temp.verify((select status = 'uploaded' from app.authorize_document_download(:'document', :'storage_actor')),
    'Unscanned upload was eligible for a signed download');
select app.prepare_document_upload(:'document', :'attempt_b', :'storage_actor','pdf', :'application');
select pg_temp.verify(app.finalize_document_upload(:'document', :'attempt_b', 'endorsement_letter', 'submission',
    :'application', 'endorsement.pdf', 'application/pdf', 1, decode(:'digest','hex'), decode(:'digest','hex')) = 'replay',
    'Identical retry did not return replay');
select app.prepare_document_upload(:'document', :'attempt_c', :'storage_actor','pdf', :'application');
select pg_temp.verify(app.finalize_document_upload(:'document', :'attempt_c', 'endorsement_letter', 'submission',
    :'application', 'changed.pdf', 'application/pdf', 1, decode(:'digest','hex'), decode(:'different_digest','hex')) = 'conflict',
    'Changed retry overwrote an immutable original');
select app.prepare_document_upload(:'abandoned_document', :'abandoned_attempt', :'storage_actor','pdf', null);
select pg_temp.verify(app.finalize_document_upload(:'abandoned_document', :'abandoned_attempt', 'dtr', 'template', null,
    'attendance.pdf', 'application/pdf', 1, decode(:'digest','hex'), decode(:'digest','hex')) = 'created', 'Fixture upload failed');

select set_config('app.user_id', :'owner_b', true);
select pg_temp.verify(not exists (select id from app.documents) and app.document_upload_digest(:'document') is null
    and not exists (select from app.authorize_document_download(:'document', :'storage_actor')),
    'A foreign candidate obtained upload or download data');
select pg_temp.verify(app.prepare_document_upload(:'document', :'attempt_a', :'storage_actor','pdf', :'application') is null,
    'A foreign candidate reserved an application-specific upload');
reset session authorization;

select pg_temp.verify((select count(*) = 1 from app.jobs where user_id = :'owner_a' and kind = 'check_document'
    and payload->>'document_id' = :'document'), 'Upload retry created duplicate inspection jobs');
insert into storage.objects (bucket_id, name) values ('candidate-files', :'object_key');
update app.jobs set available_at = now() + interval '5 minutes' where payload->>'document_id' = :'abandoned_document';

set session authorization ojt_document_check_test;
select job_id as job, lease_token as lease from app.claim_job('check_document', 120) \gset
select set_config('app.job_id', :'job', true), set_config('app.lease_token', :'lease', true);
select pg_temp.verify((select id = :'document'::uuid and object_key = :'object_key'
    from app.open_document_check(:'storage_actor')), 'Current lease did not open its own upload');
select pg_temp.verify(not app.complete_document_check(:'abandoned_document', null), 'Lease was allowed to finish a different document');
reset session authorization;

set session authorization authenticated;
select set_config('request.jwt.claims', jsonb_build_object('sub', :'storage_actor',
    'app_metadata', jsonb_build_object('ojt_storage_role','worker'))::text, true);
select set_config('storage.operation', 'storage.object.get_authenticated', true);
select pg_temp.verify((select array_agg(name) from storage.objects) = array[:'object_key'], 'Live worker read grant is not exact');
reset session authorization;

update app.jobs set lease_until = clock_timestamp() - interval '1 second' where id = :'job';
set session authorization ojt_document_check_test;
select pg_temp.verify(not app.complete_document_check(:'document', null), 'Expired lease finalized a document');
select lease_token as new_lease from app.claim_job('check_document', 120) \gset
select set_config('app.lease_token', :'new_lease', true);
select pg_temp.verify(exists (select from app.open_document_check(:'storage_actor')),
    'Replacement lease could not resume checking');
select pg_temp.verify(app.complete_document_check(:'document', null), 'Current lease did not finalize its upload');
reset session authorization;

set session authorization authenticated;
select pg_temp.verify(not exists (select from storage.objects), 'Completing the job did not revoke the worker grant');
reset session authorization;

update app.jobs set available_at = now(), state = 'running', attempts = max_attempts,
    lease_until = clock_timestamp() - interval '1 second', lease_token = gen_random_uuid()
where payload->>'document_id' = :'abandoned_document';
set session authorization ojt_document_scheduler_test;
select pg_temp.verify(app.expire_exhausted_jobs() = 1, 'Fixture did not expire the final lease');
reset session authorization;
select pg_temp.verify((select status = 'failed' and failure_code = 'inspection_unavailable' from app.documents
    where user_id = :'owner_a' and id = :'abandoned_document'), 'An abandoned final lease left an upload stuck');

insert into app.draft_documents values
    (:'owner_a', :'application', :'draft', :'document', 0, 'endorsement', 'ai', 'One eligible endorsement letter');
select set_config('fixture.document_test', jsonb_build_object('owner', :'owner_a', 'application', :'application',
    'draft', :'unreviewed_draft', 'replacement', :'revised_draft', 'document', :'document', 'failed', :'abandoned_document')::text, true);
do $$
declare
    f jsonb := current_setting('fixture.document_test')::jsonb;
begin
    begin
        insert into app.draft_documents values ((f->>'owner')::uuid, (f->>'application')::uuid,
            (f->>'draft')::uuid, (f->>'document')::uuid, 0, null, 'candidate', 'Fixture');
        raise exception 'An unreviewed revision accepted an attachment';
    exception when check_violation then null;
    end;
    begin
        insert into app.draft_documents values ((f->>'owner')::uuid, (f->>'application')::uuid,
            (f->>'replacement')::uuid, (f->>'failed')::uuid, 0, null, 'candidate', 'Fixture');
        raise exception 'An ineligible document was attached';
    exception when check_violation then null;
    end;
end;
$$;
select pg_temp.verify((select count(*) = 1 from app.draft_documents where user_id = :'owner_a' and draft_id = :'draft')
    and not exists (select from app.draft_documents where user_id = :'owner_a' and draft_id = :'revised_draft'),
    'Old selections leaked into a new revision');

set session authorization ojt_document_api_test;
select pg_temp.verify(not exists (select from app.draft_documents), 'A foreign candidate read draft attachments');
select set_config('app.user_id', :'owner_a', true);
select pg_temp.verify((select document_id = :'document' from app.draft_documents)
    and (select object_key = :'object_key' from app.authorize_document_download(:'document', :'storage_actor')),
    'The owner could not inspect or authorize download of the pinned version');
select pg_temp.verify(not has_table_privilege(current_user, 'app.draft_documents', 'INSERT,UPDATE,DELETE')
    and not has_column_privilege(current_user, 'app.documents', 'object_key', 'SELECT'),
    'Candidate API login can change revisions or read internal paths directly');
reset session authorization;

rollback;
