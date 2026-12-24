import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as pulumi from "@pulumi/pulumi";

import {
  MOCK_CLIENT_ID,
  MOCK_ISSUER_URL,
  MockedEngine,
  TYPES,
  installMocks,
  onlyRegistration,
  resolve,
} from "./support/mocks";

let engine: MockedEngine;
let stack: Record<string, unknown>;

async function untilRegistered(count: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (engine.registrations.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`only ${engine.registrations.length} of ${count} resources registered`);
    }
    await new Promise((done) => setTimeout(done, 10));
  }
}

before(async () => {
  pulumi.runtime.setAllConfig({
    "pulumi-aks-gitops:workloadNamespace": "llm-serving",
    "pulumi-aks-gitops:nodeCount": "2",
  });
  engine = await installMocks();
  // import() of a CommonJS module: `default` is module.exports, i.e. exactly the stack outputs.
  stack = { ...(await import("../src/index.js")).default };
  await untilRegistered(8);
});

describe("Pulumi entry point (src/index.ts)", () => {
  it("exports the stack outputs and nothing secret", async () => {
    assert.deepEqual(Object.keys(stack).sort(), [
      "argocdApplication",
      "argocdNamespace",
      "clusterName",
      "oidcIssuerUrl",
      "resourceGroupName",
      "workloadIdentityClientId",
      "workloadNamespace",
    ]);
    assert.equal(await resolve(stack.clusterName as pulumi.Output<string>), "mycompany-ai-aks");
    assert.equal(await resolve(stack.resourceGroupName as pulumi.Output<string>), "mycompany-ai-aks-rg");
    assert.equal(await resolve(stack.oidcIssuerUrl as pulumi.Output<string>), MOCK_ISSUER_URL);
    assert.equal(await resolve(stack.workloadIdentityClientId as pulumi.Output<string>), MOCK_CLIENT_ID);
    assert.equal(await resolve(stack.argocdApplication as pulumi.Output<string>), "model-server");
    assert.equal(stack.argocdNamespace, "argocd");
    assert.equal(stack.workloadNamespace, "llm-serving");
  });

  it("applies stack config to every resource that depends on it", () => {
    const fic = onlyRegistration(engine, TYPES.federatedCredential).inputs;
    const app = onlyRegistration(engine, TYPES.application).inputs;
    const cluster = onlyRegistration(engine, TYPES.cluster).inputs;
    assert.equal(fic.subject, "system:serviceaccount:llm-serving:model-server");
    assert.equal(app.spec.destination.namespace, "llm-serving");
    assert.equal(cluster.agentPoolProfiles[0].count, 2);
  });
});
