import { loadCases, substitute, type SimulationCase } from "./simulation-cases.js";

/** A persisted consumer may replay only the accepted answers of a linear case.
 * The simulator checks refusals and notification order separately. */
export function acceptedReplies(example: SimulationCase, executionId: string) {
  return replies(example, executionId);
}

function replies(example: SimulationCase, executionId: string, rejectedField?: string) {
  return example.steps.flatMap((action) => {
    if ("notify" in action) return [];
    if (!("input" in action)) throw new Error("Unexpected jump in " + example.id);
    if (rejectedField === undefined ? action.reject : action.reject?.field !== rejectedField)
      return [];
    const input = substitute(action.input, "${executionId}", executionId);
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Expected an answer object at " + action.at);
    return [{ at: action.at, input }];
  });
}

export function caseReplies(slug: string, id: string, executionId: string) {
  const example = loadCases(`tests/workflow/cases/${slug}.yaml`).cases.find((c) => c.id === id);
  if (!example) throw new Error(`Missing case ${id} in ${slug}`);
  const actions = acceptedReplies(example, executionId);
  function input(at: string, rejectedField?: string) {
    const source =
      rejectedField === undefined ? actions : replies(example!, executionId, rejectedField);
    const matches = source.filter((a) => a.at === at);
    if (matches.length !== 1) throw new Error(`Expected a single answer at ${at} in ${id}`);
    return matches[0].input;
  }
  return {
    actions,
    input: (at: string) => input(at),
    rejectedInput: (at: string, field: string) => input(at, field),
  };
}
