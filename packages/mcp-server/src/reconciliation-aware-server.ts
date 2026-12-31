export type ReconciliationNoticeProvider = () => string | null;

export function buildReconciliationAwareInstructions(
  systemPrompt: string | undefined,
  getNotice: ReconciliationNoticeProvider,
): string | undefined {
  return [getNotice(), systemPrompt].filter(Boolean).join("\n\n") || undefined;
}
