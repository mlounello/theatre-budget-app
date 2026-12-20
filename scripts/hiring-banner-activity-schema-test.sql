\set ON_ERROR_STOP on
-- Disposable PostgreSQL only; all entries below are fictional test evidence.
\ir hiring-banner-history-schema-test.sql
\ir ../supabase/migrations/20261220230000_hiring_banner_activity_date_evidence.sql

do $$ declare
  fy constant uuid := '10000000-0000-0000-0000-000000000001';
  org constant uuid := '20000000-0000-0000-0000-000000000000';
  acct constant uuid := '30000000-0000-0000-0000-000000000000';
  purchase constant uuid := '70000000-0000-0000-0000-000000000001';
  contract constant uuid := '70000000-0000-0000-0000-000000000002';
  project constant uuid := '70000000-0000-0000-0000-000000000003';
  installment constant uuid := '70000000-0000-0000-0000-000000000004';
  evidence constant jsonb := '[{"document":"CHECK","transaction_date":"2025-11-10","activity_date":"2025-11-10","posting_date":"2025-11-10","amount":3000},{"document":"CREDIT","transaction_date":"2025-12-03","activity_date":"2025-12-03","posting_date":"2025-12-03","amount":-3000},{"document":"CHECK","transaction_date":"2025-11-10","activity_date":"2025-12-03","posting_date":"2025-12-03","amount":3000}]';
begin
  insert into contracts values(contract,project,'active');
  insert into purchases(id,invoice_tracking_enabled,request_type,status,fiscal_year_id,organization_id,project_id,banner_account_code_id)
    values(purchase,false,'contract_payment','requested',fy,org,project,acct);
  insert into contract_installments(id,contract_id,purchase_id,status,installment_amount) values(installment,contract,purchase,'planned',3000);
  perform set_config('test.allow_hiring','yes',true);
  begin
    perform record_hiring_banner_installment_with_evidence(installment,fy,org,acct,jsonb_build_array(evidence->2));
    raise exception 'Allowed single-line override';
  exception when raise_exception then if sqlerrm not like '%requires the original and reissued check%' then raise; end if; end;
  begin
    perform record_hiring_banner_installment_with_evidence(installment,fy,org,acct,jsonb_set(evidence,'{2,activity_date}','"2025-12-04"'));
    raise exception 'Allowed non-matching activity date';
  exception when raise_exception then if sqlerrm not like '%later activity date was verified%' then raise; end if; end;
  perform record_hiring_banner_installment_with_evidence(installment,fy,org,acct,evidence);
  if (select posted_amount from purchases where id=purchase)<>3000 or
    (select status from contract_installments where id=installment)<>'check_paid' or
    not exists (select 1 from hiring_banner_installment_history where installment_id=installment and posting_kind='reissue'
      and banner_transaction_date='2025-11-10' and banner_activity_date='2025-12-03' and posting_date='2025-12-03') then
    raise exception 'Wrong net payment, status, or audit dates';
  end if;
  if (select array_agg(posted_actual_amount order by month_start) from v_monthly_variance_budget
    where fiscal_year_id=fy and month_start in ('2025-11-01','2025-12-01')) is distinct from array[3000,0]::numeric[] then
    raise exception 'Wrong effective posting month';
  end if;
end $$;
