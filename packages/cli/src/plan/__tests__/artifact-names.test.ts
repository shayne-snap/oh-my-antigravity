import assert from "node:assert/strict";
import test from "node:test";
import {
  matchingTestSpecFileName,
  parsePlanningArtifactFileName,
  selectLatestPlanningArtifactPath,
  selectMatchingTestSpecsForPrd,
  slugifyPlanName,
} from "../artifact-names.js";

test("planning artifact names parse timestamped PRD and matching test specs", () => {
    const parsed = parsePlanningArtifactFileName(".omagy/plans/prd-20260522T010203Z-auth-flow.md");
    assert.deepEqual(parsed, { kind: "prd", timestamp: "20260522T010203Z", slug: "auth-flow" });
    assert.equal(
      matchingTestSpecFileName(".omagy/plans/prd-20260522T010203Z-auth-flow.md"),
      "test-spec-20260522T010203Z-auth-flow.md",
    );
});

test("planning artifact names select the newest timestamped artifact", () => {
    assert.equal(
      selectLatestPlanningArtifactPath([
        ".omagy/plans/prd-alpha.md",
        ".omagy/plans/prd-20260522T010203Z-alpha.md",
        ".omagy/plans/prd-20260523T010203Z-alpha.md",
      ]),
      ".omagy/plans/prd-20260523T010203Z-alpha.md",
    );
});

test("planning artifact names match timestamped test specs exactly", () => {
    assert.deepEqual(
      selectMatchingTestSpecsForPrd(".omagy/plans/prd-20260522T010203Z-alpha.md", [
        ".omagy/plans/test-spec-alpha.md",
        ".omagy/plans/test-spec-20260522T010203Z-alpha.md",
        ".omagy/plans/test-spec-20260523T010203Z-alpha.md",
      ]),
      [".omagy/plans/test-spec-20260522T010203Z-alpha.md"],
    );
});

test("planning artifact names parse timestamped plan drafts", () => {
  assert.deepEqual(parsePlanningArtifactFileName(".omagy/drafts/plan-draft-20260522T010203Z-auth-flow.md"), {
    kind: "plan-draft",
    timestamp: "20260522T010203Z",
    slug: "auth-flow",
  });
});

test("planning artifact names slugify plan names conservatively", () => {
  assert.equal(slugifyPlanName("Add OAuth Login!"), "add-oauth-login");
});
