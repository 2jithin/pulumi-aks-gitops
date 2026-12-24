import * as pulumi from "@pulumi/pulumi";

import { readSettings } from "./config";
import { createPlatform } from "./platform";

const config = new pulumi.Config();
const settings = readSettings((key) => config.get(key));
const platform = createPlatform(settings);

export const resourceGroupName = platform.resourceGroup.name;
export const clusterName = platform.cluster.name;
export const oidcIssuerUrl = platform.oidcIssuerUrl;
export const workloadIdentityClientId = platform.identity.clientId;
export const argocdNamespace = settings.argocdNamespace;
export const argocdApplication = platform.application.metadata.name;
export const workloadNamespace = settings.workloadNamespace;
