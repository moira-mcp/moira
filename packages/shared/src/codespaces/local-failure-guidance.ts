import type { CodespaceResourceErrorCode } from "./resource-types.js";

/** Both public transports describe the same bounded local refusal; UI localizes its code. */
export const LOCAL_CODESPACE_FAILURE_GUIDANCE: Readonly<
  Record<
    Extract<CodespaceResourceErrorCode, `CODESPACE_LOCAL_${string}`>,
    {
      status: number;
      message: string;
    }
  >
> = Object.freeze({
  CODESPACE_LOCAL_CREATION_UNKNOWN: {
    status: 409,
    message:
      "The local computer cannot confirm creation of this codespace. Collect its original creation and inspect the retained manifest locally. Without a verified VM identity, do not create a replacement or adopt a same-name VM.",
  },
  CODESPACE_LOCAL_STOP_PENDING: {
    status: 409,
    message:
      "Physical shutdown is unconfirmed. Collect the original stop. On the owning computer, run moira-local workspaces and follow the instructions for that exact operation.",
  },
  CODESPACE_LOCAL_SETUP_INCOMPLETE: {
    status: 409,
    message:
      "Guest preparation did not complete. Resume setup of this same known codespace after repairing its reported prerequisite. Preserve its files and collect the original create outcome; do not create a replacement.",
  },
  CODESPACE_LOCAL_PROTOCOL_ERROR: {
    status: 409,
    message:
      "Moira and the local companion could not validate their protocol or saved state. Update the matching server and companion, then check this same codespace again. The physical outcome is not confirmed.",
  },
  CODESPACE_LOCAL_RUNTIME_ERROR: {
    status: 503,
    message:
      "The local VM runtime could not confirm this operation. Check the local computer's runtime diagnostics, then inspect this same codespace before retrying. The physical outcome is not confirmed.",
  },
  CODESPACE_LOCAL_DELETE_APPROVAL_REQUIRED: {
    status: 403,
    message:
      "Ask the owner to confirm deletion of this same codespace in Moira Settings > Local computers.",
  },
});

export function localCodespaceFailureGuidance(code: string):
  | {
      status: number;
      message: string;
    }
  | undefined {
  return Object.hasOwn(LOCAL_CODESPACE_FAILURE_GUIDANCE, code)
    ? LOCAL_CODESPACE_FAILURE_GUIDANCE[code as keyof typeof LOCAL_CODESPACE_FAILURE_GUIDANCE]
    : undefined;
}
