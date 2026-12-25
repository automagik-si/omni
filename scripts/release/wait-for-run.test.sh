#!/usr/bin/env bash
# wait-for-run.sh against a fake `gh` that plays one line of a script per question.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/release/wait-for-run.sh"
fail() { printf 'FAIL: %s\n' "$*" >&2; [[ ! -f "${work}/out" ]] || cat "${work}/out" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
[[ -x "${SCRIPT}" ]] || fail "missing executable ${SCRIPT}"

mkdir "${work}/bin"
cat >"${work}/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${FAKE}/calls"
next() { # the next line of a script; its last line repeats
  local line
  line=$(head -n 1 "${FAKE}/$1")
  [[ "$(wc -l <"${FAKE}/$1")" -le 1 ]] || sed -i.bak 1d "${FAKE}/$1"
  printf '%s' "${line}"
}
case "$1 $2" in
  "run rerun") answer=$(next rerun); [[ "${answer}" == ok ]] || { echo "${answer}" >&2; exit 1; } ;;
  api*/jobs\?per_page=100) jq -r "$4" "${FAKE}/jobs.json" ;;
  api*)
    answer=$(next runs)
    [[ "${answer}" != 403 ]] || { echo "HTTP 403: API rate limit exceeded" >&2; exit 1; }
    read -r attempt status conclusion <<<"${answer}"
    jq -rn --argjson a "${attempt}" --arg s "${status}" --arg c "${conclusion}" \
      "{run_attempt: \$a, status: \$s, conclusion: (if \$c == \"\" then null else \$c end)} | $4" ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
GH
chmod +x "${work}/bin/gh"

# The jobs of a release GitHub had no Mac for (runs 51238313456 and 51686419614).
no_mac='{"jobs":[
  {"name":"build / Build linux-arm64","conclusion":"success","runner_id":7,"steps":[{}]},
  {"name":"build / Build darwin-arm64","conclusion":"cancelled","runner_id":0,"steps":[]},
  {"name":"publish","conclusion":"skipped","runner_id":null,"steps":[]}]}'

# scenario <want exit> <want repeats> <run answers, ;-separated> <jobs> [args]
scenario() {
  local want="$1" repeats="$2" got=0
  : >"${work}/calls"
  tr ';' '\n' <<<"$3" >"${work}/runs"
  printf '%s' "$4" >"${work}/jobs.json"
  tr ';' '\n' <<<"${RERUN:-ok}" >"${work}/rerun"
  FAKE="${work}" PATH="${work}/bin:${PATH}" GITHUB_REPOSITORY=automagik-si/omni WAIT_SECONDS=0 \
    MAX_FAILED_CALLS=5 timeout 20 "${SCRIPT}" 42 "${@:5}" >"${work}/out" 2>&1 || got=$?
  [[ "${got}" == "${want}" ]] || fail "'$3' ${*:5}: exit ${got}, want ${want}"
  [[ "$(grep -c '^run rerun' "${work}/calls" || true)" == "${repeats}" ]] || fail "'$3' ${*:5}: wrong number of repeats, want ${repeats}"
}

scenario 0 0 "1 queued;1 in_progress;1 completed success" "${no_mac}"
[[ "$(wc -l <"${work}/calls")" -eq 3 ]] || fail "one look must be one API call"

# A used-up API limit is waited out; an API that never answers is not.
scenario 0 0 "1 queued;403;403;403;403;1 completed success" "${no_mac}"
scenario 1 0 "1 queued;403" "${no_mac}"

# No Mac: repeated, and the old attempt still showing afterwards is not a second failure.
scenario 0 1 "1 queued;1 completed failure;2 queued;2 completed success" "${no_mac}" --retry-unstarted 2
scenario 0 2 "1 completed failure;2 completed failure;3 completed success" "${no_mac}" --retry-unstarted 2
scenario 1 2 "1 completed failure;2 completed failure;3 completed failure" "${no_mac}" --retry-unstarted 2
scenario 1 0 "1 completed failure" "${no_mac}"
grep -Fq -- "run rerun 42 --repo automagik-si/omni --failed" <(scenario 0 1 "1 completed failure;2 completed success" "${no_mac}" --retry-unstarted 1; cat "${work}/calls") ||
  fail "a repeat must name the run and only its failed jobs"

# GitHub took the repeat but its answer was lost, or it refused the first request.
RERUN="HTTP 502;already running" scenario 0 2 "1 completed failure;1 completed failure;2 queued;2 completed success" "${no_mac}" --retry-unstarted 1
RERUN="HTTP 403" scenario 1 5 "1 completed failure" "${no_mac}" --retry-unstarted 1

# Never repeated: a job that ran and failed, also beside one without a runner; a job
# stopped while it ran; a run somebody cancelled; a failure without a failed job.
broken='{"name":"build / Build linux-x64-musl","conclusion":"failure","runner_id":8,"steps":[{}]}'
stopped='{"name":"build / Build linux-x64-musl","conclusion":"cancelled","runner_id":8,"steps":[{}]}'
for job in "${broken}" "${stopped}"; do
  scenario 1 0 "1 completed failure" "$(jq --argjson j "${job}" '.jobs += [$j]' <<<"${no_mac}")" --retry-unstarted 2
done
scenario 1 0 "1 completed cancelled" "${no_mac}" --retry-unstarted 2
scenario 1 0 "1 completed failure" '{"jobs":[{"name":"a","conclusion":"success","runner_id":7,"steps":[{}]}]}' --retry-unstarted 2

for args in "" "x" "42 --retry-unstarted" "42 --retry-unstarted many" "42 --other 1"; do
  # shellcheck disable=SC2086
  if GITHUB_REPOSITORY=automagik-si/omni "${SCRIPT}" ${args} >/dev/null 2>&1; then fail "accepted arguments '${args}'"; fi
done
echo "wait-for-run: ok"
