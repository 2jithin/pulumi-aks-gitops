import assert from "node:assert/strict";
import { it } from "node:test";
import * as pulumi from "@pulumi/pulumi";

import { installMocks } from "./support/mocks";

// Runs in its own process (node --test isolates files), so the entry point loads fresh.
it("rejects invalid stack config before creating any resource", async () => {
  pulumi.runtime.setAllConfig({
    "pulumi-aks-gitops:nodeCount": "9",
    "pulumi-aks-gitops:workloadNamespace": "argocd",
  });
  const engine = await installMocks();
  await assert.rejects(import("../src/index.js"), (error: Error) => {
    assert.equal(error.name, "SettingsError");
    assert.match(error.message, /nodeCount "9"/);
    assert.match(error.message, /must differ from argocdNamespace/);
    return true;
  });
  assert.deepEqual(engine.registrations, []);
});
