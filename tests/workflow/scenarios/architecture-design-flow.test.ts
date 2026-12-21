import { catalogGraph } from "../../helpers/catalog-graphs.js";

test("architecture design excludes unrelated campaign and retry settings", () => {
  const definition = JSON.stringify(catalogGraph("architecture-design-flow"));
  expect(definition).not.toContain("campaign method");
  expect(definition).not.toContain("issues_count");
  expect(definition).not.toContain("max_fix_iterations");
});
