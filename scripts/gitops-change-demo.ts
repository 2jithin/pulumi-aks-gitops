/**
 * Shows what a GitOps change and its revert do to the rendered manifests.
 *
 * It copies the chart to a scratch directory, edits one line
 * (1 -> 2 replicas), restores it, and renders each state with `helm template`,
 * which is the same rendering step Argo CD performs. This is rendered
 * evidence, not a live rollout: no cluster is involved.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTwoFilesPatch } from "diff";

import { DEFAULTS, MODEL_SERVER_CHART_PATH, modelServerValues } from "../src/config";
import { identityFromManifest } from "../src/ownership";
import { RELEASE_NAME, parseManifests, renderChart, repoRoot } from "./helm";

const DEMO_CLIENT_ID = "00000000-0000-0000-0000-000000000000";
const BEFORE = "replicaCount: 1";
const AFTER = "replicaCount: 2";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function render(chartDir: string): string {
  const result = renderChart({
    chartDir,
    namespace: DEFAULTS.workloadNamespace,
    values: modelServerValues(DEMO_CLIENT_ID, DEFAULTS),
  });
  if (!result.ok) {
    throw new Error(`helm template failed:\n${result.stderr}`);
  }
  return result.stdout;
}

function patch(oldName: string, newName: string, oldText: string, newText: string): string {
  return createTwoFilesPatch(oldName, newName, oldText, newText, undefined, undefined, { context: 2 })
    .split("\n")
    .filter((line) => !line.startsWith("====") && !line.startsWith("Index:"))
    .join("\n")
    .trimEnd();
}

function replaceExactlyOnce(text: string, from: string, to: string): string {
  const count = text.split(from).length - 1;
  if (count !== 1) {
    throw new Error(`expected "${from}" exactly once in values.yaml, found ${count}`);
  }
  return text.replace(from, to);
}

function main(): void {
  const scratch = mkdtempSync(join(tmpdir(), "gitops-demo-"));
  try {
    const chartDir = join(scratch, "model-server");
    cpSync(join(repoRoot(), MODEL_SERVER_CHART_PATH), chartDir, { recursive: true });
    const valuesFile = join(chartDir, "values.yaml");
    const valuesPath = `${MODEL_SERVER_CHART_PATH}/values.yaml`;

    const original = readFileSync(valuesFile, "utf8");
    const changed = replaceExactlyOnce(original, BEFORE, AFTER);

    const baseline = render(chartDir);
    writeFileSync(valuesFile, changed);
    const afterChange = render(chartDir);
    writeFileSync(valuesFile, original);
    const afterRevert = render(chartDir);
    if (afterChange === baseline) {
      throw new Error("Changing replicaCount did not change the rendered manifests");
    }

    const objects = parseManifests(baseline)
      .map(identityFromManifest)
      .filter((r) => r !== undefined)
      .map((r) => `${r.kind}/${r.name}`);

    console.log("GitOps change and revert, rendered with helm template");
    console.log("(rendered evidence, not a live rollout: no cluster is involved)");
    console.log(`chart ${MODEL_SERVER_CHART_PATH}, release ${RELEASE_NAME}, namespace ${DEFAULTS.workloadNamespace}`);
    console.log("");
    console.log(`[1] baseline  rendered ${objects.length} objects, sha256 ${sha256(baseline)}`);
    console.log(`    ${objects.join("  ")}`);
    console.log("");
    console.log("[2] edit      scale the model server from 1 to 2 replicas");
    console.log(patch(`a/${valuesPath}`, `b/${valuesPath}`, original, changed));
    console.log(`    rendered sha256 ${sha256(afterChange)}; rendered manifest diff:`);
    console.log(patch("rendered/baseline.yaml", "rendered/changed.yaml", baseline, afterChange));
    console.log("");
    console.log("[3] revert    restore the original values file");
    console.log(`    rendered sha256 ${sha256(afterRevert)}`);
    console.log("");

    const identical = afterRevert === baseline;
    console.log(`revert renders byte-identical to baseline: ${identical ? "yes" : "NO"}`);
    if (!identical) {
      process.exitCode = 1;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main();
