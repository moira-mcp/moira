/**
 * An execution as a CardShell item: its task as the title, its note as the
 * description, the status and anything wrong (a lock, errors) as badges, and who started it, when
 * and its short id as the meta line. Handles 3 data interfaces via normalizeExecution().
 */

import React from "react";
import { useTranslation } from "react-i18next";
import { Play, AlertTriangle, Clock, Lock, Check, Tag } from "lucide-react";
import { MAX_EXECUTION_TAGS } from "@mcp-moira/shared/tag-limits";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { StatusBadge, isExecutionStatus } from "@/components/status-badge";
import { type NormalizedExecution } from "./normalize-execution";
import { formatRelativeTime } from "./format-utils";
import { CardShell } from "./CardShell";
import { useExecutionStopAction } from "../execution/ExecutionStop";

interface ExecutionCardProps {
  execution: NormalizedExecution;
  onClick?: (execution: NormalizedExecution) => void;
  tagFilter?: { tags: string[]; onToggle: (tag: string) => void };
  compact?: boolean;
}

export const ExecutionCard: React.FC<ExecutionCardProps> = ({
  execution,
  onClick,
  tagFilter,
  compact = false,
}) => {
  const { t } = useTranslation();
  const stop = useExecutionStopAction({
    executionId: execution.id,
    title: execution.taskTitle ?? execution.workflowName ?? execution.workflowId,
    stopCapability: execution.stopCapability,
  });

  return (
    <CardShell
      compact={compact}
      onClick={onClick ? () => onClick(execution) : undefined}
      testId="execution-card"
      icon={<Play aria-hidden="true" />}
      title={execution.taskTitle ?? execution.workflowName ?? execution.workflowId}
      description={execution.note || undefined}
      note={
        execution.stopReason != null ? (
          <span className="line-clamp-2 [overflow-wrap:anywhere]">
            {t("pages.overview.panel.stopReason")}: {execution.stopReason}
          </span>
        ) : undefined
      }
      actions={stop ? [stop] : undefined}
      badges={
        <>
          {execution.hasActiveLock && (
            <Badge
              variant="outline"
              className="h-5 gap-1 border-warning/30 px-1.5 text-[11px] text-warning"
            >
              <Lock className="size-3" aria-hidden="true" />
              {t("common.locked", { defaultValue: "Locked" })}
            </Badge>
          )}
          {execution.errorCount != null && execution.errorCount > 0 && (
            <Badge
              variant="outline"
              className="h-5 gap-1 border-destructive/30 px-1.5 text-[11px] text-destructive"
            >
              <AlertTriangle className="size-3" aria-hidden="true" />
              {execution.errorCount} {t("common.errorsLabel", { defaultValue: "errors" })}
            </Badge>
          )}
          {isExecutionStatus(execution.status) && (
            <StatusBadge status={execution.status} className="h-5 px-1.5 text-[11px]" />
          )}
        </>
      }
      meta={
        <>
          {!!execution.tags?.length && (
            <span className="flex max-w-full flex-wrap gap-1">
              {execution.tags.map((tag) => {
                const text = (
                  <bdi className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{tag}</bdi>
                );
                if (!tagFilter) {
                  return (
                    <span key={tag} className="max-w-full rounded-md bg-muted px-2 py-0.5">
                      {text}
                    </span>
                  );
                }
                const selected = tagFilter.tags.includes(tag);
                const full = !selected && tagFilter.tags.length >= MAX_EXECUTION_TAGS;
                const label = t("pages.executionTags.filterBy", { tag });
                const Icon = selected ? Check : Tag;
                return (
                  <Button
                    key={tag}
                    type="button"
                    size="sm"
                    variant={selected ? "secondary" : "outline"}
                    className="h-auto min-h-6 max-w-full gap-1 py-0.5 text-left text-xs text-foreground aria-disabled:opacity-50 has-[>svg]:px-2"
                    aria-pressed={selected}
                    aria-disabled={full}
                    aria-label={label}
                    data-hint={
                      full ? t("pages.executionTags.limit", { max: MAX_EXECUTION_TAGS }) : label
                    }
                    data-testid="execution-filter-by-tag"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!full) tagFilter.onToggle(tag);
                    }}
                  >
                    <Icon className="size-3" aria-hidden="true" />
                    {text}
                  </Button>
                );
              })}
            </span>
          )}
          {execution.createdAt != null && (
            <span>
              {t("adminOverview.runCreated", { when: formatRelativeTime(execution.createdAt) })}
            </span>
          )}
          {execution.taskTitle !== (execution.workflowName ?? execution.workflowId) ? (
            <span>{execution.workflowName ?? execution.workflowId}</span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <Clock className="size-3" aria-hidden="true" />
            {execution.lastStepAt == null
              ? t("adminOverview.unknownStep")
              : t("adminOverview.lastStep", { when: formatRelativeTime(execution.lastStepAt) })}
          </span>
          {execution.userDisplay !== undefined && (
            <span className="font-mono">{execution.userDisplay ?? t("common.unknownUser")}</span>
          )}
          <span className="font-mono">{execution.id.slice(0, 8)}</span>
        </>
      }
    />
  );
};
