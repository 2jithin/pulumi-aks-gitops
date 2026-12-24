import * as pulumi from "@pulumi/pulumi";

import type { ResourceIdentity } from "../../src/ownership";
import type { Platform } from "../../src/platform";

// The nil GUID: valid in form, obviously not a real identity.
export const MOCK_CLIENT_ID = "00000000-0000-0000-0000-000000000000";
export const MOCK_ISSUER_URL = "https://oidc.example.test/mock-tenant/mock-issuer/";
export const MOCK_KUBECONFIG = "apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n";
export const CREDENTIALS_TOKEN = "azure-native:containerservice:listManagedClusterUserCredentials";

export const TYPES = {
  resourceGroup: "azure-native:resources:ResourceGroup",
  cluster: "azure-native:containerservice:ManagedCluster",
  identity: "azure-native:managedidentity:UserAssignedIdentity",
  federatedCredential: "azure-native:managedidentity:FederatedIdentityCredential",
  kubeProvider: "pulumi:providers:kubernetes",
  namespace: "kubernetes:core/v1:Namespace",
  helmRelease: "kubernetes:helm.sh/v3:Release",
  application: "kubernetes:argoproj.io/v1alpha1:Application",
} as const;

export interface Registration {
  type: string;
  name: string;
  // Plain JSON recorded from the engine; each test asserts the shape it reads.
  inputs: Record<string, any>;
  provider?: string;
}

export interface MockedEngine {
  registrations: Registration[];
  calls: string[];
}

/** Outputs AKS and Entra ID would fill in after creation. */
function mockState(type: string, name: string, inputs: Record<string, unknown>): Record<string, unknown> {
  switch (type) {
    case TYPES.resourceGroup:
      return { ...inputs, name: inputs.resourceGroupName };
    case TYPES.cluster:
      return {
        ...inputs,
        name: inputs.resourceName,
        oidcIssuerProfile: { ...(inputs.oidcIssuerProfile as object), issuerURL: MOCK_ISSUER_URL },
      };
    case TYPES.identity:
      return { ...inputs, name: inputs.resourceName, clientId: MOCK_CLIENT_ID, principalId: MOCK_CLIENT_ID };
    default:
      return { ...inputs, name: inputs.resourceName ?? name };
  }
}

/** Replaces the Pulumi engine with an in-process recorder. No cloud, no credentials, no plugins. */
export async function installMocks(): Promise<MockedEngine> {
  const engine: MockedEngine = { registrations: [], calls: [] };
  await pulumi.runtime.setMocks(
    {
      newResource(args) {
        engine.registrations.push({ type: args.type, name: args.name, inputs: args.inputs, provider: args.provider });
        return { id: `${args.name}-id`, state: mockState(args.type, args.name, args.inputs) };
      },
      call(args) {
        engine.calls.push(args.token);
        if (args.token === CREDENTIALS_TOKEN) {
          const value = Buffer.from(MOCK_KUBECONFIG).toString("base64");
          return { kubeconfigs: [{ name: "clusterUser", value }] };
        }
        throw new Error(`unexpected provider function call: ${args.token}`);
      },
    },
    "pulumi-aks-gitops",
    "test",
    false,
  );
  return engine;
}

export function resolve<T>(output: pulumi.Output<T>): Promise<T> {
  return new Promise((done) => output.apply((value) => done(value)));
}

/** Waits until every resource in the platform has been registered with the mock engine. */
export async function settle(platform: Platform): Promise<void> {
  const resources = Object.values(platform).filter((value) => pulumi.Resource.isInstance(value));
  await Promise.all(resources.map((resource) => resolve(resource.urn)));
}

export function registrationsOf(engine: MockedEngine, type: string): Registration[] {
  return engine.registrations.filter((r) => r.type === type);
}

export function onlyRegistration(engine: MockedEngine, type: string): Registration {
  const found = registrationsOf(engine, type);
  if (found.length !== 1) {
    throw new Error(`expected exactly one ${type}, found ${found.length}`);
  }
  return found[0];
}

/** The Kubernetes objects Pulumi manages, in the same shape as rendered manifests. */
export function pulumiKubernetesIdentities(engine: MockedEngine): ResourceIdentity[] {
  return engine.registrations
    .filter((r) => r.type.startsWith("kubernetes:"))
    .map((r) => {
      if (r.type === TYPES.helmRelease) {
        return { group: "helm.sh", kind: "Release", namespace: r.inputs.namespace, name: r.inputs.name };
      }
      const [, apiVersion, kind] = r.type.split(":");
      const group = apiVersion.startsWith("core/") ? "" : apiVersion.split("/")[0];
      return { group, kind, namespace: r.inputs.metadata?.namespace, name: r.inputs.metadata?.name };
    });
}
