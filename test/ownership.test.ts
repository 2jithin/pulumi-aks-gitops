import assert from "node:assert/strict";
import { join } from "node:path";
import { before, describe, it } from "node:test";

import { parseManifests, renderChart, repoRoot } from "../scripts/helm";
import { DEFAULTS, MODEL_SERVER_CHART_PATH } from "../src/config";
import { ResourceIdentity, identityFromManifest, identityKey, ownershipViolations } from "../src/ownership";
import { createPlatform } from "../src/platform";
import { helmSkipReason } from "./support/helm-gate";
import {
  MOCK_CLIENT_ID,
  MockedEngine,
  Registration,
  TYPES,
  installMocks,
  onlyRegistration,
  pulumiKubernetesIdentities,
  settle,
} from "./support/mocks";

const skip = helmSkipReason();
const chartDir = join(repoRoot(__dirname), MODEL_SERVER_CHART_PATH);
const boundary = { argocdNamespace: DEFAULTS.argocdNamespace, workloadNamespace: DEFAULTS.workloadNamespace };

let engine: MockedEngine;

before(async () => {
  engine = await installMocks();
  await settle(createPlatform(DEFAULTS));
});

interface ArgoView {
  identities: ResourceIdentity[];
  manifests: any[];
}

/**
 * What Argo CD would manage for an Application Pulumi registered: the chart
 * rendered with the Application's values into its destination namespace, plus
 * that namespace itself when CreateNamespace=true.
 */
function argoManaged(app: Registration["inputs"]): ArgoView {
  const namespace: string = app.spec.destination.namespace;
  const result = renderChart({ chartDir, namespace, values: app.spec.source.helm.valuesObject });
  assert.ok(result.ok, result.stderr);
  const manifests = parseManifests(result.stdout) as any[];
  const identities = manifests.map(identityFromManifest).filter((r) => r !== undefined);
  if (app.spec.syncPolicy.syncOptions.includes("CreateNamespace=true")) {
    identities.push({ group: "", kind: "Namespace", name: namespace });
  }
  return { identities, manifests };
}

const keys = (identities: ResourceIdentity[]) => identities.map(identityKey).sort();

describe("ownership boundary: Pulumi mocks vs. the chart Argo CD renders", { skip }, () => {
  it("lists what each tool manages", () => {
    const argo = argoManaged(onlyRegistration(engine, TYPES.application).inputs);
    assert.deepEqual(keys(pulumiKubernetesIdentities(engine)), [
      "argoproj.io/Application/argocd/model-server",
      "core/Namespace/(cluster)/argocd",
      "helm.sh/Release/argocd/argocd",
    ]);
    assert.deepEqual(keys(argo.identities), [
      "apps/Deployment/model-serving/model-server",
      "core/Namespace/(cluster)/model-serving",
      "core/Service/model-serving/model-server",
      "core/ServiceAccount/model-serving/model-server",
    ]);
  });

  it("finds no object managed by both, and none on the wrong side", () => {
    const argo = argoManaged(onlyRegistration(engine, TYPES.application).inputs);
    assert.deepEqual(ownershipViolations(pulumiKubernetesIdentities(engine), argo.identities, boundary), []);
  });

  it("negative control: catches Pulumi also creating the workload namespace", () => {
    const argo = argoManaged(onlyRegistration(engine, TYPES.application).inputs);
    const pulumiOwned = [...pulumiKubernetesIdentities(engine), { group: "", kind: "Namespace", name: "model-serving" }];
    const violations = ownershipViolations(pulumiOwned, argo.identities, boundary);
    assert.deepEqual(violations, [
      "core/Namespace/(cluster)/model-serving is managed by both Pulumi and Argo CD",
      'Pulumi manages namespace "model-serving", which belongs to Argo CD',
    ]);
  });

  it("negative control: catches an Application whose destination is the argocd namespace", () => {
    const app = structuredClone(onlyRegistration(engine, TYPES.application).inputs);
    app.spec.destination.namespace = "argocd";
    const argo = argoManaged(app);
    const violations = ownershipViolations(pulumiKubernetesIdentities(engine), argo.identities, boundary);
    assert.ok(violations.includes("core/Namespace/(cluster)/argocd is managed by both Pulumi and Argo CD"), violations.join("\n"));
    for (const kind of ["Deployment", "Service", "ServiceAccount"]) {
      assert.ok(
        violations.some((v) => v.includes(`/${kind}/argocd/model-server, outside "model-serving"`)),
        `${kind} not flagged:\n${violations.join("\n")}`,
      );
    }
  });

  it("the service account Argo CD creates is the one the federated credential trusts", () => {
    const argo = argoManaged(onlyRegistration(engine, TYPES.application).inputs);
    const sa = argo.manifests.find((m) => m.kind === "ServiceAccount");
    const deployment = argo.manifests.find((m) => m.kind === "Deployment");
    const fic = onlyRegistration(engine, TYPES.federatedCredential).inputs;

    assert.equal(`system:serviceaccount:${sa.metadata.namespace}:${sa.metadata.name}`, fic.subject);
    assert.equal(sa.metadata.annotations["azure.workload.identity/client-id"], MOCK_CLIENT_ID);
    assert.equal(deployment.spec.template.spec.serviceAccountName, sa.metadata.name);
    assert.equal(deployment.spec.template.metadata.labels["azure.workload.identity/use"], "true");
  });
});

describe("ownershipViolations rules", () => {
  const pulumiOwned: ResourceIdentity[] = [{ group: "", kind: "Namespace", name: "argocd" }];
  const deployment: ResourceIdentity = { group: "apps", kind: "Deployment", namespace: "model-serving", name: "m" };

  it("accepts a clean split", () => {
    assert.deepEqual(ownershipViolations(pulumiOwned, [deployment], boundary), []);
  });

  it("rejects cluster-scoped objects from the workload chart", () => {
    const clusterRole = { group: "rbac.authorization.k8s.io", kind: "ClusterRole", name: "model-server" };
    assert.deepEqual(ownershipViolations(pulumiOwned, [clusterRole], boundary), [
      'Argo CD would manage rbac.authorization.k8s.io/ClusterRole/(cluster)/model-server, outside "model-serving"',
    ]);
  });

  it("rejects Pulumi objects inside the workload namespace", () => {
    const configMap = { group: "", kind: "ConfigMap", namespace: "model-serving", name: "settings" };
    assert.deepEqual(ownershipViolations([...pulumiOwned, configMap], [deployment], boundary), [
      'Pulumi manages core/ConfigMap/model-serving/settings inside "model-serving"',
    ]);
  });

  it("rejects a shared namespace", () => {
    const shared = { argocdNamespace: "platform", workloadNamespace: "platform" };
    assert.ok(ownershipViolations([], [], shared).includes('Argo CD and the workload share namespace "platform"'));
  });
});

describe("identityFromManifest", () => {
  it("reads core, grouped and cluster-scoped objects", () => {
    assert.deepEqual(identityFromManifest({ apiVersion: "v1", kind: "Service", metadata: { name: "s", namespace: "n" } }), {
      group: "",
      kind: "Service",
      namespace: "n",
      name: "s",
    });
    assert.deepEqual(identityFromManifest({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "d" } }), {
      group: "apps",
      kind: "Deployment",
      namespace: undefined,
      name: "d",
    });
  });

  it("skips empty documents and rejects non-objects", () => {
    assert.equal(identityFromManifest(null), undefined);
    assert.throws(() => identityFromManifest({ kind: "Service" }), /Not a Kubernetes object/);
  });
});
