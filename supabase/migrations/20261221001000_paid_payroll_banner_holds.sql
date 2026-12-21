begin;

alter table app_theatre_budget.contract_installments add column payroll_banner_hold_on date,
  add constraint held_payroll_installment_state check (payroll_banner_hold_on is null or
    (payment_channel='payroll' and status='check_paid' and banner_posted_on is null));
alter table app_theatre_budget.purchases add column payroll_banner_hold_on date,
  add column payroll_banner_hold_amount numeric(12,2) not null default 0;

create function app_theatre_budget.sync_paid_payroll_banner_hold() returns trigger
language plpgsql security invoker set search_path = pg_catalog, app_theatre_budget as $$
declare
  v_purchase record;
begin
  if new.payroll_banner_hold_on is not distinct from old.payroll_banner_hold_on then return new; end if;
  if new.payroll_banner_hold_on is null then
    if new.banner_posted_on is null and not exists (select 1 from hiring_banner_installment_history h where h.installment_id=new.id) then
      raise exception 'Match this paycheck to a Banner posting to release the payroll hold.';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('monthly-variance:' || p.fiscal_year_id::text,0)) from purchases p where p.id=new.purchase_id;
    update purchases set payroll_banner_hold_on=null,payroll_banner_hold_amount=0 where id=new.purchase_id;
    if not found then raise exception 'Could not release the linked payroll hold.'; end if;
    return new;
  end if;
  if new.payment_channel <> 'payroll' or new.status <> 'check_paid' or old.status='cancelled' or new.banner_posted_on is not null
    or new.installment_amount <= 0 or exists (select 1 from hiring_banner_installment_history h where h.installment_id=new.id) then
    raise exception 'Only a paid, unmatched paycheck can be placed on hold.';
  end if;
  select p.status,p.fiscal_year_id,fy.start_date,fy.end_date into v_purchase from purchases p join fiscal_years fy on fy.id=p.fiscal_year_id
  where p.id=new.purchase_id and p.request_type='contract_payment' and p.organization_id is not null and p.banner_account_code_id is not null for update of p;
  if not found or v_purchase.start_date is null or v_purchase.end_date is null
    or new.payroll_banner_hold_on not between v_purchase.start_date and v_purchase.end_date
    or new.payroll_banner_hold_on > (now() at time zone 'America/New_York')::date then
    raise exception 'The payroll paid date must be in the linked budget’s fiscal year and cannot be in the future.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('monthly-variance:' || v_purchase.fiscal_year_id::text,0));
  update purchases set status='requested',procurement_status='requested',requested_amount=0,encumbered_amount=0,
    pending_cc_amount=0,posted_amount=0,posted_date=null,payroll_banner_hold_on=new.payroll_banner_hold_on,
    payroll_banner_hold_amount=new.installment_amount where id=new.purchase_id;
  if not found then raise exception 'Could not update the linked payroll budget record.'; end if;
  insert into purchase_events(purchase_id,from_status,to_status,estimated_amount_snapshot,requested_amount_snapshot,
    encumbered_amount_snapshot,pending_cc_amount_snapshot,posted_amount_snapshot,changed_by_user_id,note)
  values(new.purchase_id,v_purchase.status,'requested',new.installment_amount,0,0,0,0,auth.uid(),'Paid through payroll; held pending Banner posting');
  return new;
end;
$$;
create trigger sync_paid_payroll_banner_hold before update of payroll_banner_hold_on on app_theatre_budget.contract_installments
for each row execute function app_theatre_budget.sync_paid_payroll_banner_hold();

create function app_theatre_budget.release_payroll_hold_after_history() returns trigger
language plpgsql security invoker set search_path = pg_catalog, app_theatre_budget as $$
begin
  update contract_installments set payroll_banner_hold_on=null where id=new.installment_id and payroll_banner_hold_on is not null;
  return new;
end;
$$;
create trigger release_payroll_hold_after_history after insert on app_theatre_budget.hiring_banner_installment_history
for each row execute function app_theatre_budget.release_payroll_hold_after_history();

