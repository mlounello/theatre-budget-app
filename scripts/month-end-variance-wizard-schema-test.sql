\set ON_ERROR_STOP on
-- A disposable database only: sets up the preceding variance migration and its fixture.
\ir monthly-variance-schema-test.sql

alter table app_theatre_budget.variance_requests add column generated_file_url text;
alter table app_theatre_budget.variance_request_lines
  add column from_budget_plan_month_id uuid, add column to_budget_plan_month_id uuid,
  add column from_organization_id uuid, add column from_account_code_id uuid, add column from_month_start date,
  add column to_organization_id uuid, add column to_account_code_id uuid, add column to_month_start date,
  add column transfer_amount numeric, add column narrative text, add column cross_org_override boolean;
\ir ../supabase/migrations/20261220200000_month_end_variance_wizard.sql

do $$
declare
  fy constant uuid := '10000000-0000-0000-0000-000000000000';
  org constant uuid := '20000000-0000-0000-0000-000000000000';
  acct constant uuid := '30000000-0000-0000-0000-000000000000';
  plan constant uuid := '50000000-0000-0000-0000-000000000000';
  june constant uuid := '60000000-0000-0000-0000-000000000000';
  july constant uuid := '61000000-0000-0000-0000-000000000000';
  aug constant uuid := '62000000-0000-0000-0000-000000000000';
  sep constant uuid := '63000000-0000-0000-0000-000000000000';
  rid constant uuid := '70000000-0000-0000-0000-000000000000';
  payload jsonb;
begin
  insert into budget_plan_months values (aug,plan),(sep,plan);
  insert into v_institutional_monthly_budget_availability values
    (fy,org,acct,'2026-08-01',aug,3,100,0,0,0,0),
    (fy,org,acct,'2026-09-01',sep,4,10,0,0,0,0);
  insert into purchase_invoice_transactions values
    ('41000000-0000-0000-0000-000000000000','2026-09-08',60,null);
  payload := jsonb_build_array(jsonb_build_object('id',sep,'adopted',10,'posted',60,'shortage',50,
    'narrative','Cover September posted costs.','sources',jsonb_build_array(
      jsonb_build_object('id',june,'amount',25,'note','June share'),
      jsonb_build_object('id',aug,'amount',25,'note',''))));
  begin
    perform save_month_end_variance(rid,fy,org,jsonb_set(payload,'{0,posted}','61'::jsonb));
    raise exception 'A mismatched Banner actual was accepted.';
  exception when raise_exception then
    if sqlerrm not like '%monthly balance changed%' then raise; end if;
  end;
  if exists(select 1 from variance_requests where id=rid) then raise exception 'An invalid request wrote a draft.'; end if;
  if save_month_end_variance(rid,fy,org,payload) <> rid then raise exception 'Wrong draft ID'; end if;
  if save_month_end_variance(rid,fy,org,payload) <> rid then raise exception 'Retry did not reuse draft'; end if;
  if not exists (select 1 from variance_requests where id=rid and status='draft' and total_transfer_amount=50
    and generated_file_url='/variance/'||rid||'/workbook') then raise exception 'Expected one Finance-ready draft.'; end if;
  if not exists (select 1 from variance_request_targets where variance_request_id=rid and budget_plan_month_id=sep
    and narrative='Cover September posted costs.') then raise exception 'Target narrative did not persist.'; end if;
  if (select count(*) from variance_request_lines where variance_request_id=rid and transfer_amount=25) <> 2 then
    raise exception 'Expected both funding lines, without duplicates after retry.';
  end if;
  begin
    perform save_month_end_variance('71000000-0000-0000-0000-000000000000',fy,org,payload);
    raise exception 'A duplicate monthly request was accepted.';
  exception when raise_exception then
    if sqlerrm not like '%already has an active variance%' then raise; end if;
  end;
end;
$$;
