"use client";

import { useActionState, useState } from "react";
import { updateUnionContributionStatusAction, updateUnionSignatureStatusAction } from "@/app/contracts/actions/payments";
import type { ActionState } from "@/lib/action-helpers";
import type { ContractRow, ContractUnionContributionRow } from "@/lib/db";
import { BannerPostingFields } from "./banner-posting-fields";
import { SideDrawer } from "@/components/ui/side-drawer";

const initialState: ActionState = { ok: true, message: "", timestamp: 0 };

export function UnionSignatureControl({ contract }: { contract: ContractRow }) {
  const [state, action] = useActionState(updateUnionSignatureStatusAction, initialState);
  return (
    <>
      {state.message ? <span className={state.ok ? "successNote" : "errorNote"}>{state.message}</span> : null}
      <form action={action} className="inlineEditForm">
        <input type="hidden" name="contractId" value={contract.id} />
        <select name="unionSignatureStatus" defaultValue={contract.unionSignatureStatus}>
          <option value="not_started">Not Started</option>
          <option value="sent_to_union">Sent to Union</option>
          <option value="union_countersigned">Union Countersigned</option>
          <option value="complete">Complete</option>
        </select>
        <button type="submit" className="tinyButton">Save</button>
      </form>
    </>
  );
}

export function UnionContributionStatusControl({ contribution }: { contribution: ContractUnionContributionRow }) {
  const [state, action] = useActionState(updateUnionContributionStatusAction, initialState);
  const [status, setStatus] = useState(contribution.status);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="tinyButton" onClick={() => { setStatus(contribution.status); setOpen(true); }}>{contribution.status === "check_paid" ? "Banner posting" : "Update payment"}</button>
      <SideDrawer open={open} onClose={() => setOpen(false)} size="medium" title={contribution.fundName} eyebrow="Union fund payment">
      {state.message ? <span className={state.ok ? "successNote" : "errorNote"}>{state.message}</span> : null}
      <form action={action} className="uiDrawerForm hiringPaymentStatusForm">
        <input type="hidden" name="contributionId" value={contribution.id} />
        <select name="status" aria-label="Union fund payment status" value={status} onChange={(event) => setStatus(event.target.value as typeof status)}>
          <option value="planned" disabled={Boolean(contribution.bannerPostedOn)}>Not Submitted</option>
          <option value="check_request_submitted" disabled={Boolean(contribution.bannerPostedOn)}>Check Request Submitted</option>
          <option value="check_paid">Check Paid</option>
          <option value="cancelled" disabled={Boolean(contribution.bannerPostedOn)}>Canceled</option>
        </select>
        {status === "check_paid" ? <BannerPostingFields postedOn={contribution.bannerPostedOn} document={contribution.bannerDocumentNumber} amount={contribution.amount} /> : null}
        <button type="submit" className="tinyButton">{status === "check_paid" ? "Record Banner posting" : "Save"}</button>
      </form>
      </SideDrawer>
    </>
  );
}
