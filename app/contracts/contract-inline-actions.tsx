"use client";

import { useActionState, useState } from "react";
import { updateContractInstallmentStatusAction } from "@/app/contracts/actions/payments";
import { updateContractWorkflowAction } from "@/app/contracts/actions/details";
import type { ActionState } from "@/lib/action-helpers";
import { ActionNotice } from "@/components/ui/action-notice";
import { PendingButton } from "@/components/ui/pending-button";
import { StatusSelector } from "@/components/ui/status-controls";
import type { ContractInstallmentRow, ContractRow } from "@/lib/db";
import { BannerPostingFields } from "./banner-posting-fields";
import { SideDrawer } from "@/components/ui/side-drawer";

const initialState: ActionState = { ok: true, message: "", timestamp: 0 };

export function ContractWorkflowControl({
  contract,
  compact = false
}: {
  contract: ContractRow;
  compact?: boolean;
}) {
  const [state, formAction] = useActionState(updateContractWorkflowAction, initialState);
  const isTemporaryEmployee = contract.engagementType === "temporary_employee";

  return (
    <div className={compact ? "contractQuickStatusControl" : undefined}>
      {compact ? <span className="contractQuickStatusLabel">Change status</span> : null}
      {state.message ? (
        <ActionNotice tone={state.ok ? "success" : "error"} key={state.timestamp}>
          {state.message}
        </ActionNotice>
      ) : null}
      <form action={formAction} className={compact ? "contractQuickStatusForm" : "inlineEditForm"}>
        <input type="hidden" name="contractId" value={contract.id} />
        <StatusSelector label={isTemporaryEmployee ? "Hiring status" : "Agreement status"} className={compact ? "isCompact" : ""}>
          <select
            name="workflowStatus"
            defaultValue={contract.workflowStatus}
            aria-label={`Contract status for ${contract.contractorName}`}
          >
            <option value="w9_requested">{isTemporaryEmployee ? "Not Started" : "W-9 Requested"}</option>
            <option value="contract_sent">{isTemporaryEmployee ? "Submitted to HR" : "Agreement Sent"}</option>
            <option value="contract_signed_returned">{isTemporaryEmployee ? "HR Onboarding" : "Signed + Returned"}</option>
            <option value="siena_signed">{isTemporaryEmployee ? "Onboarding Complete" : "Siena Signed"}</option>
            <option value="cancelled">Canceled</option>
          </select>
        </StatusSelector>
        <PendingButton className="tinyButton" type="submit" pendingLabel="Saving…">
          Save
        </PendingButton>
      </form>
    </div>
  );
}

export function ContractInstallmentControl({ installment }: { installment: ContractInstallmentRow }) {
  const [state, formAction] = useActionState(updateContractInstallmentStatusAction, initialState);
  const initialStatus = installment.payrollBannerHoldOn ? "payroll_banner_hold" : installment.status;
  const [status, setStatus] = useState<string>(initialStatus);
  const [open, setOpen] = useState(false);
  const isPayroll = installment.paymentChannel === "payroll";
  if (installment.bannerHistory?.length) return <span className="helperText">{installment.bannerHistory.length === 3 ? "Check, credit & reissue matched" : "Banner matched"}</span>;

  return (
    <>
      <button type="button" className="tinyButton" onClick={() => { setStatus(initialStatus); setOpen(true); }}>{installment.status === "check_paid" ? "Banner posting" : "Update payment"}</button>
      <SideDrawer open={open} onClose={() => setOpen(false)} size="medium" title={isPayroll ? `Paycheck ${installment.installmentNumber}` : `Payment ${installment.installmentNumber}`} eyebrow="Hiring & Payments">
      {state.message ? (
        <ActionNotice tone={state.ok ? "success" : "error"} key={state.timestamp}>
          {state.message}
        </ActionNotice>
      ) : null}
      <form action={formAction} className="uiDrawerForm hiringPaymentStatusForm">
        <input type="hidden" name="installmentId" value={installment.id} />
        <StatusSelector label={isPayroll ? "Paycheck status" : "Payment status"}>
          <select
            name="status"
            value={status} onChange={(event) => setStatus(event.target.value as typeof status)}
            aria-label={`${isPayroll ? "Paycheck" : "Payment"} status for ${isPayroll ? "paycheck" : "installment"} ${installment.installmentNumber}`}
          >
            <option value="planned" disabled={Boolean(installment.bannerPostedOn || installment.payrollBannerHoldOn)}>{isPayroll ? "Planned" : "Not Submitted"}</option>
            <option value="check_request_submitted" disabled={Boolean(installment.bannerPostedOn || installment.payrollBannerHoldOn)}>{isPayroll ? "Submitted to Payroll" : "Check Request Submitted"}</option>
            {isPayroll && !installment.bannerPostedOn ? <option value="payroll_banner_hold">Paid — awaiting Banner posting</option> : null}
            <option value="check_paid">{isPayroll ? "Paid through Payroll — posted in Banner" : "Check Paid"}</option>
            <option value="cancelled" disabled={Boolean(installment.bannerPostedOn || installment.payrollBannerHoldOn)}>Canceled</option>
          </select>
        </StatusSelector>
        {status === "check_paid" ? <BannerPostingFields postedOn={installment.bannerPostedOn} document={installment.bannerDocumentNumber} amount={installment.installmentAmount} /> : null}
        {status === "payroll_banner_hold" ? <>
          <label>Payroll paid date<input name="payrollPaidOn" type="date" required defaultValue={installment.payrollBannerHoldOn ?? installment.dueDate ?? installment.checkPaidOn ?? ""} /></label>
          <p className="helperText">Hold the paycheck amount in its assigned budget. It is neither ENC nor posted actuals until matched to Banner.</p>
        </> : null}
        <PendingButton type="submit" className="tinyButton" pendingLabel="Saving…">
          {status === "check_paid" ? "Record Banner posting" : status === "payroll_banner_hold" ? "Save payroll hold" : "Save"}
        </PendingButton>
      </form>
      </SideDrawer>
    </>
  );
}
