{{- define "model-server.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "model-server.labels" -}}
{{ include "model-server.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | quote }}
app.kubernetes.io/part-of: mycompany-ai-platform
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end }}

{{- define "model-server.serviceAccountName" -}}
{{- required "serviceAccount.name is required; it must match the federated credential subject" .Values.serviceAccount.name -}}
{{- end }}

{{- define "model-server.clientId" -}}
{{- $id := required "workloadIdentity.clientId is required; Pulumi passes the managed identity's client ID through the Argo CD Application" .Values.workloadIdentity.clientId -}}
{{- if not (regexMatch "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" $id) -}}
{{- fail (printf "workloadIdentity.clientId must be a GUID, got %q" $id) -}}
{{- end -}}
{{- $id -}}
{{- end }}
