begin;
-- The API can compare a citation to a current employer observation under
-- existing candidate RLS. Reading a link never creates a dispatch.
grant select (is_current) on app.listing_sources to ojt_api;
grant select (rule_version) on app.applications to ojt_api;
commit;
