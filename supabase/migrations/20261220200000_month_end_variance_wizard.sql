begin;

alter table app_theatre_budget.variance_request_targets add column if not exists narrative text;

create function app_theatre_budget.save_month_end_variance(
  p_id uuid, p_fiscal_year_id uuid, p_organization_id uuid, p_targets jsonb
)
returns uuid
language plpgsql security invoker
set search_path = pg_catalog, app_theatre_budget
as $$
declare
  v_actor uuid := auth.uid();
  v_ids uuid[];
  v_line_count integer;
  v_total numeric;
begin
  if v_actor is null or p_id is null or jsonb_typeof(p_targets) is distinct from 'array' then
    raise exception 'A signed-in user and a valid variance request are required.';
  end if;
  if jsonb_array_length(p_targets) not between 1 and 100 then
    raise exception 'Select between 1 and 100 targets.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('monthly-variance:' || p_fiscal_year_id::text,0));
  if exists (select 1 from variance_requests where id=p_id and created_by_user_id=v_actor
    and fiscal_year_id=p_fiscal_year_id and generated_file_url='/variance/' || p_id || '/workbook') then return p_id; end if;

  select array_agg(distinct t.id) into v_ids
  from jsonb_to_recordset(p_targets) t(id uuid);
  if array_position(v_ids,null::uuid) is not null or cardinality(v_ids) <> jsonb_array_length(p_targets) then
    raise exception 'Each monthly target must be selected once.';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_targets) t(id uuid, narrative text, adopted numeric, posted numeric, shortage numeric, sources jsonb)
    left join v_monthly_variance_budget b on b.budget_plan_month_id=t.id
    where b.fiscal_year_id is distinct from p_fiscal_year_id or b.organization_id is distinct from p_organization_id
      or b.is_revenue is distinct from false or b.monthly_allocation is distinct from t.adopted
      or b.posted_actual_amount is distinct from t.posted or -b.official_available_amount is distinct from t.shortage
      or t.shortage<=0 or length(btrim(coalesce(t.narrative,''))) not between 1 and 1000
      or jsonb_typeof(t.sources) is distinct from 'array'
  ) then raise exception 'A monthly balance changed or a target narrative is missing. Compare the report again before exporting.'; end if;
  if exists (
    select 1 from variance_requests r where r.status in ('draft','ready_for_review','submitted')
      and (r.triggering_purchase_id is null or r.status <> 'draft'
        or exists (select 1 from variance_request_lines l where l.variance_request_id=r.id))
      and (r.target_budget_plan_month_id = any(v_ids) or exists (select 1 from variance_request_targets t
        where t.variance_request_id=r.id and t.budget_plan_month_id=any(v_ids)))
  ) then raise exception 'A selected month already has an active variance. Review it in Variance Center.'; end if;

  if exists (
    select 1 from jsonb_to_recordset(p_targets) t(shortage numeric, sources jsonb)
    left join lateral (
      select sum(s.amount) as funded,count(*) as n,count(distinct s.id) as distinct_n,
        bool_or(s.id is null or s.amount is null or s.amount <= 0 or round(s.amount,2) <> s.amount or length(coalesce(s.note,''))>500) as invalid
      from jsonb_to_recordset(t.sources) s(id uuid,amount numeric,note text)
    ) f on true
    where f.funded is distinct from t.shortage or f.n<>f.distinct_n or f.n not between 1 and 20 or f.invalid
  ) then raise exception 'Each target must be funded exactly with distinct, valid source lines.'; end if;
  select count(*) into v_line_count from jsonb_to_recordset(p_targets) t(sources jsonb)
  cross join lateral jsonb_to_recordset(t.sources) s(id uuid);
  if v_line_count > 200 then raise exception 'Use at most 200 source lines per workbook.'; end if;
  if exists (
    select 1 from (
      select s.id,sum(s.amount) as amount from jsonb_to_recordset(p_targets) t(sources jsonb)
      cross join lateral jsonb_to_recordset(t.sources) s(id uuid,amount numeric) group by s.id
    ) f left join v_monthly_variance_budget b on b.budget_plan_month_id=f.id
    where f.id=any(v_ids) or b.fiscal_year_id is distinct from p_fiscal_year_id or b.is_revenue is distinct from false
      or b.official_available_amount <= 0 or f.amount > b.projected_available_amount
  ) then raise exception 'A source is no longer eligible or does not have enough after pending transfers.'; end if;

  select sum(t.shortage) into v_total from jsonb_to_recordset(p_targets) t(shortage numeric);
  insert into variance_requests (id,fiscal_year_id,target_budget_plan_month_id,status,reason,total_transfer_amount,generated_file_url,created_by_user_id)
  values(p_id,p_fiscal_year_id,case when cardinality(v_ids)=1 then v_ids[1] end,'draft',
    'Prepared in the Month-End Variance Wizard from matched Banner monthly balances.',v_total,'/variance/' || p_id || '/workbook',v_actor);
  insert into variance_request_targets(variance_request_id,budget_plan_month_id,organization_id,account_code_id,month_start,shortage_amount,narrative)
  select p_id,b.budget_plan_month_id,b.organization_id,b.account_code_id,b.month_start,t.shortage,btrim(t.narrative)
  from jsonb_to_recordset(p_targets) t(id uuid,shortage numeric,narrative text) join v_monthly_variance_budget b on b.budget_plan_month_id=t.id;
  insert into variance_request_lines(variance_request_id,from_budget_plan_month_id,to_budget_plan_month_id,from_organization_id,from_account_code_id,from_month_start,
    to_organization_id,to_account_code_id,to_month_start,transfer_amount,narrative,cross_org_override)
  select p_id,src.budget_plan_month_id,dst.budget_plan_month_id,src.organization_id,src.account_code_id,src.month_start,
    dst.organization_id,dst.account_code_id,dst.month_start,s.amount,nullif(btrim(s.note),''),src.organization_id<>dst.organization_id
  from jsonb_to_recordset(p_targets) t(id uuid,sources jsonb)
  join v_monthly_variance_budget dst on dst.budget_plan_month_id=t.id
  cross join lateral jsonb_to_recordset(t.sources) s(id uuid,amount numeric,note text)
  join v_monthly_variance_budget src on src.budget_plan_month_id=s.id;
  insert into variance_events(variance_request_id,from_status,to_status,changed_by_user_id,note)
  values(p_id,null,'draft',v_actor,'Matched Banner monthly balances; Finance workbook prepared, not sent');
  return p_id;
end;
$$;
revoke all on function app_theatre_budget.save_month_end_variance(uuid,uuid,uuid,jsonb) from public;
grant execute on function app_theatre_budget.save_month_end_variance(uuid,uuid,uuid,jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
