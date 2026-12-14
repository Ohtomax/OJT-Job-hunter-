begin;

alter table app.leads drop constraint leads_check3;
alter table app.leads add constraint lead_budget_currency_and_range
    check (budget_min is null or (budget_currency is not null and budget_max is not null));

commit;
