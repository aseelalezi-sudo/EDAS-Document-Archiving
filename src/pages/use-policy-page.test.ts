import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { usePolicyPage } from "./use-policy-page";

const revision = {};

it("requests the selected page and restarts at one after changing filters", async () => {
  const load = vi.fn(async (page: number, pageSize: number) => ({ items: [`result ${page}`], meta: { page, pageSize, total: 51 } }));
  const { result, rerender } = renderHook(({ filter }) => usePolicyPage(true, filter, load, revision), {
    initialProps: { filter: "active" },
  });

  await waitFor(() => expect(result.current.data?.items).toEqual(["result 1"]));
  act(() => result.current.setPage(2));
  await waitFor(() => expect(result.current.data?.items).toEqual(["result 2"]));
  expect(load).toHaveBeenLastCalledWith(2, 50);

  rerender({ filter: "released" });
  await waitFor(() => expect(result.current.data?.items).toEqual(["result 1"]));
  expect(load).toHaveBeenLastCalledWith(1, 50);

  rerender({ filter: "active" });
  await waitFor(() => expect(result.current.data?.items).toEqual(["result 1"]));
  expect(load).toHaveBeenLastCalledWith(1, 50);
});

it("retries failures and returns to the last page after results are removed", async () => {
  const load = vi
    .fn(async (page: number, pageSize: number) => ({ items: [`result ${page}`], meta: { page, pageSize, total: 1 } }))
    .mockRejectedValueOnce(new Error("offline"));
  const { result } = renderHook(() => usePolicyPage(true, "active", load, revision));

  await waitFor(() => expect(result.current.failed).toBe(true));
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.data?.items).toEqual(["result 1"]));
  act(() => result.current.setPage(2));

  await waitFor(() => expect(result.current.page).toBe(1));
  expect(load).toHaveBeenCalledWith(2, 50);
  await waitFor(() => expect(result.current.loading).toBe(false));
});
