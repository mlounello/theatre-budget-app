export type BannerReviewChoices = {
  ytd: Record<string, string>;
  enc: Record<string, string>;
};

export type BannerOrgDraft = {
  ytd?: File;
  enc?: File;
  unimarket?: File;
  workbooks: Record<string, File>;
  reviews: Record<string, BannerReviewChoices>;
  selectedAccount?: string;
};

async function openDrafts() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("tba-banner-review", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("organization-drafts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function bannerOrgDraft(key: string, write?: BannerOrgDraft | null): Promise<BannerOrgDraft | undefined> {
  const db = await openDrafts();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("organization-drafts", write === undefined ? "readonly" : "readwrite");
      const store = transaction.objectStore("organization-drafts");
      const request = write === undefined ? store.get(key) : write === null ? store.delete(key) : store.put(write, key);
      transaction.oncomplete = () => resolve(write === undefined ? request.result : undefined);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}
