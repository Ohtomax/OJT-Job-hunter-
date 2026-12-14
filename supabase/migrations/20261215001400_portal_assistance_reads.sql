begin;

grant select (version, availability, expires_at) on app.listing_sources to ojt_api;

commit;
