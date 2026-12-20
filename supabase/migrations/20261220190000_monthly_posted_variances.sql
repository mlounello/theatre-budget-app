begin;

-- Keep procurement availability unchanged. This view serves the separate
-- monthly transfer/reconciliation workflow, which only covers posted actuals.
create view app_theatre_budget.v_monthly_variance_budget
with (security_invoker = true) as
with financial as (
  select f.*, p.invoice_tracking_enabled, p.posted_date, p.paid_on
  from app_theatre_budget.v_purchase_allocation_financials f
  join app_theatre_budget.purchases p on p.id = f.purchase_id
  where f.organization_id is not null and f.account_code_id is not null
    and (f.posted_amount <> 0 or f.encumbered_amount <> 0 or
      (p.invoice_tracking_enabled and f.status <> 'cancelled'))
), activity as (
  select f.fiscal_year_id, f.organization_id, f.account_code_id,
    date_trunc('month', t.transaction_date)::date as month_start,
    t.amount as posted_actual, 0::numeric as open_enc
  from financial f
  join app_theatre_budget.purchase_invoice_transactions t on t.purchase_allocation_id = f.purchase_allocation_id
  where f.invoice_tracking_enabled and f.status <> 'cancelled' and t.voided_at is null
  union all
  select fiscal_year_id, organization_id, account_code_id,
    date_trunc('month', coalesce(posted_date, paid_on, plan_date))::date,
    posted_amount, 0::numeric
  from financial where not invoice_tracking_enabled and posted_amount <> 0
  union all
  select fiscal_year_id, organization_id, account_code_id, date_trunc('month', plan_date)::date,
    0::numeric, encumbered_amount
  from financial where encumbered_amount <> 0
), monthly as (
  select fiscal_year_id, organization_id, account_code_id, month_start,
    sum(posted_actual)::numeric(12,2) as posted_actual, sum(open_enc)::numeric(12,2) as open_enc
  from activity group by 1, 2, 3, 4
)
select coalesce(b.fiscal_year_id, m.fiscal_year_id) as fiscal_year_id, fy.name as fiscal_year_name,
  o.id as organization_id, o.org_code, o.name as organization_name,
  ac.id as account_code_id, ac.code as account_code, ac.category as account_category, ac.name as account_name,
  b.budget_plan_month_id, coalesce(b.month_start, m.month_start) as month_start,
  b.fiscal_month_index, ac.is_revenue,
  coalesce(b.monthly_allocation, 0)::numeric(12,2) as monthly_allocation,
  n.adjusted_budget::numeric(12,2) as adjusted_budget,
  n.posted_actual::numeric(12,2) as posted_actual_amount,
  coalesce(m.open_enc, 0)::numeric(12,2) as open_enc_amount,
  n.pending_net::numeric(12,2) as pending_net_amount,
  (case when ac.is_revenue then 0 else n.adjusted_budget - n.posted_actual end)::numeric(12,2) as official_available_amount,
  (case when ac.is_revenue then 0 else n.adjusted_budget + n.pending_net - n.posted_actual end)::numeric(12,2) as projected_available_amount
from app_theatre_budget.v_institutional_monthly_budget_availability b
full join monthly m using (fiscal_year_id, organization_id, account_code_id, month_start)
join app_theatre_budget.fiscal_years fy on fy.id = coalesce(b.fiscal_year_id,m.fiscal_year_id)
join app_theatre_budget.organizations o on o.id = coalesce(b.organization_id,m.organization_id)
join app_theatre_budget.account_codes ac on ac.id = coalesce(b.account_code_id,m.account_code_id)
cross join lateral (
  select coalesce(b.monthly_allocation,0) + coalesce(b.approved_incoming_variance_amount,0) - coalesce(b.approved_outgoing_variance_amount,0) as adjusted_budget,
    coalesce(m.posted_actual,0) as posted_actual,
    coalesce(b.projected_incoming_variance_amount,0) - coalesce(b.approved_incoming_variance_amount,0)
      - coalesce(b.projected_outgoing_variance_amount,0) + coalesce(b.approved_outgoing_variance_amount,0) as pending_net
) n
where coalesce(b.month_start,m.month_start) between date_trunc('month',fy.start_date)::date and fy.end_date;

