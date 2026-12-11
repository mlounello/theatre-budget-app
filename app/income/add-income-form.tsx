"use client";

import { useActionState, useEffect, useMemo, useState } from "react";
import { createIncomeEntryAction, type ActionState } from "@/app/income/actions";
import type { AccountCodeOption, FiscalYearOption, OrganizationOption, ProductionCategoryOption, RevenuePerformanceRow } from "@/lib/db";

const initialState: ActionState = { ok: true, message: "", timestamp: 0 };
const emptyReceipt = { lineName: "", referenceNumber: "", amount: "", receivedOn: "" };

export function AddIncomeForm({
  organizations,
  fiscalYears,
  defaultFiscalYearId,
  revenueAccountCodes,
  revenueTargets,
  productionCategoryOptions
}: {
  organizations: OrganizationOption[];
  fiscalYears: FiscalYearOption[];
  defaultFiscalYearId: string;
  revenueAccountCodes: AccountCodeOption[];
  revenueTargets: RevenuePerformanceRow[];
  productionCategoryOptions: ProductionCategoryOption[];
}) {
  const [state, formAction, pending] = useActionState(createIncomeEntryAction, initialState);
  const [fiscalYearId, setFiscalYearId] = useState(defaultFiscalYearId);
  const [organizationId, setOrganizationId] = useState("");
  const [accountCodeId, setAccountCodeId] = useState("");
  const [incomeType, setIncomeType] = useState("ticket_sales");
  const [productionCategoryId, setProductionCategoryId] = useState("");
  const [receipt, setReceipt] = useState(emptyReceipt);
  const filteredOrganizations = useMemo(() => {
    const preferred = new Map<string, OrganizationOption>();
    for (const organization of organizations) {
      if (organization.fiscalYearId !== fiscalYearId && organization.fiscalYearId !== null) continue;
      const existing = preferred.get(organization.orgCode);
      if (!existing || organization.fiscalYearId === fiscalYearId) preferred.set(organization.orgCode, organization);
    }
    return Array.from(preferred.values()).sort(
      (a, b) => a.sortOrder - b.sortOrder || a.orgCode.localeCompare(b.orgCode) || a.name.localeCompare(b.name)
    );
  }, [fiscalYearId, organizations]);
  const targetAccountIds = useMemo(
    () => new Set(
      revenueTargets
        .filter((target) => target.fiscalYearId === fiscalYearId && target.organizationId === organizationId)
        .map((target) => target.accountCodeId)
    ),
    [fiscalYearId, organizationId, revenueTargets]
  );
  const targetAccountCodes = useMemo(
    () => revenueAccountCodes.filter((accountCode) => targetAccountIds.has(accountCode.id)),
    [revenueAccountCodes, targetAccountIds]
  );

  useEffect(() => {
    if (state.ok && state.message) setReceipt(emptyReceipt);
  }, [state]);

  function updateReceipt(field: keyof typeof emptyReceipt, value: string) {
    setReceipt((current) => ({ ...current, [field]: value }));
  }

  return (
    <form className="requestForm" action={formAction}>
      {state.message ? (
        <p className={state.ok ? "successNote" : "errorNote"} key={state.timestamp}>
          {state.message}
        </p>
      ) : null}
      <label>
        Fiscal Year
        <select name="fiscalYearId" value={fiscalYearId} onChange={(event) => {
          setFiscalYearId(event.target.value);
          setOrganizationId("");
          setAccountCodeId("");
        }} required>
          <option value="">Select fiscal year</option>
          {fiscalYears.map((fiscalYear) => (
            <option key={fiscalYear.id} value={fiscalYear.id}>
              {fiscalYear.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Organization
        <select name="organizationId" value={organizationId} onChange={(event) => {
          setOrganizationId(event.target.value);
          setAccountCodeId("");
        }} required>
          <option value="">Select organization</option>
          {filteredOrganizations.map((organization) => (
            <option key={organization.id} value={organization.id}>
              {organization.label}
            </option>
          ))}
        </select>
      </label>

      <label>
        Revenue Type
        <select name="incomeType" value={incomeType} onChange={(event) => setIncomeType(event.target.value)} required>
          <option value="ticket_sales">Ticket Sales</option>
          <option value="donation">Donation</option>
          <option value="other">Other Revenue</option>
        </select>
      </label>
      <label>
        Production Category (optional)
        <select name="productionCategoryId" value={productionCategoryId} onChange={(event) => setProductionCategoryId(event.target.value)}>
          <option value="">Unassigned</option>
          {productionCategoryOptions.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Revenue Account
        <select name="bannerAccountCodeId" value={accountCodeId} onChange={(event) => setAccountCodeId(event.target.value)} required>
          <option value="">{organizationId ? "Select targeted revenue account" : "Select fiscal year and organization first"}</option>
          {targetAccountCodes.map((accountCode) => (
            <option key={accountCode.id} value={accountCode.id}>
              {accountCode.label}
            </option>
          ))}
        </select>
        {organizationId && targetAccountCodes.length === 0 ? (
          <small>No revenue targets exist for this organization and fiscal year. Add one in Budget Planning first.</small>
        ) : null}
      </label>

      <label>
        Description
        <input name="lineName" value={receipt.lineName} onChange={(event) => updateReceipt("lineName", event.target.value)} placeholder="Optional (auto-filled from type if blank)" />
      </label>

      <label>
        Reference
        <input name="referenceNumber" value={receipt.referenceNumber} onChange={(event) => updateReceipt("referenceNumber", event.target.value)} placeholder="Optional (donor, batch ID, etc.)" />
      </label>

      <label>
        Amount
        <input name="amount" type="number" step="0.01" value={receipt.amount} onChange={(event) => updateReceipt("amount", event.target.value)} required />
      </label>

      <label>
        Received On
        <input name="receivedOn" type="date" value={receipt.receivedOn} onChange={(event) => updateReceipt("receivedOn", event.target.value)} />
      </label>

      <button type="submit" className="buttonLink buttonPrimary" disabled={pending}>
        {pending ? "Posting…" : "Post Revenue"}
      </button>
    </form>
  );
}
