type DraftReviewInput = {
  status: string;
  legacyPurchaseDraft: boolean;
  generatedFileUrl: string | null;
  lineCount: number;
  targetLines: { currentShortage: number | null }[];
};

export function draftCleanupLabel(draft: DraftReviewInput, duplicate: boolean): string | null {
  if (!["draft", "ready_for_review"].includes(draft.status)) return null;
  if (draft.targetLines.length && draft.targetLines.every((line) => line.currentShortage === 0)) {
    return "No current posted shortage";
  }
  if (duplicate) return "Overlapping monthly target";
  if (draft.legacyPurchaseDraft) return "Old purchase-level draft";
  if (!draft.targetLines.length || draft.targetLines.some((line) => line.currentShortage === null)) return "Target not verified";
  return null;
}

export function draftHasWork(draft: DraftReviewInput): boolean {
  return draft.status === "ready_for_review" || draft.lineCount > 0 || Boolean(draft.generatedFileUrl);
}

export function postedVarianceTargetError(
  targets: { id: string; expected: number; current: number | null }[],
  sources: { targetId: string; amount: number }[]
): string | null {
  const cents = (value: number) => Math.round(value * 100);
  if (!targets.length || targets.some((target) => target.current === null || cents(target.current) !== cents(target.expected) || target.expected <= 0)) {
    return "A posted monthly shortage changed or could not be verified. Review the current worklist before advancing this request.";
  }
  if (sources.some((source) => !targets.some((target) => target.id === source.targetId)) ||
    targets.some((target) => sources.filter((source) => source.targetId === target.id)
      .reduce((sum, source) => sum + cents(source.amount), 0) !== cents(target.expected))) {
    return "Fund each monthly target exactly before advancing. A balanced bulk total alone is not enough.";
  }
  return null;
}
