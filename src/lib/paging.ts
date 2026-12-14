/**
 * Paging for the admin tables.
 *
 * Both of them used to fetch every row and then hand every account id on those
 * rows to one `profiles?id=in.(…)` request. A PostgREST `.in()` lives in the
 * query string and a uuid costs 37 characters there, so at roughly 220 distinct
 * accounts that request line passes the 8 kB limit Kong and Nginx allow by
 * default — the names query fails and every cell falls back to a raw id.
 * Capping a page at 50 rows caps that id list too, which is as much the point
 * of paging here as the download size is.
 */

/** Rows per admin page. 50 rows carry at most 100 account ids, ≈ 3.8 kB of query string. */
export const ADMIN_PAGE_SIZE = 50;

export type PageResult<T> = {
  rows: T[];
  /** True when at least one row exists after this page. */
  hasMore: boolean;
  /** Zero-based index of the page these rows came from. */
  page: number;
  pageSize: number;
};

/** Negative or fractional page numbers come from callers, not from the user; clamp rather than throw. */
const normalisePage = (page: number): number =>
  Number.isFinite(page) ? Math.max(0, Math.trunc(page)) : 0;

/**
 * Inclusive bounds for PostgREST `.range(from, to)`, asking for one row *more*
 * than the page holds. That sentinel row is what tells us a next page exists
 * without a `count: "exact"` query, which would scan the whole table on every
 * page turn.
 */
export const pageRange = (
  page: number,
  pageSize: number = ADMIN_PAGE_SIZE
): { from: number; to: number } => {
  const from = normalisePage(page) * pageSize;
  return { from, to: from + pageSize };
};

/** Trims the `pageRange` sentinel off a fetch and reports whether it was there. */
export const takePage = <T>(
  fetched: T[],
  page: number,
  pageSize: number = ADMIN_PAGE_SIZE
): PageResult<T> => ({
  rows: fetched.slice(0, pageSize),
  hasMore: fetched.length > pageSize,
  page: normalisePage(page),
  pageSize,
});

/**
 * The value a paged query reads as before it has answered. A module-level
 * constant rather than a literal in the component, so the `useMemo` that
 * derives account ids from `rows` is not invalidated on every render.
 */
export const emptyPage = <T>(
  page = 0,
  pageSize: number = ADMIN_PAGE_SIZE
): PageResult<T> => ({ rows: [], hasMore: false, page: normalisePage(page), pageSize });

/**
 * "51–100" for the pager footer. Counted from the rows actually returned, so
 * the last page says where it really ends rather than where it could have.
 */
export const pageRangeLabel = <T>(result: PageResult<T>): string => {
  if (result.rows.length === 0) return "";
  const first = result.page * result.pageSize + 1;
  return `${first}–${first + result.rows.length - 1}`;
};
