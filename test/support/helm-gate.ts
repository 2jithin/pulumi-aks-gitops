import { helmAvailable } from "../../scripts/helm";

/**
 * Helm-based tests skip when helm is not installed, so `npm test` works on a
 * bare machine. CI sets REQUIRE_HELM=1, which turns a missing helm into a failure.
 */
export function helmSkipReason(): string | false {
  if (helmAvailable()) {
    return false;
  }
  if (process.env.REQUIRE_HELM === "1") {
    throw new Error("REQUIRE_HELM=1 but helm is not on PATH");
  }
  return "helm is not on PATH (set REQUIRE_HELM=1 to fail instead of skipping)";
}
