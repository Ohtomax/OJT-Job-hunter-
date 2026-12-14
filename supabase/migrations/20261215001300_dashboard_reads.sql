begin;

grant select (first_seen_at) on app.listing_sources to ojt_api;
create index listing_sources_owner_opportunity_idx on app.listing_sources (user_id, opportunity_id);

commit;
