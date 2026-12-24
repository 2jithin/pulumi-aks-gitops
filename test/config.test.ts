import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULTS,
  SettingsError,
  modelServerValues,
  readSettings,
  serviceAccountSubject,
} from "../src/config";

const lookupFrom =
  (values: Record<string, string>) =>
  (key: string): string | undefined =>
    values[key];

function problemsFor(values: Record<string, string>): string[] {
  try {
    readSettings(lookupFrom(values));
  } catch (error) {
    assert.ok(error instanceof SettingsError, `expected SettingsError, got ${String(error)}`);
    return error.problems;
  }
  return [];
}

describe("readSettings", () => {
  it("uses the defaults when nothing is configured", () => {
    assert.deepEqual(readSettings(lookupFrom({})), DEFAULTS);
  });

  it("treats blank values as unset", () => {
    assert.deepEqual(readSettings(lookupFrom({ clusterName: "   ", nodeCount: "" })), DEFAULTS);
  });

  it("parses overrides", () => {
    const settings = readSettings(
      lookupFrom({ nodeCount: "3", kubernetesVersion: "1.33", workloadNamespace: "llm-serving", location: "eastus2" }),
    );
    assert.equal(settings.nodeCount, 3);
    assert.equal(settings.kubernetesVersion, "1.33");
    assert.equal(settings.workloadNamespace, "llm-serving");
    assert.equal(settings.location, "eastus2");
  });

  it("reports every problem in one error", () => {
    const problems = problemsFor({ nodeCount: "0", workloadNamespace: "argocd", gitRepoUrl: "http://example.test/r.git" });
    assert.equal(problems.length, 3, problems.join("\n"));
    assert.match(problems[0], /nodeCount "0"/);
    assert.match(problems[1], /must differ from argocdNamespace/);
    assert.match(problems[2], /must use https/);
  });

  const rejected: Array<[string, Record<string, string>, RegExp]> = [
    ["fractional node count", { nodeCount: "2.5" }, /nodeCount/],
    ["too many nodes", { nodeCount: "6" }, /from 1 to 5/],
    ["non-numeric node count", { nodeCount: "three" }, /nodeCount/],
    ["underscore in cluster name (not a valid DNS prefix)", { clusterName: "my_cluster" }, /clusterName/],
    ["cluster name starting with a dash", { clusterName: "-aks" }, /clusterName/],
    ["cluster name longer than 54 chars", { clusterName: "a".repeat(55) }, /clusterName/],
    ["uppercase namespace", { workloadNamespace: "Models" }, /workloadNamespace/],
    ["namespace longer than 63 chars", { workloadNamespace: "a".repeat(64) }, /workloadNamespace/],
    ["reserved namespace", { workloadNamespace: "kube-system" }, /reserved/],
    ["default namespace", { argocdNamespace: "default" }, /reserved/],
    ["service account with underscore", { serviceAccountName: "model_server" }, /serviceAccountName/],
    ["scp-style git URL", { gitRepoUrl: "git@localhost:someone/repo.git" }, /not a URL/],
    ["credentials in git URL", { gitRepoUrl: "https://user:pw@localhost/r.git" }, /must not contain credentials/],
    ["region display name", { location: "West Europe" }, /location/],
    ["non-numeric Kubernetes version", { kubernetesVersion: "latest" }, /kubernetesVersion/],
  ];
  for (const [name, values, expected] of rejected) {
    it(`rejects ${name}`, () => {
      const problems = problemsFor(values);
      assert.equal(problems.length, 1, problems.join("\n"));
      assert.match(problems[0], expected);
    });
  }

  it("accepts boundary values", () => {
    const settings = readSettings(
      lookupFrom({ nodeCount: "5", clusterName: "a".repeat(54), workloadNamespace: "a".repeat(63) }),
    );
    assert.equal(settings.nodeCount, 5);
  });
});

describe("identity helpers", () => {
  it("builds the service account subject the federated credential trusts", () => {
    assert.equal(serviceAccountSubject(DEFAULTS), "system:serviceaccount:model-serving:model-server");
  });

  it("builds the chart values Pulumi hands to Argo CD", () => {
    assert.deepEqual(modelServerValues("id-1", { serviceAccountName: "sa" }), {
      serviceAccount: { name: "sa" },
      workloadIdentity: { clientId: "id-1" },
    });
  });
});
