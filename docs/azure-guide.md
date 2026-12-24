# Deploying to Azure

> **Not executed for this repository.** Everything in the main README was verified offline with Pulumi mocks and `helm template`. This guide describes the intended path to a real cluster; it has not been run end to end, so expect to adjust it.

## What it creates, and what costs money

| Resource | Notes |
| --- | --- |
| Resource group `<clusterName>-rg` | Free. |
| AKS cluster, Free control-plane tier | No charge for the control plane on the Free tier; you pay for everything below. |
| System node pool (`nodeCount` × `nodeVmSize`, default 1 × `Standard_D4s_v5`) | The main cost driver. Billed per VM-hour while the cluster exists. |
| Node OS disks, load balancer and public IP | Created by AKS in its node resource group (`MC_...`). |
| User-assigned managed identity and federated credential | Free. The identity has no Azure role assignments. |
| Argo CD and the model server | Run on the nodes above; no extra Azure resources. |

Check current prices for your region in the Azure pricing calculator before running `pulumi up`, and run `pulumi destroy` when you are done.

## Prerequisites

- An Azure subscription where you can create resource groups, AKS clusters and managed identities.
- [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), signed in with `az login`.
- [Pulumi CLI](https://www.pulumi.com/docs/install/) and Node.js 24.
- A **public** copy of this repository on your GitHub account. Argo CD pulls the chart from it, and the Application is configured without Git credentials.

## Steps

```bash
npm ci
npm run build

pulumi login --local                 # or Pulumi Cloud
pulumi stack init dev

# Point Argo CD at your copy of the repository.
pulumi config set gitRepoUrl https://github.com/YOUR-GITHUB-USER/pulumi-aks-gitops.git

# Optional; these are the defaults.
pulumi config set location westeurope
pulumi config set nodeCount 1
pulumi config set nodeVmSize Standard_D4s_v5

pulumi preview
pulumi up
```

Pulumi downloads the provider plugins it needs (azure-native, kubernetes) on the first preview if they are not installed yet.

All settings, with validation rules, are in [`src/config.ts`](../src/config.ts). Invalid settings are reported together before any resource is created.

### If the first preview cannot find the Application kind

The `Application` custom resource definition is installed by the Argo CD Helm release in the same program. If `pulumi preview` or `pulumi up` fails on an empty cluster with an error such as `no matches for kind "Application"`, deploy everything except the Application first, then run the full update:

```bash
pulumi up --exclude 'urn:pulumi:dev::pulumi-aks-gitops::kubernetes:argoproj.io/v1alpha1:Application::model-server-app'
pulumi up
```

Use `pulumi stack --show-urns` to confirm the exact URN for your stack.

## Check the result

```bash
az aks get-credentials --resource-group "$(pulumi stack output resourceGroupName)" --name "$(pulumi stack output clusterName)"

kubectl -n argocd get applications            # model-server should become Synced / Healthy
kubectl -n model-serving get pods,svc

# The workload identity webhook injects these into the pod when the label and annotation are right.
kubectl -n model-serving get pod -l app.kubernetes.io/name=model-server \
  -o jsonpath='{.items[0].spec.containers[0].env[*].name}'
# expect AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE AZURE_AUTHORITY_HOST among them
```

The model server starts empty. Pull a small model from the Ollama library and call it through a port-forward:

```bash
kubectl -n model-serving exec deploy/model-server -- ollama pull <small-model>
kubectl -n model-serving port-forward svc/model-server 11434:11434
curl http://localhost:11434/api/generate -d '{"model": "<small-model>", "prompt": "Say hello", "stream": false}'
```

Models are stored in an `emptyDir`, so a restarted pod pulls again.

## GitOps in practice

Change `gitops/charts/model-server/values.yaml` (for example `replicaCount: 2`), commit and push. Argo CD picks up the commit and applies the diff that `npm run demo` shows offline. `git revert` the commit to roll back. Pulumi is not involved in either step.

The Argo CD UI is not exposed outside the cluster:

```bash
kubectl -n argocd port-forward svc/argocd-server 8080:443
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d
```

## Tear down

```bash
pulumi destroy
pulumi stack rm dev
```

The Application carries Argo CD's cascade-delete finalizer and depends on the Argo CD release, so Pulumi deletes it first, Argo CD removes the workload, and then Argo CD itself is removed before the cluster is deleted.
