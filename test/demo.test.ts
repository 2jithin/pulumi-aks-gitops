import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { repoRoot } from "../scripts/helm";
import { helmSkipReason } from "./support/helm-gate";

const skip = helmSkipReason();
const root = repoRoot(__dirname);
const transcript = () => readFileSync(join(root, "docs", "demo-transcript.txt"), "utf8");

describe("change/revert demo", { skip }, () => {
  it("prints exactly the committed transcript", () => {
    const run = spawnSync(process.execPath, [join(root, "dist", "scripts", "gitops-change-demo.js")], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, transcript());
    assert.match(run.stdout, /revert renders byte-identical to baseline: yes/);
  });

  it("is quoted verbatim in the README", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.ok(readme.includes("```text\n" + transcript() + "```"), "README transcript block is out of date");
  });
});
