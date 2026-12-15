/** Shared by newly recorded conflicts and the current operator-facing status. */
export function workflowReconciliationInstruction({
  owner,
  slug,
}: {
  owner: string;
  slug: string;
}) {
  return (
    `Have an administrator inspect the current and incoming candidates for ${owner}/${slug} ` +
    "and the previous managed state if present. Preserve intentional user edits. " +
    "When MCP is available, use Workflow Management Flow (WMF) for a semantic merge " +
    "and the workflow reconciliation actions to inspect and resolve the conflict. " +
    "If startup is blocked, follow the installation's catalog recovery procedure. " +
    "Submit an explicit selection with the reviewed revision and a rationale."
  );
}
