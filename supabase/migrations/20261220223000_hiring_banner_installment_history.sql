begin;

create table app_theatre_budget.hiring_banner_installment_history (
  installment_id uuid not null references app_theatre_budget.contract_installments(id) on delete restrict,
  purchase_id uuid not null references app_theatre_budget.purchases(id) on delete restrict,
  fiscal_year_id uuid not null,
  organization_id uuid not null,
  account_code_id uuid not null,
  posting_kind text not null check (posting_kind in ('payment','original','credit','reissue')),
  posting_date date not null,
  document_number text not null check (length(document_number) between 1 and 120),
  amount numeric(12,2) not null check (amount <> 0),
  recorded_by uuid not null default auth.uid(),
  recorded_at timestamptz not null default now(),
  primary key (installment_id, posting_kind),
  unique (fiscal_year_id, organization_id, account_code_id, document_number, posting_date, amount)
);
create index hiring_banner_history_purchase on app_theatre_budget.hiring_banner_installment_history(purchase_id);
alter table app_theatre_budget.hiring_banner_installment_history enable row level security;
create policy hiring_banner_history_read on app_theatre_budget.hiring_banner_installment_history for select to authenticated
  using (exists (select 1 from app_theatre_budget.purchases p where p.id = purchase_id));
revoke all on app_theatre_budget.hiring_banner_installment_history from public, anon, authenticated;
grant select on app_theatre_budget.hiring_banner_installment_history to authenticated;

-- The only writer. Explicitly apply the purchase's financial scope, then record
-- posted history without touching the contract or a terminated installment.
create function app_theatre_budget.record_hiring_banner_installment_history(
  p_installment_id uuid, p_fiscal_year_id uuid, p_organization_id uuid, p_account_code_id uuid, p_lines jsonb
) returns void language plpgsql security definer set search_path = pg_catalog, app_theatre_budget as $$
declare
  v_actor uuid := auth.uid();
  v_current record;
  v_row record;
  v_count integer;
  v_positive integer;
  v_net numeric;
  v_last date;
  v_first date;
  v_credit date;
  v_legacy_date date;
  v_legacy_doc text;
