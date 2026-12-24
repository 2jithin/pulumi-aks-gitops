/** Pinned versions. Changing one of these is a reviewed change, not a config tweak. */
export const ARGOCD_CHART_VERSION = "10.20.12";
export const ARGOCD_CHART_REPO = "https://argoproj.github.io/argo-helm";
export const MODEL_SERVER_CHART_PATH = "gitops/charts/model-server";
export const WORKLOAD_IDENTITY_AUDIENCE = "api://AzureADTokenExchange";

export interface Settings {
  /** Azure region for every resource, for example "westeurope". */
  location: string;
  /** AKS cluster name. The resource group is named "<clusterName>-rg". */
  clusterName: string;
  nodeCount: number;
  nodeVmSize: string;
  /** Leave unset to let AKS pick its current default version. */
  kubernetesVersion?: string;
  /** Namespace Pulumi creates for Argo CD itself. */
  argocdNamespace: string;
  /** Namespace Argo CD creates and owns for the model server. Pulumi never touches it. */
  workloadNamespace: string;
  /** Kubernetes service account that the federated credential trusts. */
  serviceAccountName: string;
  /** Git repository Argo CD watches. Must be https. */
  gitRepoUrl: string;
  gitRevision: string;
}

export const DEFAULTS: Settings = {
  location: "westeurope",
  clusterName: "mycompany-ai-aks",
  nodeCount: 1,
  nodeVmSize: "Standard_D4s_v5",
  argocdNamespace: "argocd",
  workloadNamespace: "model-serving",
  serviceAccountName: "model-server",
  gitRepoUrl: "https://github.com/YOUR-GITHUB-USER/pulumi-aks-gitops.git",
  gitRevision: "main",
};

export const MIN_NODES = 1;
export const MAX_NODES = 5;

/** Returns the raw string for a config key, or undefined when it is not set. */
export type ConfigLookup = (key: string) => string | undefined;

const DNS1123_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
// The cluster name doubles as the AKS DNS prefix, so it follows the stricter DNS prefix rule.
const AKS_NAME = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,52}[a-zA-Z0-9])?$/;
const RESERVED_NAMESPACES = new Set(["default", "kube-system", "kube-public", "kube-node-lease"]);

export class SettingsError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid stack configuration:\n  - ${problems.join("\n  - ")}`);
    this.name = "SettingsError";
  }
}

function checkNamespace(key: string, value: string, problems: string[]): void {
  if (value.length > 63 || !DNS1123_LABEL.test(value)) {
    problems.push(`${key} "${value}" is not a valid namespace name (lowercase DNS-1123 label, at most 63 chars)`);
  } else if (RESERVED_NAMESPACES.has(value)) {
    problems.push(`${key} "${value}" is a reserved namespace`);
  }
}

/**
 * Reads and validates every setting at once, so a bad stack reports all of its
 * problems in one run instead of failing halfway through a deployment.
 */
export function readSettings(lookup: ConfigLookup): Settings {
  const problems: string[] = [];
  const text = (key: keyof Settings, fallback: string): string => {
    const raw = lookup(key);
    return raw === undefined || raw.trim() === "" ? fallback : raw.trim();
  };

  const settings: Settings = {
    location: text("location", DEFAULTS.location),
    clusterName: text("clusterName", DEFAULTS.clusterName),
    nodeCount: DEFAULTS.nodeCount,
    nodeVmSize: text("nodeVmSize", DEFAULTS.nodeVmSize),
    argocdNamespace: text("argocdNamespace", DEFAULTS.argocdNamespace),
    workloadNamespace: text("workloadNamespace", DEFAULTS.workloadNamespace),
    serviceAccountName: text("serviceAccountName", DEFAULTS.serviceAccountName),
    gitRepoUrl: text("gitRepoUrl", DEFAULTS.gitRepoUrl),
    gitRevision: text("gitRevision", DEFAULTS.gitRevision),
  };

  const version = lookup("kubernetesVersion")?.trim();
  if (version) {
    if (/^\d+\.\d+(\.\d+)?$/.test(version)) {
      settings.kubernetesVersion = version;
    } else {
      problems.push(`kubernetesVersion "${version}" must look like 1.33 or 1.33.2`);
    }
  }

  const nodes = lookup("nodeCount")?.trim();
  if (nodes) {
    const parsed = Number(nodes);
    if (!Number.isInteger(parsed) || parsed < MIN_NODES || parsed > MAX_NODES) {
      problems.push(`nodeCount "${nodes}" must be a whole number from ${MIN_NODES} to ${MAX_NODES}`);
    } else {
      settings.nodeCount = parsed;
    }
  }

  if (!AKS_NAME.test(settings.clusterName)) {
    problems.push(
      `clusterName "${settings.clusterName}" must be 1-54 letters, digits or '-', starting and ending with a letter or digit`,
    );
  }
  if (!/^[a-z0-9]+$/.test(settings.location)) {
    problems.push(`location "${settings.location}" must be an Azure region name such as westeurope`);
  }

  checkNamespace("argocdNamespace", settings.argocdNamespace, problems);
  checkNamespace("workloadNamespace", settings.workloadNamespace, problems);
  if (settings.argocdNamespace === settings.workloadNamespace) {
    problems.push(
      `workloadNamespace must differ from argocdNamespace ("${settings.argocdNamespace}"); sharing one would give Pulumi and Argo CD the same namespace`,
    );
  }
  if (settings.serviceAccountName.length > 253 || !DNS1123_LABEL.test(settings.serviceAccountName)) {
    problems.push(`serviceAccountName "${settings.serviceAccountName}" is not a valid Kubernetes name`);
  }

  let url: URL | undefined;
  try {
    url = new URL(settings.gitRepoUrl);
  } catch {
    problems.push(`gitRepoUrl "${settings.gitRepoUrl}" is not a URL`);
  }
  if (url && url.protocol !== "https:") {
    problems.push(`gitRepoUrl must use https, got "${url.protocol}"`);
  }
  if (url && (url.username || url.password)) {
    problems.push("gitRepoUrl must not contain credentials; Argo CD reads a public repository here");
  }

  if (problems.length > 0) {
    throw new SettingsError(problems);
  }
  return settings;
}

/** The subject Microsoft Entra ID expects in tokens from the model server's service account. */
export function serviceAccountSubject(settings: Pick<Settings, "workloadNamespace" | "serviceAccountName">): string {
  return `system:serviceaccount:${settings.workloadNamespace}:${settings.serviceAccountName}`;
}

/** Helm values the model-server chart receives from Pulumi through the Argo CD Application. */
export function modelServerValues(clientId: string, settings: Pick<Settings, "serviceAccountName">) {
  return {
    serviceAccount: { name: settings.serviceAccountName },
    workloadIdentity: { clientId },
  };
}
