import { Button } from "../components/ui";
import { useApp } from "../store";
import { PAGE_SIZE, type usePolicyPage } from "./use-policy-page";

export function PolicyPagination({
  page,
  total,
  loading,
  failed,
  setPage,
  retry,
}: Pick<ReturnType<typeof usePolicyPage>, "page" | "loading" | "failed" | "setPage" | "retry"> & { total: number }) {
  const { lang } = useApp();
  const L = (ar: string, en: string) => (lang === "en" ? en : ar);
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return (
    <nav aria-label={L("صفحات النتائج", "Result pages")} className="flex flex-wrap items-center justify-between gap-3 py-3">
      <span aria-live="polite">
        {failed
          ? L("تعذّر تحميل النتائج", "Could not load results")
          : loading
            ? L("جارٍ تحميل النتائج", "Loading results")
            : L(`الصفحة ${page} من ${lastPage} · ${total} نتيجة`, `Page ${page} of ${lastPage} · ${total} results`)}
      </span>
      <div className="flex gap-2">
        {failed && <Button onClick={retry}>{L("إعادة المحاولة", "Retry")}</Button>}
        <Button variant="outline" disabled={page === 1 || loading} onClick={() => setPage(page - 1)}>
          {L("السابق", "Previous")}
        </Button>
        <Button variant="outline" disabled={page >= lastPage || loading} onClick={() => setPage(page + 1)}>
          {L("التالي", "Next")}
        </Button>
      </div>
    </nav>
  );
}
