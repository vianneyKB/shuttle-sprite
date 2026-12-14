import React from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";

type TablePagerProps = {
  /** Zero-based. */
  page: number;
  hasMore: boolean;
  /** What this page covers, e.g. "51–100"; empty when the page holds nothing. */
  label: string;
  /** True while the next page is in flight and the previous one is still on screen. */
  isBusy?: boolean;
  onPageChange: (page: number) => void;
};

/**
 * Previous / next for the admin tables.
 *
 * A pager rather than "load more" on purpose: accumulating pages would grow
 * the account-id list `useProfileSummaries` puts in its query string again,
 * and respecting that limit is why these tables are paged at all.
 */
export const TablePager: React.FC<TablePagerProps> = ({
  page,
  hasMore,
  label,
  isBusy = false,
  onPageChange,
}) => (
  <nav
    aria-label="Pagination"
    className="flex flex-wrap items-center justify-between gap-3 border-t border-secondary-200 px-4 py-3"
  >
    <p className="text-sm text-secondary-600">
      {label ? `Showing ${label}` : "Nothing on this page"}
    </p>
    <span className="flex gap-2">
      <Button
        variant="outline"
        size="sm"
        disabled={page === 0 || isBusy}
        onClick={() => onPageChange(page - 1)}
      >
        <ChevronLeft aria-hidden /> Previous
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={!hasMore || isBusy}
        onClick={() => onPageChange(page + 1)}
      >
        Next <ChevronRight aria-hidden />
      </Button>
    </span>
  </nav>
);
