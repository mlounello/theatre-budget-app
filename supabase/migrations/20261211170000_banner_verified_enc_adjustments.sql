begin;

alter table app_theatre_budget.purchase_invoice_transactions
  add column if not exists banner_enc_evidence boolean not null default false;

create or replace function app_theatre_budget.validate_purchase_invoice_transaction()
returns trigger
language plpgsql
set search_path = app_theatre_budget, public
as $$
declare
  v_allocation_purchase_id uuid;
  v_request_type text;
begin
  select allocation.purchase_id into v_allocation_purchase_id
  from app_theatre_budget.purchase_allocations allocation
  where allocation.id = new.purchase_allocation_id;
  if v_allocation_purchase_id is null or v_allocation_purchase_id is distinct from new.purchase_id then
    raise exception 'The invoice line allocation must belong to its PO.';
  end if;
  select purchase.request_type into v_request_type
  from app_theatre_budget.purchases purchase where purchase.id = new.purchase_id;
  if v_request_type is distinct from 'requisition' then
    raise exception 'Invoice and credit lines are available only for requisition POs.';
  end if;
  new.document_number := upper(trim(new.document_number));
  new.description := nullif(trim(new.description), '');
  new.rule_class_code := nullif(upper(trim(new.rule_class_code)), '');
  if new.banner_enc_evidence and (
    coalesce(new.source_line_key, '') not like 'banner|%'
    or coalesce(new.rule_class_code, '') not like 'AD%'
  ) then
    raise exception 'Banner ENC evidence requires a source-keyed adjustment.';
  end if;
  if coalesce(new.rule_class_code, '') like 'AD%' and not new.banner_enc_evidence then
    new.relieves_encumbrance := false;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists purchase_invoice_transactions_validate on app_theatre_budget.purchase_invoice_transactions;
create trigger purchase_invoice_transactions_validate
before insert or update of purchase_id, purchase_allocation_id, document_number, transaction_date, description, amount,
  rule_class_code, relieves_encumbrance, voided_at, source_line_key, banner_enc_evidence
on app_theatre_budget.purchase_invoice_transactions
for each row execute function app_theatre_budget.validate_purchase_invoice_transaction();

notify pgrst, 'reload schema';

commit;
