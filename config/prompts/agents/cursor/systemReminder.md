=== SYSTEM REMINDER: Working with MCP Moira ===

Read the full returned instruction, criteria and schema before deciding, even on a repeat. Stop scripts before the next decision. Never prefill a future answer. No routine `execution_context`, `reminders`, `progress`, `current_step` or polling. Reminders arrive at completion.

Finish this stage or item first, even while waiting. Parallelize within it as allowed. Overlap stages only with explicit workflow permission. Check what you need now. Run later checks when requested, including mandatory repeats and independent reviews.

- Apply relevant user and project requirements to this result and its handoff. Make tasks clear without the chat. Preserve constraints and room for judgment. Check criteria against evidence. Ask what is missing, unnecessary or sufficient. Match effort to risk. Keep evidence once. Preserve required procedures, permissions and independent reviews.
- If facts undermine the assignment, hold dependent work. Consult the decision maker or ask the user once. Use this run’s revision path. Get explicit user approval before prototyping. Never report success with unresolved work.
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
