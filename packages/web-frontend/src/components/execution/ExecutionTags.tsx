import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Tags } from "lucide-react";
import type { ExecutionTagsMutationResult } from "@mcp-moira/shared/execution-tags";
import { guideAnchor } from "../../guides/anchors";
import { apiClient, ApiClientError, type ExecutionDetail } from "../../services/api-client";
import { getReadIdentity, subscribeReadScope } from "../../services/read-scope";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { ExecutionTagField, withExecutionTag } from "./ExecutionTagField";

interface Draft {
  identity: string;
  expectedRevision: number;
  expectedTagsRevision: string;
  tags: string[];
  input: string;
}

interface ExecutionTagsProps {
  execution: Pick<
    ExecutionDetail,
    | "executionId"
    | "tags"
    | "canEditTags"
    | "revision"
    | "metadataRevisions"
    | "taskTitle"
    | "workflowName"
  >;
  onSaved: (result: ExecutionTagsMutationResult, expectedTagsRevision: string) => void;
  refresh: () => Promise<boolean>;
}

/** The header always shows accepted tags. Only an explicit choice replaces a conflicting draft. */
export function ExecutionTags({ execution, onSaved, refresh }: ExecutionTagsProps) {
  const { t } = useTranslation();
  const identity = useSyncExternalStore(subscribeReadScope, getReadIdentity, getReadIdentity);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [status, setStatus] = useState<
    "idle" | "saving" | "failed" | "refreshing" | "refreshFailed"
  >("idle");
  const { executionId, tags = [], revision } = execution;
  const tagsRevision = execution.metadataRevisions?.tags;
  const current =
    execution.canEditTags === true && typeof revision === "number" && tagsRevision && identity
      ? { identity, expectedRevision: revision, expectedTagsRevision: tagsRevision }
      : null;
  const busy = status === "saving" || status === "refreshing";
  const conflict =
    draft &&
    current &&
    (draft.expectedRevision !== current.expectedRevision ||
      draft.expectedTagsRevision !== current.expectedTagsRevision);
  const next = draft && withExecutionTag(draft.tags, draft.input);
  const canSave = !busy && !conflict && status !== "refreshFailed" && next !== null;

  const loadCurrent = async () => {
    setStatus("refreshing");
    try {
      setStatus((await refresh()) ? "idle" : "refreshFailed");
    } catch {
      setStatus("refreshFailed");
    }
  };

  const save = async () => {
    if (!canSave || !draft || !next || draft.identity !== getReadIdentity()) return;
    const { expectedRevision, expectedTagsRevision } = draft;
    setStatus("saving");
    try {
      const result = await apiClient.updateExecutionTags(executionId, {
        tags: next,
        expectedRevision,
        expectedTagsRevision,
      });
      if (identity !== getReadIdentity() || result.executionId !== executionId) {
        setStatus("failed");
        return;
      }
      onSaved(result, expectedTagsRevision);
      setDraft(null);
      setStatus("idle");
    } catch (error) {
      if (
        identity === getReadIdentity() &&
        error instanceof ApiClientError &&
        error.status === 409
      ) {
        await loadCurrent();
      } else {
        setStatus("failed");
      }
    }
  };

  if (!current && !tags.length) return null;
  const badges = tags.map((tag) => (
    <Badge
      key={tag}
      variant="secondary"
      className="min-w-0 max-w-full whitespace-pre-wrap font-normal [overflow-wrap:anywhere]"
    >
      <bdi className="min-w-0">{tag}</bdi>
    </Badge>
  ));
  return (
    <div
      className="flex min-w-0 max-w-full items-center gap-1.5 text-xs"
      data-testid="execution-tags"
      {...guideAnchor("run.tags")}
    >
      {current ? (
        <Dialog
          open={draft?.identity === identity}
          onOpenChange={(open) => {
            if (busy) return;
            if (!open) {
              setDraft(null);
              setStatus("idle");
            } else {
              // A temporary private-read hold hides the portal but keeps this owner's input.
              setDraft(
                draft ? { ...draft, identity: current.identity } : { ...current, tags, input: "" },
              );
            }
          }}
        >
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-1.5 text-xs text-muted-foreground"
              aria-label={t("pages.executionTags.edit")}
              data-hint={t("pages.executionTags.edit")}
              data-testid="execution-tags-edit"
            >
              <Tags aria-hidden="true" />
              {t("pages.executionTags.label")}
              <Pencil className="size-3" aria-hidden="true" />
            </Button>
          </DialogTrigger>
          {draft && draft.identity === identity && (
            <DialogContent
              className="max-h-[90dvh] grid-cols-1 overflow-y-auto"
              closeLabel={t("common.close")}
              showCloseButton={!busy}
              aria-busy={busy}
            >
              <DialogHeader className="pr-6">
                <DialogTitle>{t("pages.executionTags.edit")}</DialogTitle>
                <DialogDescription className="[overflow-wrap:anywhere]">
                  {execution.taskTitle || execution.workflowName || executionId}
                </DialogDescription>
              </DialogHeader>
              <ExecutionTagField
                tags={draft.tags}
                onChange={(tags) => setDraft((old) => old && { ...old, tags })}
                input={draft.input}
                onInputChange={(input) => setDraft((old) => old && { ...old, input })}
                label={t("pages.executionTags.label")}
                testId="execution-tag-input"
                disabled={busy}
              />
              {status === "failed" && (
                <p role="alert" className="text-sm text-destructive">
                  {t("pages.executionTags.failed")}
                </p>
              )}
              {conflict && !busy ? (
                <div className="space-y-2 rounded-md border p-3 text-sm">
                  <p role="alert" className="text-warning">
                    {t("pages.executionTags.conflict")}
                  </p>
                  <div
                    className="flex flex-wrap items-center gap-1"
                    data-testid="execution-tags-current"
                  >
                    <span className="text-muted-foreground">
                      {t("pages.executionTags.current")}
                    </span>
                    {tags.length ? badges : t("pages.executionTags.empty")}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto max-w-full whitespace-normal py-1.5"
                      data-testid="execution-tags-review"
                      onClick={() => {
                        setDraft({ ...draft, ...current });
                        setStatus("idle");
                      }}
                    >
                      {t("pages.executionTags.review")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto max-w-full whitespace-normal py-1.5"
                      data-testid="execution-tags-reload"
                      onClick={() => {
                        setDraft({ ...current, tags, input: "" });
                        setStatus("idle");
                      }}
                    >
                      {t("pages.executionTags.reload")}
                    </Button>
                  </div>
                </div>
              ) : status === "refreshFailed" ? (
                <div className="space-y-2">
                  <p role="alert" className="text-sm text-destructive">
                    {t("pages.executionTags.refreshFailed")}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void loadCurrent()}
                  >
                    {t("common.dataRegion.retry")}
                  </Button>
                </div>
              ) : status === "refreshing" ? (
                <p role="status" className="text-sm">
                  {t("common.loading")}
                </p>
              ) : null}
              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="outline" disabled={busy}>
                    {t("pages.executionTags.cancel")}
                  </Button>
                </DialogClose>
                <Button
                  type="button"
                  data-testid="execution-tags-save"
                  disabled={!canSave}
                  onClick={() => void save()}
                >
                  {status === "saving" ? t("common.saving") : t("pages.executionTags.save")}
                </Button>
              </DialogFooter>
            </DialogContent>
          )}
        </Dialog>
      ) : (
        <span className="text-muted-foreground">{t("pages.executionTags.label")}</span>
      )}
      {tags.length > 0 && (
        <div
          className="scrollbar-thin flex max-h-16 min-w-0 flex-wrap gap-1 overflow-y-auto"
          role="group"
          aria-label={t("pages.executionTags.current")}
          tabIndex={0}
        >
          {badges}
        </div>
      )}
    </div>
  );
}
