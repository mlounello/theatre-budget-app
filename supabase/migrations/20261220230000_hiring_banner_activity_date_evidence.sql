begin;

alter table app_theatre_budget.hiring_banner_installment_history
  add column banner_transaction_date date,
  add column banner_activity_date date,
  add constraint hiring_banner_history_valid_date_basis check (
    banner_transaction_date is null or posting_date = banner_transaction_date or (
      posting_kind = 'reissue' and banner_activity_date is not null
      and posting_date = banner_activity_date and posting_date > banner_transaction_date
    )
  );

-- Keep source evidence and the effective date in the same transaction as the
-- existing scoped writer. Only an explicitly verified reissue can use activity.
create function app_theatre_budget.record_hiring_banner_installment_with_evidence(
  p_installment_id uuid, p_fiscal_year_id uuid, p_organization_id uuid, p_account_code_id uuid, p_lines jsonb
) returns void language plpgsql security definer set search_path = pg_catalog, app_theatre_budget as $$
declare
  v_override_count integer;
  v_updated_count integer;
begin
  if auth.uid() is null or jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) not in (1,3) then
    raise exception 'Select one installment posting or a three-line reissue.';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_lines) as row(document text,posting_date date,amount numeric,transaction_date date,activity_date date)
    where transaction_date is null or posting_date is null or (posting_date <> transaction_date and
      (activity_date is null or posting_date <> activity_date or posting_date <= transaction_date or amount is null or amount <= 0))) then
    raise exception 'Use the Banner transaction date unless a later activity date was verified for the reissue.';
  end if;
  select count(*) into v_override_count from jsonb_to_recordset(p_lines) as row(posting_date date,transaction_date date)
    where posting_date <> transaction_date;
  if v_override_count > 1 or (v_override_count = 1 and (jsonb_array_length(p_lines) <> 3 or not exists (
    with evidence as (select * from jsonb_to_recordset(p_lines) as row(document text,posting_date date,amount numeric,transaction_date date,activity_date date))
    select 1 from evidence replacement join evidence original on upper(btrim(original.document))=upper(btrim(replacement.document))
      and original.amount=replacement.amount and original.transaction_date=replacement.transaction_date
      and original.posting_date=original.transaction_date and original.activity_date<replacement.activity_date
    where replacement.posting_date<>replacement.transaction_date
  ))) then
    raise exception 'An activity-date override requires the original and reissued check to share the same Banner document, transaction date, and amount, with distinct activity dates.';
  end if;

  perform record_hiring_banner_installment_history(p_installment_id,p_fiscal_year_id,p_organization_id,p_account_code_id,p_lines);
  update hiring_banner_installment_history h set banner_transaction_date=t.transaction_date,banner_activity_date=t.activity_date
  from jsonb_to_recordset(p_lines) as t(document text,posting_date date,amount numeric,transaction_date date,activity_date date)
  where h.installment_id=p_installment_id and h.document_number=upper(btrim(t.document)) and h.posting_date=t.posting_date and h.amount=t.amount;
  get diagnostics v_updated_count=row_count;
  if v_updated_count<>jsonb_array_length(p_lines) then raise exception 'Could not preserve the original Banner posting dates.'; end if;
end;
$$;
revoke all on function app_theatre_budget.record_hiring_banner_installment_with_evidence(uuid,uuid,uuid,uuid,jsonb) from public, anon;
grant execute on function app_theatre_budget.record_hiring_banner_installment_with_evidence(uuid,uuid,uuid,uuid,jsonb) to authenticated;

notify pgrst,'reload schema';
commit;
