export function BannerPostingFields({ postedOn, document, amount }: { postedOn: string | null; document: string | null; amount: number }) {
  return <fieldset className="hiringBannerPostingFields">
    <legend>Match to Banner</legend>
    <label>Banner posting date<input type="date" name="bannerPostedOn" defaultValue={postedOn ?? ""} required /></label>
    <label>Banner posted amount<input type="number" min="0.01" step="0.01" name="bannerAmount" defaultValue={postedOn ? amount.toFixed(2) : ""} required /></label>
    <label>Banner document / journal (optional)<input name="bannerDocumentNumber" defaultValue={document ?? ""} maxLength={120} /></label>
  </fieldset>;
}
