begin;

alter table app_theatre_budget.contract_installments
  add column banner_posted_on date,
  add column banner_document_number text;
alter table app_theatre_budget.contract_union_contributions
  add column banner_posted_on date,
  add column banner_document_number text;

-- The payment and its linked budget entry must post together. Invoker RLS
-- remains in force on the installment/fund, purchase and event records.
create function app_theatre_budget.sync_hiring_banner_posting() returns trigger
language plpgsql security invoker set search_path = pg_catalog, app_theatre_budget
as $$
declare
  v_amount numeric;
  v_old_amount numeric;
  v_purchase record;
  v_date_today date := (now() at time zone 'America/New_York')::date;
begin
  if tg_table_name = 'contract_installments' then
    v_old_amount := old.installment_amount;
    v_amount := new.installment_amount;
  else
    v_old_amount := old.amount;
    v_amount := new.amount;
  end if;
  if old.banner_posted_on is not null and (new.status <> 'check_paid' or new.banner_posted_on is null
      or new.purchase_id is distinct from old.purchase_id or v_amount is distinct from v_old_amount) then
    raise exception 'A Banner-matched payment cannot be cleared or have its amount changed.';
  end if;
  if new.banner_posted_on is null or (new.banner_posted_on is not distinct from old.banner_posted_on
      and new.banner_document_number is not distinct from old.banner_document_number) then return new; end if;

  select p.status, fy.start_date, fy.end_date into v_purchase
  from purchases p join fiscal_years fy on fy.id = p.fiscal_year_id
  where p.id = new.purchase_id and p.request_type = 'contract_payment' for update of p;
  if not found or v_purchase.start_date is null or v_purchase.end_date is null or new.status <> 'check_paid'
      or v_amount is null or v_amount <= 0 or new.banner_posted_on > v_date_today
      or new.banner_posted_on not between v_purchase.start_date and v_purchase.end_date then
    raise exception 'The linked hiring payment or Banner posting date is not valid for this fiscal year.';
  end if;

  update purchases set status = 'posted', procurement_status = 'paid', requested_amount = 0,
    encumbered_amount = 0, pending_cc_amount = 0, posted_amount = v_amount, posted_date = new.banner_posted_on
  where id = new.purchase_id;
  if not found then raise exception 'The linked hiring budget entry could not be updated.'; end if;

  insert into purchase_events(purchase_id, from_status, to_status, estimated_amount_snapshot,
    requested_amount_snapshot, encumbered_amount_snapshot, pending_cc_amount_snapshot, posted_amount_snapshot,
    changed_by_user_id, note)
  values (new.purchase_id, v_purchase.status, 'posted', v_amount, 0, 0, 0, v_amount, auth.uid(),
    'Matched Banner posting ' || new.banner_posted_on || coalesce(' · ' || new.banner_document_number, ''));
  return new;
end;
$$;
create trigger sync_hiring_installment_banner_posting before update on app_theatre_budget.contract_installments
for each row execute function app_theatre_budget.sync_hiring_banner_posting();
create trigger sync_hiring_union_banner_posting before update on app_theatre_budget.contract_union_contributions
for each row execute function app_theatre_budget.sync_hiring_banner_posting();

-- Older releases treated submission to Payroll like an AP check request.
-- Return only those still-unpaid direct-pay rows to forecast/requested.
update app_theatre_budget.purchases p
set status = 'requested', procurement_status = 'requested',
    requested_amount = i.installment_amount, encumbered_amount = 0
from app_theatre_budget.contract_installments i
where i.purchase_id = p.id and i.payment_channel = 'payroll'
  and i.status = 'check_request_submitted' and p.request_type = 'contract_payment'
  and p.status = 'encumbered' and coalesce(p.posted_amount, 0) = 0;

notify pgrst, 'reload schema';
commit;
