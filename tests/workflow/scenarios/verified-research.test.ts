import { catalogGraph } from "../../helpers/catalog-graphs.js";

test("the source, evidence and review guides define independent checks", () => {
  const registry = catalogGraph("verified-research").variableRegistry!;
  expect(registry.source_guide.default).toContain("identical plan, sources, method and boundaries");
  expect(registry.evidence_guide.default).toContain("independence and fit for the actual use");
  expect(registry.review_guide.default).toContain("did not produce or repair the work");
  expect(registry.review_guide.default).toContain("access to the primary materials");
});