create or replace view app_theatre_budget.v_monthly_variance_budget with (security_invoker=true) as
with financial as (
  select f.*,p.invoice_tracking_enabled,p.posted_date,p.paid_on
  from app_theatre_budget.v_purchase_allocation_financials f join app_theatre_budget.purchases p on p.id=f.purchase_id
  where f.organization_id is not null and f.account_code_id is not null
    and (f.posted_amount<>0 or f.encumbered_amount<>0 or (p.invoice_tracking_enabled and f.status<>'cancelled'))
), activity as (
  select f.fiscal_year_id,f.organization_id,f.account_code_id,date_trunc('month',t.transaction_date)::date as month_start,t.amount as posted_actual,0::numeric as open_enc,0::numeric as payroll_hold
  from financial f join app_theatre_budget.purchase_invoice_transactions t on t.purchase_allocation_id=f.purchase_allocation_id
  where f.invoice_tracking_enabled and f.status<>'cancelled' and t.voided_at is null
  union all
  select f.fiscal_year_id,f.organization_id,f.account_code_id,date_trunc('month',coalesce(f.posted_date,f.paid_on,f.plan_date))::date,f.posted_amount,0::numeric,0::numeric
  from financial f where not f.invoice_tracking_enabled and f.posted_amount<>0
    and not exists (select 1 from app_theatre_budget.hiring_banner_installment_history h where h.purchase_id=f.purchase_id)
  union all
  select h.fiscal_year_id,h.organization_id,h.account_code_id,date_trunc('month',h.posting_date)::date,h.amount,0::numeric,0::numeric
  from app_theatre_budget.hiring_banner_installment_history h
  union all
  select fiscal_year_id,organization_id,account_code_id,date_trunc('month',plan_date)::date,0::numeric,encumbered_amount,0::numeric
  from financial where encumbered_amount<>0
  union all
  select p.fiscal_year_id,p.organization_id,p.banner_account_code_id,date_trunc('month',p.payroll_banner_hold_on)::date,0::numeric,0::numeric,p.payroll_banner_hold_amount
  from app_theatre_budget.purchases p where p.payroll_banner_hold_on is not null and p.payroll_banner_hold_amount>0
), monthly as (
  select fiscal_year_id,organization_id,account_code_id,month_start,sum(posted_actual)::numeric(12,2) as posted_actual,
    sum(open_enc)::numeric(12,2) as open_enc,sum(payroll_hold)::numeric(12,2) as payroll_hold
  from activity group by 1,2,3,4
), base as (
  select coalesce(b.fiscal_year_id,m.fiscal_year_id) as fiscal_year_id,fy.name as fiscal_year_name,
    o.id as organization_id,o.org_code,o.name as organization_name,
    ac.id as account_code_id,ac.code as account_code,ac.category as account_category,ac.name as account_name,
    b.budget_plan_month_id,coalesce(b.month_start,m.month_start) as month_start,b.fiscal_month_index,ac.is_revenue,
    coalesce(b.monthly_allocation,0)::numeric(12,2) as monthly_allocation,n.adjusted_budget::numeric(12,2) as adjusted_budget,
    n.posted_actual::numeric(12,2) as posted_actual_amount,coalesce(m.open_enc,0)::numeric(12,2) as open_enc_amount,n.pending_net::numeric(12,2) as pending_net_amount,
    (case when ac.is_revenue then 0 else n.adjusted_budget-n.posted_actual end)::numeric(12,2) as official_available_amount,
    (case when ac.is_revenue then 0 else n.adjusted_budget+n.pending_net-n.posted_actual end)::numeric(12,2) as projected_before_hold,
    coalesce(m.payroll_hold,0)::numeric(12,2) as payroll_hold_amount
  from app_theatre_budget.v_institutional_monthly_budget_availability b full join monthly m using(fiscal_year_id,organization_id,account_code_id,month_start)
  join app_theatre_budget.fiscal_years fy on fy.id=coalesce(b.fiscal_year_id,m.fiscal_year_id)
  join app_theatre_budget.organizations o on o.id=coalesce(b.organization_id,m.organization_id)
  join app_theatre_budget.account_codes ac on ac.id=coalesce(b.account_code_id,m.account_code_id)
  cross join lateral (
    select coalesce(b.monthly_allocation,0)+coalesce(b.approved_incoming_variance_amount,0)-coalesce(b.approved_outgoing_variance_amount,0) as adjusted_budget,
      coalesce(m.posted_actual,0) as posted_actual,
      coalesce(b.projected_incoming_variance_amount,0)-coalesce(b.approved_incoming_variance_amount,0)
        -coalesce(b.projected_outgoing_variance_amount,0)+coalesce(b.approved_outgoing_variance_amount,0) as pending_net
  ) n where coalesce(b.month_start,m.month_start) between date_trunc('month',fy.start_date)::date and fy.end_date
), source_months as (
  select base.*,case when budget_plan_month_id is not null and official_available_amount>0 then greatest(projected_before_hold,0) else 0 end as capacity
  from base
), reserves as (
  select source_months.*,
    least(capacity,greatest(0,sum(payroll_hold_amount) over (partition by fiscal_year_id,organization_id,account_code_id) - coalesce(sum(capacity) over (
      partition by fiscal_year_id,organization_id,account_code_id order by (payroll_hold_amount>0) desc,month_start,budget_plan_month_id
      rows between unbounded preceding and 1 preceding),0)))::numeric(12,2) as payroll_source_reserve
  from source_months
)
select fiscal_year_id,fiscal_year_name,organization_id,org_code,organization_name,account_code_id,account_code,account_category,account_name,
  budget_plan_month_id,month_start,fiscal_month_index,is_revenue,monthly_allocation,adjusted_budget,posted_actual_amount,open_enc_amount,
  pending_net_amount,official_available_amount,(projected_before_hold-payroll_source_reserve)::numeric(12,2) as projected_available_amount,
  payroll_hold_amount,payroll_source_reserve
from reserves;

notify pgrst,'reload schema';
commit;
