/**
 * Who manages which Kubernetes object.
 *
 * If Pulumi and Argo CD both manage an object they overwrite each other on
 * every run. The rule here is simple and checkable: Pulumi stays out of the
 * workload namespace, and Argo CD stays inside it.
 */

export interface ResourceIdentity {
  /** API group; "" for the core group (Namespace, Service, ...). */
  group: string;
  kind: string;
  /** Undefined for cluster-scoped objects. */
  namespace?: string;
  name: string;
}

export interface Boundary {
  argocdNamespace: string;
  workloadNamespace: string;
}

export function identityKey(r: ResourceIdentity): string {
  return `${r.group || "core"}/${r.kind}/${r.namespace ?? "(cluster)"}/${r.name}`;
}

function groupOf(apiVersion: string): string {
  return apiVersion.includes("/") ? apiVersion.split("/")[0] : "";
}

/** Reads the identity of one rendered manifest. Returns undefined for empty YAML documents. */
export function identityFromManifest(doc: unknown): ResourceIdentity | undefined {
  if (doc === null || doc === undefined) {
    return undefined;
  }
  const obj = doc as { apiVersion?: unknown; kind?: unknown; metadata?: { name?: unknown; namespace?: unknown } };
  if (typeof obj.apiVersion !== "string" || typeof obj.kind !== "string" || typeof obj.metadata?.name !== "string") {
    throw new Error(`Not a Kubernetes object: ${JSON.stringify(doc).slice(0, 120)}`);
  }
  const namespace = typeof obj.metadata.namespace === "string" ? obj.metadata.namespace : undefined;
  return { group: groupOf(obj.apiVersion), kind: obj.kind, namespace, name: obj.metadata.name };
}

const isNamespace = (r: ResourceIdentity) => r.group === "" && r.kind === "Namespace";

/** Returns one message per broken rule; an empty list means the boundary holds. */
export function ownershipViolations(
  pulumiOwned: ResourceIdentity[],
  argoOwned: ResourceIdentity[],
  boundary: Boundary,
): string[] {
  const { argocdNamespace, workloadNamespace } = boundary;
  const violations: string[] = [];

  if (argocdNamespace === workloadNamespace) {
    violations.push(`Argo CD and the workload share namespace "${argocdNamespace}"`);
  }

  const pulumiKeys = new Set(pulumiOwned.map(identityKey));
  for (const r of argoOwned) {
    if (pulumiKeys.has(identityKey(r))) {
      violations.push(`${identityKey(r)} is managed by both Pulumi and Argo CD`);
    }
  }

  for (const r of argoOwned) {
    if (isNamespace(r)) {
      if (r.name !== workloadNamespace) {
        violations.push(`Argo CD would manage namespace "${r.name}"; it may only manage "${workloadNamespace}"`);
      }
    } else if (r.namespace !== workloadNamespace) {
      violations.push(`Argo CD would manage ${identityKey(r)}, outside "${workloadNamespace}"`);
    }
  }

  for (const r of pulumiOwned) {
    if (isNamespace(r) && r.name === workloadNamespace) {
      violations.push(`Pulumi manages namespace "${workloadNamespace}", which belongs to Argo CD`);
    } else if (r.namespace === workloadNamespace) {
      violations.push(`Pulumi manages ${identityKey(r)} inside "${workloadNamespace}"`);
    }
  }

  return violations;
}
