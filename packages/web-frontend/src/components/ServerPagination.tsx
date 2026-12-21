import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

interface BaseProps {
  currentPage: number;
  /** Retain the count but prevent navigation when it describes a different query. */
  disabled?: boolean;
  onPageChange: (page: number) => void;
  className?: string;
  /**
   * Inside a card instead of under a full-page list: not sticky, separated from the list above by
   * a rule, wrapping on a narrow screen, and without the page counter the position already gives.
   * Off by default, which keeps the sticky footer every full-page list uses.
   */
  embedded?: boolean;
  "data-testid"?: string;
}

interface TotalPaginationProps extends BaseProps {
  totalPages: number;
  totalItems: number;
  pageSize: number;
  hasMore?: never;
  /** Actual loaded rows, including an empty page after the result set shrinks. */
  itemCount?: number;
}

interface CursorPaginationProps extends BaseProps {
  hasMore: boolean;
  itemCount: number;
  totalPages?: never;
  totalItems?: never;
  pageSize?: never;
}

type ServerPaginationProps = TotalPaginationProps | CursorPaginationProps;

export function ServerPagination(props: ServerPaginationProps) {
  const { t } = useTranslation();
  const { currentPage, onPageChange, className, embedded = false } = props;

  const isCursor = "hasMore" in props && props.hasMore !== undefined;

  if (!isCursor && props.totalPages <= 1 && currentPage <= 1) return null;
  if (isCursor && currentPage === 1 && !props.hasMore) return null;

  const canGoBack = !props.disabled && currentPage > 1;
  const canGoForward =
    !props.disabled && (isCursor ? props.hasMore : currentPage < props.totalPages);
  const hasRows =
    !isCursor && props.itemCount !== 0 && (currentPage - 1) * props.pageSize < props.totalItems;

  return (
    <div
      className={`${
        embedded
          ? "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t pt-3"
          : "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-2 sticky bottom-0 bg-background/95 backdrop-blur-sm z-10"
      } ${className ?? ""}`}
      data-testid={props["data-testid"]}
    >
      <div className="text-sm text-muted-foreground">
        {isCursor
          ? t("common.pagination.pageEntries", { page: currentPage, count: props.itemCount })
          : t("common.pagination.showing", {
              from: hasRows ? (currentPage - 1) * props.pageSize + 1 : 0,
              to: hasRows
                ? Math.min(
                    (currentPage - 1) * props.pageSize + (props.itemCount ?? props.pageSize),
                    props.totalItems,
                  )
                : 0,
              total: props.totalItems,
            })}
      </div>
      <div className="flex flex-wrap items-center gap-2 sm:gap-6 lg:gap-8">
        {!isCursor && !embedded && (
          <div className="flex w-[100px] items-center justify-center text-sm font-medium">
            {currentPage > props.totalPages
              ? t("common.pagination.pageEntries", {
                  page: currentPage,
                  count: props.itemCount ?? 0,
                })
              : t("common.pagination.page", { current: currentPage, total: props.totalPages })}
          </div>
        )}
        <div className="flex items-center space-x-2">
          {!isCursor && (
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t("common.pagination.firstPage")}
              onClick={() => onPageChange(1)}
              disabled={!canGoBack}
              data-testid="pagination-first"
            >
              <ChevronsLeft className="h-4 w-4" />
            </Button>
          )}
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t("common.pagination.previousPage")}
            onClick={() => onPageChange(Math.max(1, currentPage - 1))}
            disabled={!canGoBack}
            data-testid="pagination-prev"
          >
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label={t("common.pagination.nextPage")}
            onClick={() => onPageChange(currentPage + 1)}
            disabled={!canGoForward}
            data-testid="pagination-next"
          >
            <ChevronRight className="h-4 w-4" />
          </Button>
          {!isCursor && (
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={t("common.pagination.lastPage")}
              onClick={() => onPageChange(props.totalPages)}
              disabled={!canGoForward}
              data-testid="pagination-last"
            >
              <ChevronsRight className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
