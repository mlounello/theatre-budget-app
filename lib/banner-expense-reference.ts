/** Argos can post card activity under a journal document, with the EX/EC in TRANS_DESC. */
export function getBannerExpenseReference({
  documentNumber,
  description
}: { documentNumber: string; description?: string }): string | null {
  const documentReference = documentNumber.trim().match(/^(?:EX|EC)\d+\b/i)?.[0];
  const lineReference = description?.match(/\b(?:EX|EC)\d{6}\b/i)?.[0];
  return (documentReference ?? lineReference)?.toUpperCase() ?? null;
}
