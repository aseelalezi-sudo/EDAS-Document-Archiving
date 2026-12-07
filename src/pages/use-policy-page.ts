import { useEffect, useState } from "react";
import type { Paginated } from "@edas/shared";

export const PAGE_SIZE = 50;

export function usePolicyPage<T>(
  enabled: boolean,
  filterKey: string,
  load: (page: number, pageSize: number) => Promise<Paginated<T>>,
  revision: object,
) {
  const [location, setLocation] = useState({ filterKey, page: 1 });
  const [result, setResult] = useState<{ key: string; data?: Paginated<T>; failed?: boolean }>();
  const [retry, setRetry] = useState(0);
  const page = location.filterKey === filterKey ? location.page : 1;
  const key = `${filterKey}:${page}:${retry}`;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void load(page, PAGE_SIZE).then(
      (data) => {
        if (!active) return;
        const lastPage = Math.max(1, Math.ceil(data.meta.total / PAGE_SIZE));
        if (page > lastPage) setLocation({ filterKey, page: lastPage });
        else {
          setLocation((current) => (current.filterKey === filterKey ? current : { filterKey, page }));
          setResult({ key, data });
        }
      },
      () => {
        if (active) setResult({ key, failed: true });
      },
    );
    return () => {
      active = false;
    };
  }, [enabled, filterKey, key, load, page, revision]);

  const current = result?.key === key ? result : undefined;
  return {
    data: current?.data,
    failed: current?.failed,
    loading: enabled && !current,
    page,
    setPage: (next: number) => setLocation({ filterKey, page: next }),
    retry: () => setRetry((value) => value + 1),
  };
}
