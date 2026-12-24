import * as pulumi from "@pulumi/pulumi";
import * as containerservice from "@pulumi/azure-native/containerservice";
import * as managedidentity from "@pulumi/azure-native/managedidentity";
import * as resources from "@pulumi/azure-native/resources";
import * as k8s from "@pulumi/kubernetes";

import {
  ARGOCD_CHART_REPO,
  ARGOCD_CHART_VERSION,
  MODEL_SERVER_CHART_PATH,
  Settings,
  WORKLOAD_IDENTITY_AUDIENCE,
  modelServerValues,
  serviceAccountSubject,
} from "./config";

export const APPLICATION_NAME = "model-server";
export const ARGOCD_RELEASE_NAME = "argocd";
/** Deleting the Application also deletes what Argo CD deployed for it. */
export const ARGOCD_CASCADE_FINALIZER = "resources-finalizer.argocd.argoproj.io";

export interface Platform {
  resourceGroup: resources.ResourceGroup;
  cluster: containerservice.ManagedCluster;
  identity: managedidentity.UserAssignedIdentity;
  federatedCredential: managedidentity.FederatedIdentityCredential;
  kubeProvider: k8s.Provider;
  argocdNamespace: k8s.core.v1.Namespace;
  argocd: k8s.helm.v3.Release;
  application: k8s.apiextensions.CustomResource;
  oidcIssuerUrl: pulumi.Output<string>;
}

/**
 * Pulumi owns the Azure resources, the identity wiring and Argo CD itself.
 * Argo CD owns everything inside the workload namespace, including the namespace.
 * The two sets never overlap, which test/ownership.test.ts checks.
 */
export function createPlatform(settings: Settings): Platform {
  const tags = { "managed-by": "pulumi", project: "pulumi-aks-gitops" };

  const resourceGroup = new resources.ResourceGroup("rg", {
    resourceGroupName: `${settings.clusterName}-rg`,
    location: settings.location,
    tags,
  });

  const cluster = new containerservice.ManagedCluster("aks", {
    resourceGroupName: resourceGroup.name,
    resourceName: settings.clusterName,
    location: settings.location,
    dnsPrefix: settings.clusterName,
    kubernetesVersion: settings.kubernetesVersion,
    sku: { name: "Base", tier: "Free" },
    identity: { type: "SystemAssigned" },
    enableRBAC: true,
    agentPoolProfiles: [
      {
        name: "system",
        mode: "System",
        count: settings.nodeCount,
        vmSize: settings.nodeVmSize,
        osType: "Linux",
        type: "VirtualMachineScaleSets",
      },
    ],
    // Both are needed for workload identity: the issuer publishes the cluster's
    // service account signing keys, and the webhook injects tokens into pods.
    oidcIssuerProfile: { enabled: true },
    securityProfile: { workloadIdentity: { enabled: true } },
    tags,
  });

  const oidcIssuerUrl = cluster.oidcIssuerProfile.apply((profile) => {
    if (!profile?.issuerURL) {
      throw new Error("AKS did not return an OIDC issuer URL; is oidcIssuerProfile enabled?");
    }
    return profile.issuerURL;
  });

  // No role assignments: the identity exists and is trusted by the cluster,
  // but it cannot read or change anything in Azure until someone grants a role.
  const identity = new managedidentity.UserAssignedIdentity("model-server-identity", {
    resourceGroupName: resourceGroup.name,
    resourceName: `${settings.clusterName}-model-server`,
    location: settings.location,
    tags,
  });

  const federatedCredential = new managedidentity.FederatedIdentityCredential("model-server-federation", {
    resourceGroupName: resourceGroup.name,
    resourceName: identity.name,
    federatedIdentityCredentialResourceName: "model-server",
    issuer: oidcIssuerUrl,
    subject: serviceAccountSubject(settings),
    audiences: [WORKLOAD_IDENTITY_AUDIENCE],
  });

  const credentials = containerservice.listManagedClusterUserCredentialsOutput({
    resourceGroupName: resourceGroup.name,
    resourceName: cluster.name,
  });
  const kubeconfig = pulumi.secret(
    credentials.apply((result) => {
      const first = result.kubeconfigs?.[0];
      if (!first) {
        throw new Error("AKS returned no user kubeconfig");
      }
      return Buffer.from(first.value, "base64").toString("utf8");
    }),
  );

  const kubeProvider = new k8s.Provider("aks", { kubeconfig });

  const argocdNamespace = new k8s.core.v1.Namespace(
    "argocd",
    { metadata: { name: settings.argocdNamespace } },
    { provider: kubeProvider },
  );

  const argocd = new k8s.helm.v3.Release(
    "argocd",
    {
      name: ARGOCD_RELEASE_NAME,
      chart: "argo-cd",
      version: ARGOCD_CHART_VERSION,
      repositoryOpts: { repo: ARGOCD_CHART_REPO },
      namespace: argocdNamespace.metadata.name,
      createNamespace: false,
      timeout: 900,
      values: {
        // Not needed for a single-repo demo: no SSO, no notification channels.
        dex: { enabled: false },
        notifications: { enabled: false },
      },
    },
    { provider: kubeProvider },
  );

  const application = new k8s.apiextensions.CustomResource(
    "model-server-app",
    {
      apiVersion: "argoproj.io/v1alpha1",
      kind: "Application",
      metadata: {
        name: APPLICATION_NAME,
        namespace: argocdNamespace.metadata.name,
        finalizers: [ARGOCD_CASCADE_FINALIZER],
      },
      spec: {
        project: "default",
        source: {
          repoURL: settings.gitRepoUrl,
          targetRevision: settings.gitRevision,
          path: MODEL_SERVER_CHART_PATH,
          helm: {
            releaseName: APPLICATION_NAME,
            valuesObject: identity.clientId.apply((clientId) => modelServerValues(clientId, settings)),
          },
        },
        destination: {
          server: "https://kubernetes.default.svc",
          namespace: settings.workloadNamespace,
        },
        syncPolicy: {
          automated: { prune: true, selfHeal: true },
          syncOptions: ["CreateNamespace=true"],
        },
      },
    },
    // The Application CRD comes from the Argo CD chart, so the release must exist first.
    { provider: kubeProvider, dependsOn: [argocd] },
  );

  return {
    resourceGroup,
    cluster,
    identity,
    federatedCredential,
    kubeProvider,
    argocdNamespace,
    argocd,
    application,
    oidcIssuerUrl,
  };
}
