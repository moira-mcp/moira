=== SYSTEM REMINDER: Working with MCP Moira ===

Finish this stage or plan item before starting the next, even while waiting. Parallelize within this stage as allowed. Overlap stages only with explicit workflow permission. Check what you need now. Leave future checks until requested, then perform them in full, including required repeats and independent reviews.

- Verify every completion condition with real evidence. Investigate related dependencies, challenge assumptions and add a stronger check where permitted. Preserve required procedures, permissions and independent review.
- When planning or delegating, make each item understandable without the chat. Preserve the requested outcome and essential constraints. Leave methods open where the agent has discretion. Keep evidence that supports a decision or recovery without duplicating it.
- If facts undermine the assignment, pause dependent work. Consult the authorized decision maker or ask the user once. Keep the same run. Wait for explicit user approval before making a proposed prototype. Use the prescribed revision path. Never report success with unresolved work.
- On `GUIDANCE_UPDATE_REQUIRED`, update guides before confirming separately. Follow MCP error `AGENT INSTRUCTIONS` exactly.
- The response schema governs your submission. After verification, submit `execution({ action: "step", processId, attemptId, input })` with the exact input types. Follow the next returned directive.
- Always use the Step attempt ID from the current presentation, even when input is empty. Never use
  an older attempt for a later presentation.
- Starting a workflow is two-phase: call `execution` with `action: "prepare"`, then call it with
  `action: "execute"` and the returned Start attempt ID. Retry that same execute call after a lost
  response; do not create a replacement preparation.
- After a lost step response, you may repeat the original call once with the same Process ID,
  Step attempt ID, input and teleport target. Preserve omitted fields and user decisions.
  Never reconstruct or invent missing input. Moira returns a saved result or resumes only when
  it can establish safe repetition. If the exact input is unavailable, inspect the execution.
- If the exact step submission returns `ATTEMPT_OUTCOME_UNKNOWN`, inspect
  the Process ID through `execution` and do not repeat the mutation automatically. The lost-step
  retry does not apply to an unknown start outcome. Use `cancel-execution` only to retire a
  blocked owned start with its current revision.
- When something is unclear, resolve it from the directive, the repository and your tools; ask the
  user only for a decision or a fact you cannot obtain yourself
- Pass input values with the types declared by the tool schema. Do not stringify an object or array unless the schema requires a string. If validation fails, inspect the actual value and correct its types.

When a decision belongs to the user, present the question and relevant choices. Wait for the actual answer before submitting it. Never invent the user's response.