grant select on app_theatre_budget.v_monthly_variance_budget to authenticated;

-- Create the header, its targets, and the audit event together; serialize
-- creation per fiscal year so simultaneous requests cannot claim a target twice.
create function app_theatre_budget.create_monthly_variance(p_bucket_ids uuid[])
returns uuid
language plpgsql security invoker
set search_path = pg_catalog, app_theatre_budget
as $$
declare
  v_count integer;
  v_year uuid;
  v_id uuid;
  v_total numeric;
  v_actor uuid := auth.uid();
begin
  select count(distinct id) into v_count from unnest(p_bucket_ids) as selected(id);
  if v_actor is null or v_count not between 1 and 100 then
    raise exception 'Select between 1 and 100 monthly shortages.';
  end if;
  select fiscal_year_id into strict v_year
  from app_theatre_budget.budget_plans p join app_theatre_budget.budget_plan_months m on m.budget_plan_id = p.id
  where m.id = any(p_bucket_ids) group by fiscal_year_id;
  perform pg_advisory_xact_lock(hashtextextended('monthly-variance:' || v_year::text,0));

  if exists (
    select 1 from app_theatre_budget.variance_requests r
    where r.status in ('draft','ready_for_review','submitted')
      and (r.triggering_purchase_id is null or r.status <> 'draft'
        or exists (select 1 from app_theatre_budget.variance_request_lines l where l.variance_request_id = r.id))
      and (r.target_budget_plan_month_id = any(p_bucket_ids)
        or exists (select 1 from app_theatre_budget.variance_request_targets t
          where t.variance_request_id = r.id and t.budget_plan_month_id = any(p_bucket_ids)))
  ) then
    raise exception 'A selected month already has an active variance. Review the existing request first.';
  end if;

  if (select count(*) from app_theatre_budget.v_monthly_variance_budget b
      where b.budget_plan_month_id = any(p_bucket_ids) and not b.is_revenue and b.official_available_amount < 0) <> v_count then
    raise exception 'At least one selected month no longer has a posted expense shortage. Refresh and review the worklist.';
  end if;
  select sum(-b.official_available_amount) into v_total from app_theatre_budget.v_monthly_variance_budget b
    where b.budget_plan_month_id = any(p_bucket_ids);
  insert into app_theatre_budget.variance_requests
    (fiscal_year_id,target_budget_plan_month_id,status,reason,total_transfer_amount,created_by_user_id)
  values (v_year, case when v_count = 1 then p_bucket_ids[1] end,'draft',
    'Posted expense shortages across ' || v_count || ' monthly bucket(s).',v_total,v_actor)
  returning id into v_id;
  insert into app_theatre_budget.variance_request_targets
    (variance_request_id,budget_plan_month_id,organization_id,account_code_id,month_start,shortage_amount)
  select v_id,b.budget_plan_month_id,b.organization_id,b.account_code_id,b.month_start,-b.official_available_amount
  from app_theatre_budget.v_monthly_variance_budget b where b.budget_plan_month_id = any(p_bucket_ids);
  insert into app_theatre_budget.variance_events (variance_request_id,from_status,to_status,changed_by_user_id,note)
  values (v_id,null,'draft',v_actor,'Created from posted monthly expense shortages');
  return v_id;
exception when no_data_found or too_many_rows then
  raise exception 'Select budget months from one accessible fiscal year.';
end;
$$;
revoke all on function app_theatre_budget.create_monthly_variance(uuid[]) from public;
grant execute on function app_theatre_budget.create_monthly_variance(uuid[]) to authenticated;
notify pgrst, 'reload schema';
commit;
