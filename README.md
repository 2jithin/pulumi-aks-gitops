# pulumi-aks-gitops

**Pulumi builds the AKS platform. Argo CD deploys the model server from Git. Neither one touches the other's objects.**

A TypeScript Pulumi program that creates an Azure Kubernetes Service cluster with workload identity, installs Argo CD, and hands it one Helm chart: a self-hosted LLM server ([Ollama](https://github.com/ollama/ollama)) running under a managed identity, with no secrets in Git.

## See it work

**Can we undo a scaling change?** With Node 24 and Helm 4, run `npm ci --ignore-scripts` and `npm run demo`. The demo edits a temporary copy of the Helm chart, scales from one replica to two, then restores the file. The final manifests match the baseline byte for byte. It makes no Git commits and does not test a live rollback.

```text
GitOps change and revert, rendered with helm template
(rendered evidence, not a live rollout: no cluster is involved)
chart gitops/charts/model-server, release model-server, namespace model-serving

[1] baseline  rendered 3 objects, sha256 5f8f71cc37b0b7c0
    ServiceAccount/model-server  Service/model-server  Deployment/model-server

[2] edit      scale the model server from 1 to 2 replicas
--- a/gitops/charts/model-server/values.yaml
+++ b/gitops/charts/model-server/values.yaml
@@ -1,5 +1,5 @@
 # Changes to this file are deployments: commit, push, and Argo CD syncs them.
 
-replicaCount: 1
+replicaCount: 2
 
 image:
    rendered sha256 7ff97ee3e65106ac; rendered manifest diff:
--- rendered/baseline.yaml
+++ rendered/changed.yaml
@@ -55,5 +55,5 @@
     helm.sh/chart: model-server-0.1.0
 spec:
-  replicas: 1
+  replicas: 2
   selector:
     matchLabels:

[3] revert    restore the original values file
    rendered sha256 5f8f71cc37b0b7c0

revert renders byte-identical to baseline: yes
```

The transcript is checked in CI. A test re-runs the demo and fails if its output differs from [docs/demo-transcript.txt](docs/demo-transcript.txt) or from the block above.

## Why this exists

Infrastructure-as-code and GitOps tools both want to own Kubernetes objects. When they overlap, each keeps "fixing" the other's changes, and nobody can say which tool deployed what. This repository draws the line in code and tests it:

- **Pulumi** owns everything that needs Azure credentials or exists once per cluster: the cluster, the identity, Argo CD itself, and the single `Application` that tells Argo CD what to watch.
- **Argo CD** owns everything that changes with application releases: the workload namespace and every object in it.
- A test renders the chart Argo CD will deploy, collects the Kubernetes objects Pulumi registers, and **fails if any object is on both sides or on the wrong side**. Two negative controls prove the check catches real mistakes.

The workload is an LLM server because that is the kind of service platform teams now host for internal AI applications. It gets an Azure identity (for example, to read models from storage later) through workload identity federation, so no client secret is stored anywhere.

## How it fits together

```mermaid
flowchart LR
  subgraph P["Pulumi (src/platform.ts)"]
    RG["Resource group"]
    AKS["AKS cluster<br/>OIDC issuer + workload identity"]
    UAMI["User-assigned identity<br/>(no role assignments)"]
    FIC["Federated credential<br/>subject: model-serving/model-server"]
    NS1["Namespace argocd"]
    REL["Helm release argo-cd 10.20.12"]
    APP["Argo CD Application<br/>valuesObject: clientId"]
  end
  subgraph A["Argo CD (from Git)"]
    NS2["Namespace model-serving"]
    SA["ServiceAccount<br/>client-id annotation"]
    DEP["Deployment ollama 0.40.25<br/>workload identity label"]
    SVC["Service :11434"]
  end
  GIT[("Git: gitops/charts/model-server")]
  RG --> AKS --> FIC
  UAMI --> FIC
  AKS --> NS1 --> REL --> APP
  APP -- watches --> GIT
  GIT -- sync --> NS2
  NS2 --- SA --- DEP --- SVC
  FIC -. trusts token of .-> SA
```

### What each tool manages

| | Pulumi | Argo CD |
| --- | --- | --- |
| Azure | Resource group, AKS cluster, user-assigned identity, federated credential | Nothing |
| Kubernetes | `Namespace/argocd`, the Argo CD Helm release, `Application/model-server` | `Namespace/model-serving` (via `CreateNamespace=true`), `ServiceAccount`, `Service` and `Deployment` named `model-server` |
| Changes when | The platform changes (cluster size, Argo CD version) | Someone commits to `gitops/charts/model-server` |

### The workload identity chain

Four values must line up for the pod to get an Azure token, and they are set in two different tools. Each link is tested:

1. Pulumi enables the **OIDC issuer** and **workload identity** on AKS, and reads the issuer URL.
2. Pulumi creates a **federated credential** on the managed identity that trusts the issuer for exactly one subject, `system:serviceaccount:model-serving:model-server`, with audience `api://AzureADTokenExchange`.
3. Pulumi passes the identity's **client ID** to Argo CD through the Application's `helm.valuesObject`. The chart refuses to render if the client ID is missing or not a GUID.
4. The chart creates that **service account** with the `azure.workload.identity/client-id` annotation, and labels the pod `azure.workload.identity/use: "true"` so AKS injects the token.

A test checks that the service account in the rendered chart is exactly the subject the federated credential trusts.

## Run it

Requirements: Node.js 24, and [Helm](https://helm.sh/docs/intro/install/) 4 for the chart, ownership and demo tests (CI pins v4.3.1, which produced the transcript above).

```bash
npm ci --ignore-scripts   # install scripts only fetch Pulumi plugins, which the mocked tests never use
npm test                  # compiles, then runs every test
npm run demo              # the change/revert demo above
```

Without Helm, the Helm-based suites are skipped with a message. Set `REQUIRE_HELM=1` (as CI does) to make them fail instead.

To deploy to your own subscription, see [docs/azure-guide.md](docs/azure-guide.md). It has not been executed for this repository.

### Configuration

All settings are optional Pulumi stack config values, validated together before any resource is created ([src/config.ts](src/config.ts)):

| Key | Default | Rule |
| --- | --- | --- |
| `location` | `westeurope` | Azure region name |
| `clusterName` | `mycompany-ai-aks` | DNS-prefix safe, at most 54 characters |
| `nodeCount` | `1` | Integer from 1 to 5 |
| `nodeVmSize` | `Standard_D4s_v5` | |
| `kubernetesVersion` | AKS default | `1.33` or `1.33.2` form |
| `argocdNamespace` | `argocd` | DNS label, not `default` or `kube-*` |
| `workloadNamespace` | `model-serving` | Same rules, and different from `argocdNamespace` |
| `serviceAccountName` | `model-server` | DNS name |
| `gitRepoUrl` | `https://github.com/YOUR-GITHUB-USER/pulumi-aks-gitops.git` | https only, no embedded credentials |
| `gitRevision` | `main` | |

## What the tests prove

| Suite | What it checks |
| --- | --- |
| [config](test/config.test.ts) | Defaults, overrides, boundary values, and that every invalid setting is reported in one error. |
| [platform](test/platform.test.ts) | With Pulumi mocks: the exact resource types; OIDC and workload identity on; Free tier sizing; one federated subject; **no role assignments**; the kubeconfig is fetched once and kept secret; every Kubernetes resource uses the AKS provider; Argo CD is pinned; the Application points at Git, passes the client ID, and can prune and self-heal. |
| [entrypoint](test/entrypoint.test.ts) | The real `src/index.ts` with stack config: the stack exports only non-secret outputs, and config reaches every dependent resource. Invalid config fails before any resource is registered. |
| [ownership](test/ownership.test.ts) | The Pulumi/Argo CD split described above, against the real rendered chart. Includes two negative controls and the identity subject match. |
| [chart](test/chart.test.ts) | `helm lint --strict`; three namespaced objects; render fails without a valid client ID or service account name; image pinned to `appVersion`; privileges dropped; memory and model storage bounded. |
| [demo](test/demo.test.ts) | The demo output matches the committed transcript and this README. |

## Design decisions

- **Pulumi creates the Application, not the workload.** Pulumi's last Kubernetes object is the Argo CD `Application`. Everything after that comes from Git, so a commit is a deployment and `git revert` is a rollback, without a Pulumi run.
- **Values cross the boundary in one place.** The only runtime value Argo CD needs from Pulumi is the identity's client ID. It travels in the Application's `valuesObject`, so the chart in Git holds no environment-specific IDs.
- **Least privilege by default.** The identity is federated with one service account and has no Azure role assignments. Grant a role (for example *Storage Blob Data Reader* on one container) only when the workload needs it.
- **Pinned versions.** The Argo CD chart (`10.20.12`) and the Ollama image (`0.40.25`, equal to the chart's `appVersion`) are pinned. Upgrades are reviewed commits.
- **Clean teardown.** The Application carries Argo CD's cascade finalizer and depends on the Argo CD release. On `pulumi destroy`, Argo CD removes the workload before Argo CD itself is removed.
- **Small blast radius.** One system node pool on the Free control-plane tier, with no ingress, no public endpoints for Argo CD or the model server, and no GPU. Argo CD's Dex and notifications are disabled because the demo uses neither.

## Limitations

- **Not deployed.** The tests prove the resource graph, the configuration and the rendered chart. They cannot prove that Azure accepts the cluster settings in your region or subscription, or how long Argo CD takes to sync.
- **First-run ordering is unverified.** The Application's CRD is installed by the Argo CD release in the same program. If a preview on an empty cluster cannot find the `Application` kind, the [Azure guide](docs/azure-guide.md#if-the-first-preview-cannot-find-the-application-kind) has a two-step workaround.
- **The kubeconfig uses local accounts.** Pulumi connects with the AKS user credentials, which hold client certificates while local accounts are enabled. For production, disable local accounts and use Microsoft Entra ID with Kubernetes RBAC and `kubelogin`.
- **The Ollama image runs as root.** The chart drops all capabilities, blocks privilege escalation and uses the runtime seccomp profile. It does not set `runAsNonRoot` or a read-only root filesystem, because the upstream image runs as root and stores models under `/root/.ollama`. Running it as non-root needs a custom image or extra configuration that has not been tested here.
- **Models are not persisted.** They are pulled into an `emptyDir` (limited to 10 Gi), so a restarted pod pulls again. A real setup would use a persistent volume or pre-baked image.
- **One repository, one Application.** There is no app-of-apps, no Argo CD project restrictions and no multi-environment promotion.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Suites marked `# helm is not on PATH (set REQUIRE_HELM=1 to fail instead of skipping)` | The chart, ownership-boundary and demo suites need Helm. Install Helm 4, or accept the skip locally (41 of 57 tests still run). CI sets `REQUIRE_HELM=1`. |
| `npm ci` fails on install scripts | Use `npm ci --ignore-scripts`. Only the Pulumi plugin download is skipped. |
| `Invalid stack configuration:` followed by a list | Each line is one setting to fix. Nothing was created. |
| Chart render fails with `workloadIdentity.clientId` | Argo CD did not receive the client ID. Check the Application's `helm.valuesObject`. |

## Layout

```text
src/
  config.ts           settings, validation, and the values Pulumi passes to Argo CD
  platform.ts         Azure and Kubernetes resources (the Pulumi side)
  ownership.ts        rules that keep Pulumi and Argo CD apart
  index.ts            Pulumi entry point and stack outputs
gitops/charts/model-server/
                      the Helm chart Argo CD deploys (the Argo CD side)
scripts/
  gitops-change-demo.ts   the change/revert demo
  helm.ts                 helm template wrapper used by the demo and tests
test/                 node:test suites, Pulumi mocks and the Helm gate
docs/
  azure-guide.md      deploying to a real subscription (not executed)
  demo-transcript.txt expected demo output
```

## License

[MIT](LICENSE)
