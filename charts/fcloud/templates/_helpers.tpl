{{/*
通用标签：只加在资源自己的 metadata 上，不加进 selector / Pod 模板，
这样从手写 yaml 迁到 Helm 时不会触发 Pod 重建，也不会碰到 selector 不可修改的问题。
*/}}
{{- define "fcloud.labels" -}}
app.kubernetes.io/name: fcloud
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end }}

{{- define "fcloud.ns" -}}{{ .Release.Namespace }}{{- end }}

{{- define "fcloud.sandboxNs" -}}{{ .Values.sandbox.namespace }}{{- end }}

{{/* 应用镜像：fcloud.image (list $ "api") */}}
{{- define "fcloud.image" -}}
{{- $root := index . 0 -}}
{{- printf "%s/fcloud-%s:%s" $root.Values.image.registry (index . 1) (toString $root.Values.image.tag) -}}
{{- end }}

{{/* 带存储类的 PVC 模板片段：fcloud.pvc (dict "class" .. "size" ..) */}}
{{- define "fcloud.pvc" -}}
- metadata:
    name: data
  spec:
    accessModes: ["ReadWriteOnce"]
    {{- with .class }}
    storageClassName: {{ . }}
    {{- end }}
    resources:
      requests:
        storage: {{ .size }}
{{- end }}

{{/*
已有 Secret 里某个键的值；没有就生成随机值。升级时读回集群里的值，密码不会每次变。
用法：include "fcloud.secretValue" (dict "root" $ "name" "redis-credentials" "key" "password" "len" 32)
*/}}
{{- define "fcloud.secretValue" -}}
{{- $s := lookup "v1" "Secret" .root.Release.Namespace .name -}}
{{- if and $s $s.data (hasKey $s.data .key) -}}
{{- index $s.data .key | b64dec -}}
{{- else -}}
{{- randAlphaNum (default 32 .len) -}}
{{- end -}}
{{- end }}

{{- define "fcloud.filesBaseUrl" -}}
{{- if .Values.filesBaseUrl -}}
{{ .Values.filesBaseUrl }}
{{- else -}}
{{ ternary "https" "http" (ne .Values.ingress.tlsSecretName "") }}://{{ .Values.ingress.filesHost }}/p
{{- end -}}
{{- end }}
