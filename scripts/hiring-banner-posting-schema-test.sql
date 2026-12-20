\set ON_ERROR_STOP on
-- Run against a disposable PostgreSQL instance only.
create schema app_theatre_budget;
create schema auth;
create function auth.uid() returns uuid language sql as $$select '00000000-0000-0000-0000-000000000008'::uuid$$;
set search_path = app_theatre_budget, public;
create table fiscal_years (id int primary key, start_date date, end_date date);
create table purchases (id int primary key, fiscal_year_id int, request_type text, status text, procurement_status text,
  requested_amount numeric, encumbered_amount numeric, pending_cc_amount numeric, posted_amount numeric, posted_date date);
create table contract_installments (id int primary key, purchase_id int, status text, payment_channel text, installment_amount numeric);
create table contract_union_contributions (id int primary key, purchase_id int, status text, amount numeric);
create table purchase_events (purchase_id int, from_status text, to_status text, estimated_amount_snapshot numeric,
  requested_amount_snapshot numeric, encumbered_amount_snapshot numeric, pending_cc_amount_snapshot numeric,
  posted_amount_snapshot numeric, changed_by_user_id uuid, note text);
insert into fiscal_years values (1,'2025-06-01','2026-05-31');
insert into purchases values
  (1,1,'contract_payment','encumbered','ordered',0,250,0,0,null),
  (2,1,'contract_payment','encumbered','ordered',0,100,0,0,null),
  (3,1,'contract_payment','posted','paid',0,0,0,80,'2025-12-04');
insert into contract_installments values (1,1,'check_request_submitted','payroll',250),(2,2,'check_request_submitted','check_request',100);
insert into contract_union_contributions values (3,3,'check_paid',80);
\ir ../supabase/migrations/20261220213000_hiring_banner_posting.sql
do $$ begin
  if (select encumbered_amount from purchases where id=1) <> 0 or (select encumbered_amount from purchases where id=2) <> 100 then
    raise exception 'Payroll ENC correction changed the wrong rows';
  end if;
  begin
    update contract_installments set status='check_paid', banner_posted_on='2025-05-31' where id=1;
    raise exception 'accepted wrong FY';
  exception when raise_exception then
    if sqlerrm not like '%not valid for this fiscal year%' then raise; end if;
  end;
  update contract_installments set status='check_paid', banner_posted_on='2025-11-07', banner_document_number='J001' where id=1;
  update contract_union_contributions set banner_posted_on='2025-11-14' where id=3;
  if (select posted_date from purchases where id=1) is distinct from date '2025-11-07'
    or (select posted_date from purchases where id=3) is distinct from date '2025-11-14'
    or (select posted_amount from purchases where id=1) <> 250 then raise exception 'Incorrect posted date or amount'; end if;
  update contract_installments set banner_posted_on='2025-11-07' where id=1;
  if (select count(*) from purchase_events) <> 2 then raise exception 'Duplicate posting event'; end if;
  begin
    update contract_installments set installment_amount=251 where id=1;
    raise exception 'accepted matched amount change';
  exception when raise_exception then
    if sqlerrm not like '%cannot be cleared%' then raise; end if;
  end;
end $$;
