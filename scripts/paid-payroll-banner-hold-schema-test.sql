\set ON_ERROR_STOP on
-- Disposable database only. Reuse the Banner reissue and variance fixtures.
\ir hiring-banner-activity-schema-test.sql
alter table contract_installments add column payment_channel text default 'check_request';
\ir ../supabase/migrations/20261221001000_paid_payroll_banner_holds.sql

do $$ declare
  fy constant uuid := '10000000-0000-0000-0000-000000000002';
  org constant uuid := '20000000-0000-0000-0000-000000000000';
  acct constant uuid := '30000000-0000-0000-0000-000000000000';
  purchase constant uuid := '80000000-0000-0000-0000-000000000001';
  contract constant uuid := '80000000-0000-0000-0000-000000000002';
  project constant uuid := '80000000-0000-0000-0000-000000000003';
  installment constant uuid := '80000000-0000-0000-0000-000000000004';
  october constant uuid := '80000000-0000-0000-0000-000000000005';
  november constant uuid := '80000000-0000-0000-0000-000000000006';
  december constant uuid := '80000000-0000-0000-0000-000000000007';
begin
  insert into fiscal_years values(fy,'FY25','2024-06-01','2025-05-31');
  insert into contracts values(contract,project,'active');
  insert into purchases(id,invoice_tracking_enabled,request_type,status,fiscal_year_id,organization_id,project_id,banner_account_code_id,posted_date,posted_amount)
    values(purchase,false,'contract_payment','posted',fy,org,project,acct,'2024-11-28',5000);
  insert into contract_installments(id,contract_id,purchase_id,status,installment_amount,payment_channel)
    values(installment,contract,purchase,'check_paid',5000,'payroll');
  insert into v_institutional_monthly_budget_availability values
    (fy,org,acct,'2024-10-01',october,5,1500,0,0,0,0),
    (fy,org,acct,'2024-11-01',november,6,1000,0,0,0,0),
    (fy,org,acct,'2024-12-01',december,7,4000,0,0,0,0);
  update contract_installments set payroll_banner_hold_on='2024-11-28' where id=installment;
  if (select posted_amount from purchases where id=purchase) <> 0 or (select encumbered_amount from purchases where id=purchase) <> 0
    or (select payroll_banner_hold_amount from purchases where id=purchase) <> 5000 then raise exception 'Wrong purchase hold classification'; end if;
  if (select sum(payroll_hold_amount) from v_monthly_variance_budget where fiscal_year_id=fy) <> 5000 or
    (select sum(payroll_source_reserve) from v_monthly_variance_budget where fiscal_year_id=fy) <> 5000 then raise exception 'Funds were not protected across months'; end if;
  if (select array_agg(projected_available_amount order by month_start) from v_monthly_variance_budget where fiscal_year_id=fy)
    is distinct from array[0,0,1500]::numeric[] then raise exception 'Incorrect funding capacity after reserve'; end if;
  if (select posted_actual_amount from v_monthly_variance_budget where budget_plan_month_id=november) <> 0 or
    (select official_available_amount from v_monthly_variance_budget where budget_plan_month_id=november) <> 1000 then raise exception 'Hold affected the posted shortage'; end if;
  begin
    update contract_installments set payroll_banner_hold_on=null where id=installment;
    raise exception 'Allowed releasing without Banner';
  exception when raise_exception then if sqlerrm not like '%release the payroll hold%' then raise; end if; end;
  perform set_config('test.allow_hiring','yes',true);
  perform record_hiring_banner_installment_with_evidence(installment,fy,org,acct,
    '[{"document":"PAYROLL","transaction_date":"2024-12-12","posting_date":"2024-12-12","amount":5000}]');
  if (select payroll_banner_hold_on from contract_installments where id=installment) is not null or
    (select payroll_banner_hold_amount from purchases where id=purchase) <> 0 or
    (select posted_actual_amount from v_monthly_variance_budget where budget_plan_month_id=december) <> 5000 then
    raise exception 'Banner actual did not replace the hold';
  end if;
end $$;
