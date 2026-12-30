#!/usr/bin/env bash
# The chart never runs two omni-api processes on one database by accident.
#
# Without OMNI_MULTI_COPY each process expects to be alone and the newest one takes every channel
# connection (docs/deployment/connection-ownership.md). So the chart must refuse more than one
# replica, and an upgrade must stop the old pod before it starts the new one.
#
# Only `helm template` is used: nothing here talks to a cluster. Set HELM_BIN to choose the binary.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHART="${ROOT}/deploy/helm/omni"
HELM_BIN="${HELM_BIN:-helm}"
export KUBECONFIG=/dev/null

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
failures=0
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  failures=$((failures + 1))
}
command -v "${HELM_BIN}" >/dev/null 2>&1 || { printf 'FAIL: helm binary %s not found\n' "${HELM_BIN}" >&2; exit 1; }

# One line about the omni-api release: replicas, strategy, HPA, PDB, anti-affinity.
summary() {
  python3 - "$1" <<'PY'
import re, sys
docs = re.split(r"^---\s*$", open(sys.argv[1], encoding="utf-8").read(), flags=re.MULTILINE)
def find(pattern, text):
    match = re.search(pattern, text, flags=re.MULTILINE)
    return match.group(1) if match else "-"
api = [d for d in docs if re.search(r"^kind: Deployment$", d, re.M) and re.search(r"^  name: omni$", d, re.M)]
assert len(api) == 1, f"expected one omni-api Deployment, found {len(api)}"
spec = api[0]
print(
    f"replicas={find(r'^  replicas: (.*)$', spec)}",
    f"strategy={find(r'^  strategy:(?:\n +#.*)*\n    type: (.*)$', spec)}",
    f"rollingUpdate={find(r'^    rollingUpdate: (.*)$', spec)}",
    f"hpa={sum(bool(re.search(r'^kind: HorizontalPodAutoscaler$', d, re.M)) for d in docs)}",
    f"pdb={sum(bool(re.search(r'^kind: PodDisruptionBudget$', d, re.M)) for d in docs)}",
    f"spread={'podAntiAffinity' in spec}",
)
PY
}

expect() {
  local what="$1" wanted="$2" actual
  shift 2
  if ! "${HELM_BIN}" template omni "${CHART}" "$@" >"${work}/out.yaml" 2>"${work}/err"; then
    fail "${what}: does not render: $(tail -n 1 "${work}/err")"
    return
  fi
  actual="$(summary "${work}/out.yaml")"
  [[ "${actual}" == "${wanted}" ]] || fail "${what}:"$'\n'"  wanted ${wanted}"$'\n'"  got    ${actual}"
}

refuse() {
  local what="$1"
  shift
  if "${HELM_BIN}" template omni "${CHART}" "$@" >/dev/null 2>"${work}/err"; then
    fail "${what}: rendered, but must be refused"
  elif ! grep -q 'OMNI_MULTI_COPY=experimental' "${work}/err"; then
    fail "${what}: the error does not say what to do: $(tail -n 1 "${work}/err")"
  fi
}

ALONE='replicas=1 strategy=Recreate rollingUpdate=null hpa=0 pdb=0 spread=False'
values() { printf '%s\n' "$1" >"${work}/values.yaml"; }

expect 'defaults' "${ALONE}"
expect 'values-dev' "${ALONE}" -f "${CHART}/values-dev.yaml"
for overlays in values-homolog 'values-homolog values-hml-alb' values-prod 'values-prod values-prod-alb'; do
  files=()
  for overlay in ${overlays}; do files+=(-f "${CHART}/${overlay}.yaml"); done
  expect "${overlays}" "${ALONE}" "${files[@]}" --set-string ingress.host=omni.example.com \
    --set-string adminUi.ingress.host=ui.example.com
done

refuse 'two replicas' --set replicaCount=2
refuse 'an HPA that can add a replica' --set autoscaling.enabled=true
refuse 'two replicas with multi-copy off' --set replicaCount=2 --set-string config.OMNI_MULTI_COPY=false
refuse 'a value Omni does not start with' --set replicaCount=2 --set-string config.OMNI_MULTI_COPY=true

# An HPA that cannot add a replica is allowed. Its PDB would block every node drain.
expect 'an HPA held at one replica' \
  'replicas=- strategy=Recreate rollingUpdate=null hpa=1 pdb=0 spread=False' \
  --set autoscaling.enabled=true --set autoscaling.maxReplicas=1

SHARED='replicas=2 strategy=RollingUpdate rollingUpdate=- hpa=0 pdb=1 spread=True'
expect 'multi-copy in config' "${SHARED}" --set replicaCount=2 --set-string config.OMNI_MULTI_COPY=experimental
expect 'multi-copy in extraConfig' "${SHARED}" --set replicaCount=2 --set-string extraConfig.OMNI_MULTI_COPY=experimental
values $'replicaCount: 2\nextraEnv:\n  - name: TZ\n    value: UTC\n  - name: OMNI_MULTI_COPY\n    value: experimental'
expect 'multi-copy in extraEnv' "${SHARED}" -f "${work}/values.yaml"

# The container env wins over the ConfigMap, so the chart must read them in that order too.
values $'replicaCount: 2\nconfig:\n  OMNI_MULTI_COPY: experimental\nextraEnv:\n  - name: OMNI_MULTI_COPY\n    value: "false"'
refuse 'extraEnv turns it off again' -f "${work}/values.yaml"
values $'replicaCount: 2\nextraEnv:\n  - name: OMNI_MULTI_COPY\n    valueFrom:\n      configMapKeyRef: {name: other, key: copies}'
refuse 'a value the chart cannot see' -f "${work}/values.yaml"

# minAvailable 1 with a single guaranteed replica would block every node drain.
expect 'an HPA that may go down to one' \
  'replicas=- strategy=RollingUpdate rollingUpdate=- hpa=1 pdb=0 spread=True' \
  --set autoscaling.enabled=true --set-string config.OMNI_MULTI_COPY=experimental
expect 'an HPA that keeps two' \
  'replicas=- strategy=RollingUpdate rollingUpdate=- hpa=1 pdb=1 spread=True' \
  --set autoscaling.enabled=true --set autoscaling.minReplicas=2 --set-string config.OMNI_MULTI_COPY=experimental

expect 'a strategy the operator chose' \
  'replicas=1 strategy=RollingUpdate rollingUpdate=- hpa=0 pdb=0 spread=False' --set strategy.type=RollingUpdate

((failures == 0)) || { printf '%s check(s) failed\n' "${failures}" >&2; exit 1; }
printf 'PASS: one omni-api process unless OMNI_MULTI_COPY=experimental\n'