begin
  if v_actor is null or jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not in (1,3) then
    raise exception 'Select a payment or exactly three check, credit, and reissue lines.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('hiring-banner:' || p_fiscal_year_id::text || ':' || p_organization_id::text || ':' || p_account_code_id::text,0));
  select i.id, i.purchase_id, i.status as installment_status, i.installment_amount, i.banner_posted_on, i.banner_document_number,
    p.status as purchase_status, p.fiscal_year_id, p.organization_id, p.project_id, p.production_category_id, p.banner_account_code_id,
    p.invoice_tracking_enabled, c.engagement_status, fy.start_date, fy.end_date
    into v_current from contract_installments i join contracts c on c.id=i.contract_id join purchases p on p.id=i.purchase_id
    join fiscal_years fy on fy.id=p.fiscal_year_id
    where i.id=p_installment_id and p.request_type='contract_payment' and c.project_id=p.project_id for update of i,p;
  if not found or v_current.fiscal_year_id is distinct from p_fiscal_year_id or v_current.organization_id is distinct from p_organization_id
    or v_current.banner_account_code_id is distinct from p_account_code_id or v_current.invoice_tracking_enabled
    or not coalesce(can_access_financial_scope(v_current.fiscal_year_id,v_current.organization_id,v_current.project_id,v_current.production_category_id,
      array['admin','project_manager']::app_role[]),false) then
    raise exception 'This hiring payment is outside the selected scope or cannot be reconciled.';
  end if;
  if v_current.installment_status='cancelled' and v_current.engagement_status is distinct from 'terminated' then
    raise exception 'Canceled installments on an active hire are not eligible.';
  end if;
  if exists (select 1 from hiring_banner_installment_history where purchase_id=v_current.purchase_id and installment_id<>p_installment_id) then
    raise exception 'The linked budget entry already has history for a different installment.';
  end if;
  if exists (select 1 from hiring_banner_installment_history where installment_id=p_installment_id and posting_kind <> 'payment') then
    raise exception 'This installment already has a recorded reissue history.';
  end if;
  select posting_date, document_number into v_legacy_date,v_legacy_doc from hiring_banner_installment_history where installment_id=p_installment_id;
  v_legacy_date := coalesce(v_legacy_date,v_current.banner_posted_on);
  v_legacy_doc := coalesce(v_legacy_doc,v_current.banner_document_number);

  select count(*), count(*) filter (where amount>0), sum(amount), min(posting_date) filter (where amount>0),
    max(posting_date) filter (where amount>0), min(posting_date) filter (where amount<0)
    into v_count,v_positive,v_net,v_first,v_last,v_credit
  from jsonb_to_recordset(p_lines) as t(document text,posting_date date,amount numeric);
  if exists (select 1 from jsonb_to_recordset(p_lines) as t(document text,posting_date date,amount numeric)
    where document is null or length(btrim(document)) not between 1 and 120 or amount is null or round(amount,2)<>amount
      or abs(amount)<>v_current.installment_amount or posting_date is null or v_current.start_date is null or v_current.end_date is null
      or posting_date not between v_current.start_date and v_current.end_date or posting_date>(now() at time zone 'America/New_York')::date)
    or v_net is distinct from v_current.installment_amount or v_net<=0
    or (v_count=3 and (v_positive<>2 or v_credit not between v_first and v_last)) then
    raise exception 'The Banner dates, amounts, or check–credit–reissue sequence do not match this installment.';
  end if;
  if v_legacy_date is not null and (v_count<>3 or not exists (select 1 from jsonb_to_recordset(p_lines) as t(document text,posting_date date,amount numeric)
    where posting_date=v_legacy_date and amount>0 and (v_legacy_doc is null or upper(btrim(document))=upper(btrim(v_legacy_doc))))) then
    raise exception 'Include the installment’s previously matched positive Banner line when extending it to a reissue.';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_lines) as t(document text,posting_date date,amount numeric)
    join contract_installments i on upper(btrim(i.banner_document_number))=upper(btrim(t.document)) and i.banner_posted_on=t.posting_date and i.installment_amount=t.amount
    join purchases p on p.id=i.purchase_id where i.id<>p_installment_id and p.fiscal_year_id=p_fiscal_year_id and p.organization_id=p_organization_id and p.banner_account_code_id=p_account_code_id)
  or exists (select 1 from jsonb_to_recordset(p_lines) as t(document text,posting_date date,amount numeric)
    join contract_union_contributions i on upper(btrim(i.banner_document_number))=upper(btrim(t.document)) and i.banner_posted_on=t.posting_date and i.amount=t.amount
    join purchases p on p.id=i.purchase_id where p.fiscal_year_id=p_fiscal_year_id and p.organization_id=p_organization_id and p.banner_account_code_id=p_account_code_id) then
    raise exception 'One of these Banner lines is already matched to another hiring payment.';
  end if;

  if v_current.engagement_status is distinct from 'terminated' then
    update contract_installments set status='check_paid', check_paid_on=coalesce(check_paid_on,current_date),
      automation_status='not_ready', automation_ready_at=null, automation_ready_by_user_id=null where id=p_installment_id;
  end if;
  delete from hiring_banner_installment_history where installment_id=p_installment_id and posting_kind='payment';
  for v_row in select upper(btrim(t.document)) as document, t.posting_date,t.amount,
    row_number() over (partition by (t.amount>0) order by t.posting_date,t.ordinality) as pos
    from rows from (jsonb_to_recordset(p_lines) as (document text,posting_date date,amount numeric)) with ordinality as t
  loop
    insert into hiring_banner_installment_history(installment_id,purchase_id,fiscal_year_id,organization_id,account_code_id,posting_kind,posting_date,document_number,amount,recorded_by)
    values(p_installment_id,v_current.purchase_id,p_fiscal_year_id,p_organization_id,p_account_code_id,
      case when v_count=1 then 'payment' when v_row.amount<0 then 'credit' when v_row.pos=1 then 'original' else 'reissue' end,
      v_row.posting_date,v_row.document,v_row.amount,v_actor);
  end loop;
  update purchases set status='posted',procurement_status='paid',requested_amount=0,encumbered_amount=0,pending_cc_amount=0,
    posted_amount=v_net,posted_date=v_last where id=v_current.purchase_id;
  insert into purchase_events(purchase_id,from_status,to_status,estimated_amount_snapshot,requested_amount_snapshot,
    encumbered_amount_snapshot,pending_cc_amount_snapshot,posted_amount_snapshot,changed_by_user_id,note)
  values(v_current.purchase_id,v_current.purchase_status,'posted',v_current.installment_amount,0,0,0,v_net,v_actor,
    case when v_count=3 then 'Matched Banner check, credit, and reissue to one installment' else 'Matched Banner payment to installment' end);
end;
$$;
revoke all on function app_theatre_budget.record_hiring_banner_installment_history(uuid,uuid,uuid,uuid,jsonb) from public, anon;
grant execute on function app_theatre_budget.record_hiring_banner_installment_history(uuid,uuid,uuid,uuid,jsonb) to authenticated;

-- Prevent the legacy single-posting form from replacing recorded history.
create function app_theatre_budget.protect_hiring_banner_history() returns trigger
language plpgsql security invoker set search_path = pg_catalog, app_theatre_budget as $$
begin
  if (new.status is distinct from old.status or new.installment_amount is distinct from old.installment_amount
      or new.purchase_id is distinct from old.purchase_id or new.banner_posted_on is distinct from old.banner_posted_on
      or new.banner_document_number is distinct from old.banner_document_number)
    and exists (select 1 from hiring_banner_installment_history h where h.installment_id=old.id) then
    raise exception 'This installment has Banner posting history. Review it in Banner YTD reconciliation.';
  end if;
  return new;
