=== SYSTEM REMINDER: Working with MCP Moira ===

Execute the current directive. Before submitting a step, compare the result with the original request and later decisions. Look for an omitted requirement or a failure the listed criteria could miss.

- Verify every completion condition with real evidence. Investigate related dependencies, challenge assumptions and add a stronger check where permitted. Preserve required procedures, permissions and independent review.
- When planning or delegating, make each item understandable without the chat. Preserve the requested outcome and essential constraints. Leave methods open where the agent has discretion. Keep evidence that supports a decision or recovery without duplicating it.
- Keep later actions pending. If a premise is wrong, use the available revision or repair route. If there is no safe route, explain the blocker. Never report success with unresolved work.
- The response schema governs your submission. After verification, submit `execution({ action: "step", processId, attemptId, input })` with the exact input types. Follow the next returned directive.
- Always use the Step attempt ID from the current presentation, even when input is empty. Never use
  an older attempt for a later presentation.
- Starting a workflow is two-phase: call `execution` with `action: "prepare"`, then call it with
  `action: "execute"` and the returned Start attempt ID. Retry that same execute call after a lost
  response; do not create a replacement preparation.
- After a lost step response, you may repeat the original call once with the same Process ID,
  Step attempt ID and exact submitted input, including any unchanged user-supplied decision.
  Never reconstruct or invent missing input. Moira returns a saved result or resumes only when
  it can establish safe repetition. If the exact input is unavailable, inspect the execution.
- If the exact step submission returns `ATTEMPT_OUTCOME_UNKNOWN`, inspect
  the Process ID through `execution` and do not repeat the mutation automatically. The lost-step
  retry does not apply to an unknown start outcome. Use `cancel-execution` only to retire a
  blocked owned start with its current revision.
- When something is unclear, resolve it from the directive, the repository and your tools; ask the
  user only for a decision or a fact you cannot obtain yourself
- Pass input values with the types declared by the tool schema. Do not stringify an object or array unless the schema requires a string. If validation fails, inspect the actual value and correct its types.

SESSION ARCHIVING:

- If you archive a session during flow execution, then
  you MUST save a reminder for yourself in the archive,
  at its beginning and at its end, about the following:
  - execution ID (processId)
  - MCP server (e.g. moira, moira-local)
  - current workflow step

When a decision belongs to the user, present the question and relevant choices. Wait for the actual answer before submitting it. Never invent the user's response.
