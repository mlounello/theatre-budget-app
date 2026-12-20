\set ON_ERROR_STOP on
-- Run only in a disposable, empty database.
create schema app_theatre_budget;
create schema auth;
create role authenticated;
set search_path = app_theatre_budget, public;
create function auth.uid() returns uuid language sql as $$ select 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid $$;
create table fiscal_years(id uuid primary key, name text, start_date date, end_date date);
create table organizations(id uuid primary key, org_code text, name text);
create table account_codes(id uuid primary key, code text, category text, name text, is_revenue boolean);
create table purchases(id uuid primary key, invoice_tracking_enabled boolean, posted_date date, paid_on date);
create table v_purchase_allocation_financials(
  purchase_id uuid, purchase_allocation_id uuid, organization_id uuid, account_code_id uuid,
  fiscal_year_id uuid, status text, posted_amount numeric, encumbered_amount numeric, plan_date date
);
create table purchase_invoice_transactions(purchase_allocation_id uuid, transaction_date date, amount numeric, voided_at timestamptz);
create table budget_plans(id uuid primary key, fiscal_year_id uuid);
create table budget_plan_months(id uuid primary key, budget_plan_id uuid);
create table v_institutional_monthly_budget_availability(
  fiscal_year_id uuid, organization_id uuid, account_code_id uuid, month_start date, budget_plan_month_id uuid,
  fiscal_month_index integer, monthly_allocation numeric, approved_incoming_variance_amount numeric, approved_outgoing_variance_amount numeric,
  projected_incoming_variance_amount numeric, projected_outgoing_variance_amount numeric
);
create table variance_requests(
  id uuid primary key default gen_random_uuid(), fiscal_year_id uuid, target_budget_plan_month_id uuid,
  status text, reason text, total_transfer_amount numeric, created_by_user_id uuid, triggering_purchase_id uuid
);
create table variance_request_targets(variance_request_id uuid,budget_plan_month_id uuid,organization_id uuid,account_code_id uuid,month_start date,shortage_amount numeric);
create table variance_request_lines(variance_request_id uuid);
create table variance_events(variance_request_id uuid,from_status text,to_status text,changed_by_user_id uuid,note text);

\ir ../supabase/migrations/20261220190000_monthly_posted_variances.sql

do $$
declare
  fy constant uuid := '10000000-0000-0000-0000-000000000000';
  org constant uuid := '20000000-0000-0000-0000-000000000000';
  acct constant uuid := '30000000-0000-0000-0000-000000000000';
  po constant uuid := '40000000-0000-0000-0000-000000000000';
  allocation constant uuid := '41000000-0000-0000-0000-000000000000';
  plan constant uuid := '50000000-0000-0000-0000-000000000000';
  june constant uuid := '60000000-0000-0000-0000-000000000000';
  july constant uuid := '61000000-0000-0000-0000-000000000000';
  request uuid;
begin
  insert into fiscal_years values (fy,'FY27','2026-06-01','2027-05-31');
  insert into organizations values (org,'ORG','Test Org');
  insert into account_codes values (acct,'11300','Scenic','Scenic',false);
  insert into budget_plans values (plan,fy);
  insert into budget_plan_months values (june,plan),(july,plan);
  insert into v_institutional_monthly_budget_availability values
    (fy,org,acct,'2026-06-01',june,1,100,0,0,0,0),
    (fy,org,acct,'2026-07-01',july,2,10,5,0,8,0);
  insert into purchases values (po,true,'2026-06-25',null);
  insert into v_purchase_allocation_financials values (po,allocation,org,acct,fy,'posted',150,175,'2026-06-03');
  insert into purchase_invoice_transactions values
    (allocation,'2026-06-25',75,null),(allocation,'2026-07-05',90,null),
    (allocation,'2026-07-08',-15,null),(allocation,'2026-07-09',999,now());
  if not exists (select 1 from v_monthly_variance_budget where budget_plan_month_id=june
    and posted_actual_amount=75 and open_enc_amount=175 and official_available_amount=25) then
    raise exception 'June must not inherit July postings or treat ENC as actuals';
  end if;
  if not exists (select 1 from v_monthly_variance_budget where budget_plan_month_id=july
    and posted_actual_amount=75 and open_enc_amount=0 and official_available_amount=-60 and projected_available_amount=-57) then
    raise exception 'July must net signed postings and exclude voids';
  end if;
  request := create_monthly_variance(array[july,july]);
  if not exists (select 1 from variance_request_targets where variance_request_id=request and shortage_amount=60) then
    raise exception 'Expected exactly the posted July shortage';
  end if;
  begin
    perform create_monthly_variance(array[july]);
    raise exception 'Duplicate draft was allowed';
  exception when raise_exception then
    if sqlerrm not like '%already has an active variance%' then raise; end if;
  end;
  begin
    perform create_monthly_variance(array[june]);
    raise exception 'ENC alone incorrectly created a shortage';
  exception when raise_exception then
    if sqlerrm not like '%no longer has a posted expense shortage%' then raise; end if;
  end;
end;
$$;