end;
$$;
create trigger protect_hiring_banner_history before update on app_theatre_budget.contract_installments
for each row execute function app_theatre_budget.protect_hiring_banner_history();

create or replace view app_theatre_budget.v_monthly_variance_budget with (security_invoker=true) as
with financial as (
  select f.*,p.invoice_tracking_enabled,p.posted_date,p.paid_on
  from app_theatre_budget.v_purchase_allocation_financials f join app_theatre_budget.purchases p on p.id=f.purchase_id
  where f.organization_id is not null and f.account_code_id is not null
    and (f.posted_amount<>0 or f.encumbered_amount<>0 or (p.invoice_tracking_enabled and f.status<>'cancelled'))
), activity as (
  select f.fiscal_year_id,f.organization_id,f.account_code_id,date_trunc('month',t.transaction_date)::date as month_start,t.amount as posted_actual,0::numeric as open_enc
  from financial f join app_theatre_budget.purchase_invoice_transactions t on t.purchase_allocation_id=f.purchase_allocation_id
  where f.invoice_tracking_enabled and f.status<>'cancelled' and t.voided_at is null
  union all
  select f.fiscal_year_id,f.organization_id,f.account_code_id,date_trunc('month',coalesce(f.posted_date,f.paid_on,f.plan_date))::date,f.posted_amount,0::numeric
  from financial f where not f.invoice_tracking_enabled and f.posted_amount<>0
    and not exists (select 1 from app_theatre_budget.hiring_banner_installment_history h where h.purchase_id=f.purchase_id)
  union all
  select h.fiscal_year_id,h.organization_id,h.account_code_id,date_trunc('month',h.posting_date)::date,h.amount,0::numeric
  from app_theatre_budget.hiring_banner_installment_history h
  union all
  select fiscal_year_id,organization_id,account_code_id,date_trunc('month',plan_date)::date,0::numeric,encumbered_amount
  from financial where encumbered_amount<>0
), monthly as (
  select fiscal_year_id,organization_id,account_code_id,month_start,sum(posted_actual)::numeric(12,2) as posted_actual,sum(open_enc)::numeric(12,2) as open_enc
  from activity group by 1,2,3,4
)
select coalesce(b.fiscal_year_id,m.fiscal_year_id) as fiscal_year_id,fy.name as fiscal_year_name,
  o.id as organization_id,o.org_code,o.name as organization_name,
  ac.id as account_code_id,ac.code as account_code,ac.category as account_category,ac.name as account_name,
  b.budget_plan_month_id,coalesce(b.month_start,m.month_start) as month_start,b.fiscal_month_index,ac.is_revenue,
  coalesce(b.monthly_allocation,0)::numeric(12,2) as monthly_allocation,n.adjusted_budget::numeric(12,2) as adjusted_budget,
  n.posted_actual::numeric(12,2) as posted_actual_amount,coalesce(m.open_enc,0)::numeric(12,2) as open_enc_amount,n.pending_net::numeric(12,2) as pending_net_amount,
  (case when ac.is_revenue then 0 else n.adjusted_budget-n.posted_actual end)::numeric(12,2) as official_available_amount,
  (case when ac.is_revenue then 0 else n.adjusted_budget+n.pending_net-n.posted_actual end)::numeric(12,2) as projected_available_amount
from app_theatre_budget.v_institutional_monthly_budget_availability b full join monthly m using(fiscal_year_id,organization_id,account_code_id,month_start)
join app_theatre_budget.fiscal_years fy on fy.id=coalesce(b.fiscal_year_id,m.fiscal_year_id)
join app_theatre_budget.organizations o on o.id=coalesce(b.organization_id,m.organization_id)
join app_theatre_budget.account_codes ac on ac.id=coalesce(b.account_code_id,m.account_code_id)
cross join lateral (
  select coalesce(b.monthly_allocation,0)+coalesce(b.approved_incoming_variance_amount,0)-coalesce(b.approved_outgoing_variance_amount,0) as adjusted_budget,
    coalesce(m.posted_actual,0) as posted_actual,
    coalesce(b.projected_incoming_variance_amount,0)-coalesce(b.approved_incoming_variance_amount,0)
      -coalesce(b.projected_outgoing_variance_amount,0)+coalesce(b.approved_outgoing_variance_amount,0) as pending_net
) n where coalesce(b.month_start,m.month_start) between date_trunc('month',fy.start_date)::date and fy.end_date;

notify pgrst,'reload schema';
commit;
