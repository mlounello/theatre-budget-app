\set ON_ERROR_STOP on
-- Disposable database only. Reuse the preceding monthly reporting fixture.
\ir monthly-variance-schema-test.sql
create role anon;
create type app_role as enum ('admin','project_manager','viewer');
create function can_access_financial_scope(uuid,uuid,uuid,uuid,app_role[]) returns boolean language sql
as $$ select current_setting('test.allow_hiring',true)='yes' $$;
alter table purchases add column fiscal_year_id uuid, add column organization_id uuid, add column project_id uuid,
  add column production_category_id uuid, add column banner_account_code_id uuid, add column request_type text,
  add column status text, add column procurement_status text, add column requested_amount numeric,
  add column encumbered_amount numeric, add column pending_cc_amount numeric, add column posted_amount numeric;
create table contracts(id uuid primary key,project_id uuid,engagement_status text);
create table contract_installments(id uuid primary key,contract_id uuid,purchase_id uuid,status text,installment_amount numeric,
  banner_posted_on date,banner_document_number text,check_paid_on date,automation_status text,automation_ready_at timestamptz,automation_ready_by_user_id uuid);
create table contract_union_contributions(id uuid,purchase_id uuid,banner_posted_on date,banner_document_number text,amount numeric);
create table purchase_events(purchase_id uuid,from_status text,to_status text,estimated_amount_snapshot numeric,requested_amount_snapshot numeric,
  encumbered_amount_snapshot numeric,pending_cc_amount_snapshot numeric,posted_amount_snapshot numeric,changed_by_user_id uuid,note text);
create function test_termination_guard() returns trigger language plpgsql as $$ begin
  if exists (select 1 from contracts where id=new.contract_id and engagement_status='terminated') then raise exception 'Terminated installment is locked'; end if;
  return new;
end $$;
create trigger protect_terminated_guest_artist_installments before update on contract_installments for each row execute function test_termination_guard();
\ir ../supabase/migrations/20261220223000_hiring_banner_installment_history.sql

do $$ declare
  fy constant uuid := '10000000-0000-0000-0000-000000000001';
  org constant uuid := '20000000-0000-0000-0000-000000000000';
  acct constant uuid := '30000000-0000-0000-0000-000000000000';
  purchase constant uuid := '40000000-0000-0000-0000-000000000001';
  contract constant uuid := '40000000-0000-0000-0000-000000000002';
  project constant uuid := '40000000-0000-0000-0000-000000000003';
  installment constant uuid := '40000000-0000-0000-0000-000000000004';
  group_rows constant jsonb := '[{"document":"ORIGINAL","posting_date":"2025-07-22","amount":1000},{"document":"CREDIT","posting_date":"2025-08-02","amount":-1000},{"document":"REISSUE","posting_date":"2025-09-08","amount":1000}]';
begin
  insert into fiscal_years values(fy,'FY26','2025-06-01','2026-05-31');
  insert into contracts values(contract,project,'terminated');
  insert into purchases(id,invoice_tracking_enabled,request_type,status,fiscal_year_id,organization_id,project_id,banner_account_code_id)
    values(purchase,false,'contract_payment','cancelled',fy,org,project,acct);
  insert into contract_installments(id,contract_id,purchase_id,status,installment_amount) values(installment,contract,purchase,'cancelled',1000);
  perform set_config('test.allow_hiring','no',true);
  begin
    perform record_hiring_banner_installment_history(installment,fy,org,acct,group_rows);
    raise exception 'Out of scope write was allowed';
  exception when raise_exception then if sqlerrm not like '%outside the selected scope%' then raise; end if; end;
  perform set_config('test.allow_hiring','yes',true);
  perform record_hiring_banner_installment_history(installment,fy,org,acct,jsonb_build_array(group_rows->0));
  perform record_hiring_banner_installment_history(installment,fy,org,acct,group_rows);
  if (select status from contract_installments where id=installment) <> 'cancelled' or (select engagement_status from contracts where id=contract)<>'terminated' then
    raise exception 'Terminated records were reopened';
  end if;
  if (select posted_amount from purchases where id=purchase)<>1000 or (select count(*) from hiring_banner_installment_history where installment_id=installment)<>3 then
    raise exception 'Reissue should net one payment and keep three documents';
  end if;
  insert into v_purchase_allocation_financials values(purchase,null,org,acct,fy,'posted',1000,0,'2025-09-01');
  if (select array_agg(posted_actual_amount order by month_start) from v_monthly_variance_budget where fiscal_year_id=fy)
      is distinct from array[1000,-1000,1000]::numeric[] then raise exception 'Expected three posting months without net duplication'; end if;
  begin
    perform record_hiring_banner_installment_history(installment,fy,org,acct,group_rows);
    raise exception 'Allowed repetition';
  exception when raise_exception then if sqlerrm not like '%already has a recorded reissue%' then raise; end if; end;
end $$;
