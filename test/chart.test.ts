import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

import { parseManifests, renderChart, repoRoot } from "../scripts/helm";
import { DEFAULTS, MODEL_SERVER_CHART_PATH, modelServerValues } from "../src/config";
import { helmSkipReason } from "./support/helm-gate";
import { MOCK_CLIENT_ID } from "./support/mocks";

const skip = helmSkipReason();
const chartDir = join(repoRoot(__dirname), MODEL_SERVER_CHART_PATH);
const values = modelServerValues(MOCK_CLIENT_ID, DEFAULTS);

function render(namespace: string = DEFAULTS.workloadNamespace): any[] {
  const result = renderChart({ chartDir, namespace, values });
  assert.ok(result.ok, result.stderr);
  return parseManifests(result.stdout) as any[];
}

function only(docs: any[], kind: string): any {
  const found = docs.filter((d) => d.kind === kind);
  assert.equal(found.length, 1, `expected one ${kind}`);
  return found[0];
}

function renderError(overrides: object): string {
  const result = renderChart({ chartDir, namespace: "model-serving", values: overrides });
  assert.equal(result.ok, false, "rendering should have failed");
  return result.stderr;
}

describe("model-server chart", { skip }, () => {
  it("passes helm lint --strict", () => {
    const lint = spawnSync("helm", ["lint", chartDir, "--strict", "--set", `workloadIdentity.clientId=${MOCK_CLIENT_ID}`], {
      encoding: "utf8",
    });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
  });

  it("renders three namespaced objects into the release namespace", () => {
    const docs = render("any-namespace");
    assert.deepEqual(docs.map((d) => d.kind).sort(), ["Deployment", "Service", "ServiceAccount"]);
    for (const doc of docs) {
      assert.equal(doc.metadata.namespace, "any-namespace", `${doc.kind} namespace`);
    }
  });

  it("refuses to render without a client ID", () => {
    assert.match(renderError({}), /workloadIdentity\.clientId is required/);
  });

  it("refuses a client ID that is not a GUID", () => {
    assert.match(renderError({ workloadIdentity: { clientId: "not-a-guid" } }), /must be a GUID, got "not-a-guid"/);
  });

  it("refuses an empty service account name", () => {
    const stderr = renderError({ serviceAccount: { name: "" }, workloadIdentity: { clientId: MOCK_CLIENT_ID } });
    assert.match(stderr, /serviceAccount\.name is required/);
  });

  it("pins the image to the chart's appVersion", () => {
    const chart = parse(readFileSync(join(chartDir, "Chart.yaml"), "utf8"));
    const container = only(render(), "Deployment").spec.template.spec.containers[0];
    assert.equal(container.image, `ollama/ollama:${chart.appVersion}`);
    assert.match(chart.appVersion, /^\d+\.\d+\.\d+$/);
  });

  it("drops privileges", () => {
    const pod = only(render(), "Deployment").spec.template.spec;
    assert.equal(pod.securityContext.seccompProfile.type, "RuntimeDefault");
    assert.equal(pod.containers[0].securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(pod.containers[0].securityContext.capabilities.drop, ["ALL"]);
  });

  it("bounds memory and model storage", () => {
    const pod = only(render(), "Deployment").spec.template.spec;
    assert.ok(pod.containers[0].resources.limits.memory);
    assert.ok(pod.containers[0].resources.requests.cpu);
    assert.ok(pod.volumes.find((v: any) => v.name === "models").emptyDir.sizeLimit);
  });

  it("routes the service to the model server's named port", () => {
    const docs = render();
    const service = only(docs, "Service");
    const pod = only(docs, "Deployment").spec.template;
    for (const [key, value] of Object.entries(service.spec.selector)) {
      assert.equal(pod.metadata.labels[key], value, `pod label ${key}`);
    }
    const port = pod.spec.containers[0].ports.find((p: any) => p.name === service.spec.ports[0].targetPort);
    assert.equal(port?.containerPort, 11434);
    assert.equal(service.spec.type, "ClusterIP");
  });
});
