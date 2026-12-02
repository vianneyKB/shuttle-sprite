import { describe, expect, it } from "vitest";
import {
  ADMIN_PAGE_SIZE,
  emptyPage,
  pageRange,
  pageRangeLabel,
  takePage,
} from "../paging";

/** A page's worth of rows plus `extra` beyond it, as PostgREST would return them. */
const fetched = (count: number) => Array.from({ length: count }, (_, i) => `row-${i}`);

describe("pageRange", () => {
  it("asks for one row more than a page holds, so a next page is detectable without a count", () => {
    expect(pageRange(0)).toEqual({ from: 0, to: ADMIN_PAGE_SIZE });
    // 51 rows requested, 50 shown — `to` is inclusive in PostgREST.
    expect(pageRange(0).to - pageRange(0).from + 1).toBe(ADMIN_PAGE_SIZE + 1);
  });

  it("steps by the page size, not by the number fetched", () => {
    expect(pageRange(1)).toEqual({ from: 50, to: 100 });
    expect(pageRange(2)).toEqual({ from: 100, to: 150 });
  });

  it("honours an explicit page size", () => {
    expect(pageRange(3, 10)).toEqual({ from: 30, to: 40 });
  });

  it("clamps a page number that cannot be asked for", () => {
    expect(pageRange(-1)).toEqual({ from: 0, to: ADMIN_PAGE_SIZE });
    expect(pageRange(1.7)).toEqual({ from: 50, to: 100 });
    expect(pageRange(Number.NaN)).toEqual({ from: 0, to: ADMIN_PAGE_SIZE });
  });
});

describe("takePage", () => {
  it("drops the sentinel row and reports a next page", () => {
    const result = takePage(fetched(ADMIN_PAGE_SIZE + 1), 0);
    expect(result.rows).toHaveLength(ADMIN_PAGE_SIZE);
    expect(result.rows.at(-1)).toBe(`row-${ADMIN_PAGE_SIZE - 1}`);
    expect(result.hasMore).toBe(true);
  });

  it("reports no next page on an exactly full last page", () => {
    const result = takePage(fetched(ADMIN_PAGE_SIZE), 0);
    expect(result.rows).toHaveLength(ADMIN_PAGE_SIZE);
    expect(result.hasMore).toBe(false);
  });

  it("reports no next page on a short page", () => {
    expect(takePage(fetched(3), 0).hasMore).toBe(false);
    expect(takePage([], 2).hasMore).toBe(false);
  });

  it("carries the page it came from, clamped", () => {
    expect(takePage(fetched(1), 4).page).toBe(4);
    expect(takePage(fetched(1), -2).page).toBe(0);
  });
});

describe("emptyPage", () => {
  it("is a page with nothing on it and nothing after it", () => {
    expect(emptyPage()).toEqual({ rows: [], hasMore: false, page: 0, pageSize: ADMIN_PAGE_SIZE });
  });
});

describe("pageRangeLabel", () => {
  it("counts from one and from the start of the page", () => {
    expect(pageRangeLabel(takePage(fetched(ADMIN_PAGE_SIZE + 1), 0))).toBe("1–50");
    expect(pageRangeLabel(takePage(fetched(ADMIN_PAGE_SIZE + 1), 1))).toBe("51–100");
  });

  it("ends a short last page where the rows actually end", () => {
    expect(pageRangeLabel(takePage(fetched(7), 2))).toBe("101–107");
  });

  it("is empty when the page holds nothing, so the pager can say so itself", () => {
    expect(pageRangeLabel(emptyPage())).toBe("");
    expect(pageRangeLabel(takePage([], 3))).toBe("");
  });
});
