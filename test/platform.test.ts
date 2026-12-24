import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as pulumi from "@pulumi/pulumi";

import { ARGOCD_CHART_REPO, ARGOCD_CHART_VERSION, DEFAULTS, MODEL_SERVER_CHART_PATH } from "../src/config";
import { ARGOCD_CASCADE_FINALIZER, createPlatform } from "../src/platform";
import {
  CREDENTIALS_TOKEN,
  MOCK_CLIENT_ID,
  MOCK_ISSUER_URL,
  MOCK_KUBECONFIG,
  MockedEngine,
  TYPES,
  installMocks,
  onlyRegistration,
  resolve,
  settle,
} from "./support/mocks";

let engine: MockedEngine;
let oidcIssuerUrl: string;

before(async () => {
  engine = await installMocks();
  const platform = createPlatform(DEFAULTS);
  await settle(platform);
  oidcIssuerUrl = await resolve(platform.oidcIssuerUrl);
});

describe("Azure resources", () => {
  it("creates exactly the expected resource types", () => {
    const types = engine.registrations.map((r) => r.type).sort();
    assert.deepEqual(types, [
      TYPES.cluster,
      TYPES.federatedCredential,
      TYPES.identity,
      TYPES.resourceGroup,
      TYPES.application,
      TYPES.namespace,
      TYPES.helmRelease,
      TYPES.kubeProvider,
    ].sort());
  });

  it("enables the OIDC issuer and workload identity on AKS", () => {
    const { inputs } = onlyRegistration(engine, TYPES.cluster);
    assert.equal(inputs.oidcIssuerProfile.enabled, true);
    assert.equal(inputs.securityProfile.workloadIdentity.enabled, true);
    assert.equal(inputs.identity.type, "SystemAssigned");
    assert.equal(inputs.enableRBAC, true);
  });

  it("sizes the cluster from settings on the free control-plane tier", () => {
    const { inputs } = onlyRegistration(engine, TYPES.cluster);
    assert.equal(inputs.resourceName, DEFAULTS.clusterName);
    assert.equal(inputs.dnsPrefix, DEFAULTS.clusterName);
    assert.equal(inputs.location, DEFAULTS.location);
    assert.deepEqual(inputs.sku, { name: "Base", tier: "Free" });
    assert.equal(inputs.agentPoolProfiles.length, 1);
    assert.equal(inputs.agentPoolProfiles[0].mode, "System");
    assert.equal(inputs.agentPoolProfiles[0].count, DEFAULTS.nodeCount);
    assert.equal(inputs.agentPoolProfiles[0].vmSize, DEFAULTS.nodeVmSize);
  });

  it("federates the identity with exactly one service account", () => {
    const fic = onlyRegistration(engine, TYPES.federatedCredential).inputs;
    const identity = onlyRegistration(engine, TYPES.identity).inputs;
    assert.equal(fic.issuer, MOCK_ISSUER_URL);
    assert.equal(fic.subject, "system:serviceaccount:model-serving:model-server");
    assert.deepEqual(fic.audiences, ["api://AzureADTokenExchange"]);
    assert.equal(fic.resourceName, identity.resourceName);
    assert.equal(oidcIssuerUrl, MOCK_ISSUER_URL);
  });

  it("grants the identity no Azure roles", () => {
    const roleAssignments = engine.registrations.filter((r) => r.type.includes(":authorization:"));
    assert.deepEqual(roleAssignments, []);
  });
});

describe("Kubernetes resources", () => {
  it("connects with the AKS user kubeconfig, fetched once and kept secret", () => {
    assert.deepEqual(engine.calls, [CREDENTIALS_TOKEN]);
    const { inputs } = onlyRegistration(engine, TYPES.kubeProvider);
    // The engine receives secrets wrapped in a signed envelope, so state files store them encrypted.
    assert.deepEqual(inputs.kubeconfig, {
      [pulumi.runtime.specialSigKey]: pulumi.runtime.specialSecretSig,
      value: MOCK_KUBECONFIG,
    });
  });

  it("sends every Kubernetes resource through the AKS provider", () => {
    const k8s = engine.registrations.filter((r) => r.type.startsWith("kubernetes:"));
    assert.equal(k8s.length, 3);
    for (const r of k8s) {
      assert.match(r.provider ?? "", /::pulumi:providers:kubernetes::aks::/, `${r.type} uses ${r.provider}`);
    }
  });

  it("installs the pinned Argo CD chart into its own namespace", () => {
    const ns = onlyRegistration(engine, TYPES.namespace).inputs;
    const release = onlyRegistration(engine, TYPES.helmRelease).inputs;
    assert.equal(ns.metadata.name, "argocd");
    assert.equal(release.chart, "argo-cd");
    assert.equal(release.version, ARGOCD_CHART_VERSION);
    assert.match(release.version, /^\d+\.\d+\.\d+$/, "chart version must be exact, not a range");
    assert.equal(release.repositoryOpts.repo, ARGOCD_CHART_REPO);
    assert.equal(release.namespace, "argocd");
    assert.equal(release.createNamespace, false);
    assert.equal(release.values.dex.enabled, false);
    assert.equal(release.values.notifications.enabled, false);
  });

  it("points Argo CD at the chart in Git and passes the identity's client ID", () => {
    const app = onlyRegistration(engine, TYPES.application).inputs;
    assert.equal(app.metadata.name, "model-server");
    assert.equal(app.metadata.namespace, "argocd");
    assert.deepEqual(app.metadata.finalizers, [ARGOCD_CASCADE_FINALIZER]);
    assert.equal(app.spec.source.repoURL, DEFAULTS.gitRepoUrl);
    assert.equal(app.spec.source.targetRevision, DEFAULTS.gitRevision);
    assert.equal(app.spec.source.path, MODEL_SERVER_CHART_PATH);
    assert.equal(app.spec.source.helm.releaseName, "model-server");
    assert.deepEqual(app.spec.source.helm.valuesObject, {
      serviceAccount: { name: "model-server" },
      workloadIdentity: { clientId: MOCK_CLIENT_ID },
    });
  });

  it("lets Argo CD create, prune and self-heal the workload namespace", () => {
    const { spec } = onlyRegistration(engine, TYPES.application).inputs;
    assert.equal(spec.destination.server, "https://kubernetes.default.svc");
    assert.equal(spec.destination.namespace, "model-serving");
    assert.deepEqual(spec.syncPolicy.automated, { prune: true, selfHeal: true });
    assert.deepEqual(spec.syncPolicy.syncOptions, ["CreateNamespace=true"]);
  });
});
