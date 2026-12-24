import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseAllDocuments } from "yaml";

/** Argo CD renders the chart with this release name (spec.source.helm.releaseName). */
export const RELEASE_NAME = "model-server";

/** Walks up from `start` to the directory holding Pulumi.yaml, so code works from src/ and dist/. */
export function repoRoot(start: string = __dirname): string {
  let dir = start;
  while (!existsSync(join(dir, "Pulumi.yaml"))) {
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Pulumi.yaml not found above ${start}`);
    }
    dir = parent;
  }
  return dir;
}

export function helmAvailable(): boolean {
  const result = spawnSync("helm", ["version", "--short"], { encoding: "utf8" });
  return result.status === 0;
}

export interface RenderOptions {
  chartDir: string;
  namespace: string;
  values?: object;
}

export interface RenderResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Runs `helm template` the way Argo CD does: release name fixed, namespace = Application destination. */
export function renderChart(options: RenderOptions): RenderResult {
  const scratch = mkdtempSync(join(tmpdir(), "model-server-values-"));
  try {
    const args = ["template", RELEASE_NAME, options.chartDir, "--namespace", options.namespace];
    if (options.values) {
      const valuesFile = join(scratch, "values.json");
      writeFileSync(valuesFile, JSON.stringify(options.values));
      args.push("--values", valuesFile);
    }
    const result = spawnSync("helm", args, { encoding: "utf8" });
    if (result.error) {
      throw result.error;
    }
    return { ok: result.status === 0, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function parseManifests(text: string): unknown[] {
  return parseAllDocuments(text)
    .map((doc) => {
      if (doc.errors.length > 0) {
        throw doc.errors[0];
      }
      return doc.toJS() as unknown;
    })
    .filter((doc) => doc !== null && doc !== undefined);
}
