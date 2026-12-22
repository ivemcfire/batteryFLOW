{{- define "bf.labels" -}}
app.kubernetes.io/part-of: batteryflow
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/name: {{ .app }}
{{- end }}

{{- define "bf.image" -}}
{{- $digest := index .root.Values.images .app | required (printf "images.%s digest is required" .app) -}}
{{ .root.Values.images.registry }}/batteryflow-{{ .app }}@{{ $digest }}
{{- end }}

{{- define "bf.podSpec" -}}
automountServiceAccountToken: false
enableServiceLinks: false
{{- with .root.Values.nodeSelector }}
nodeSelector: {{- toYaml . | nindent 2 }}
{{- end }}
securityContext:
  runAsNonRoot: true
  runAsUser: {{ .uid }}
  runAsGroup: {{ .uid }}
  fsGroup: {{ .uid }}
  seccompProfile: {type: RuntimeDefault}
{{- end }}

{{- define "bf.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: {drop: [ALL]}
{{- end }}
