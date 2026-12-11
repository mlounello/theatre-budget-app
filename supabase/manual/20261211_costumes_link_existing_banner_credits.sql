-- Relink ONLY the two already-posted credits for FY27 / 2AC230 / 11305.
-- No inserts, imports, period closes, or changes to I0548137.
begin;
do $$
declare
  target_year constant uuid := 'b2a86655-0fda-41cf-87c8-3277ed0880ea';
  original_po uuid;
  original_allocation uuid;
  destination_po uuid;
  destination_allocation uuid;
  credit_2748 uuid;
  credit_2399 uuid;
  account_ytd numeric;
  keys constant text[] := array[
    'banner|2027|2AC230|U001|11305|A0|I0548226|11/02/2026 11:59:59 PM|11/03/2026 2:14:03 PM|INNC|-27.48|-|AMAZON CAPITAL SERVICES|1',
    'banner|2027|2AC230|U001|11305|A0|I0548250|11/03/2026 12:49:59 PM|11/03/2026 2:19:03 PM|INEC|-23.99|-|AMAZON CAPITAL SERVICES|1'
  ];
begin
  select p.id, a.id into strict original_po, original_allocation
  from app_theatre_budget.purchases p
  join app_theatre_budget.purchase_allocations a on a.purchase_id = p.id
  join app_theatre_budget.organizations o on o.id = a.organization_id
  join app_theatre_budget.account_codes c on c.id = a.account_code_id
  where p.fiscal_year_id = target_year and p.po_number = 'EP023217' and o.org_code = '2AC230' and c.code = '11305'
  for update of p, a;
  select p.id, a.id into strict destination_po, destination_allocation
  from app_theatre_budget.purchases p
  join app_theatre_budget.purchase_allocations a on a.purchase_id = p.id
  join app_theatre_budget.organizations o on o.id = a.organization_id
  join app_theatre_budget.account_codes c on c.id = a.account_code_id
  where p.fiscal_year_id = target_year and p.po_number = 'EP023317' and o.org_code = '2AC230' and c.code = '11305'
  for update of p, a;

  if exists (select 1 from app_theatre_budget.purchase_invoice_transactions where source_line_key = any(keys)) then
    raise exception 'A target Banner source key is already in use. Review the existing postings.';
  end if;
  select id into strict credit_2748
  from app_theatre_budget.purchase_invoice_transactions
  where purchase_allocation_id = original_allocation and document_number = 'I0548226'
    and transaction_date = date '2026-11-02' and amount = -27.48 and rule_class_code = 'INNC'
    and not relieves_encumbrance and source_line_key is null and voided_at is null
  for update;
  select id into strict credit_2399
  from app_theatre_budget.purchase_invoice_transactions
  where purchase_allocation_id = original_allocation and document_number = 'I0548250'
    and transaction_date = date '2026-11-03' and amount = -23.99
    and rule_class_code = 'INEC'
    and relieves_encumbrance and source_line_key is null and voided_at is null
  for update;

  select sum(posted_amount) into account_ytd
  from app_theatre_budget.v_purchase_allocation_financials
  where purchase_allocation_id in (original_allocation, destination_allocation);

  update app_theatre_budget.purchase_invoice_transactions
  set source_line_key = keys[1], purchase_id = destination_po, purchase_allocation_id = destination_allocation
  where id = credit_2748;
  update app_theatre_budget.purchase_invoice_transactions
  set source_line_key = keys[2]
  where id = credit_2399;
  perform app_theatre_budget.recalculate_partial_po(original_po);
  perform app_theatre_budget.recalculate_partial_po(destination_po);

  if (select sum(posted_amount) from app_theatre_budget.v_purchase_allocation_financials
      where purchase_allocation_id in (original_allocation, destination_allocation)) is distinct from account_ytd then
    raise exception 'The combined PO YTD changed unexpectedly. The correction was cancelled.';
  end if;
  if (select encumbered_amount from app_theatre_budget.v_purchase_allocation_financials where purchase_allocation_id = original_allocation) is distinct from 104.94
    or (select encumbered_amount from app_theatre_budget.v_purchase_allocation_financials where purchase_allocation_id = destination_allocation) is distinct from 0.00 then
    raise exception 'Current ENC differs from the reviewed baseline. The correction was cancelled.';
  end if;
end;
$$;
commit;
