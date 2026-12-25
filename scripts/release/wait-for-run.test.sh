#!/usr/bin/env bash
# wait-for-run.sh against a fake `gh` that plays one line of a script per question,
# and a fake `sleep` that writes down how long it was asked to wait.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/release/wait-for-run.sh"
work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT
fail() { printf 'FAIL: %s\n' "$*" >&2; [[ ! -f "${work}/out" ]] || tail -n 5 "${work}/out" >&2; exit 1; }
[[ -x "${SCRIPT}" ]] || fail "missing executable ${SCRIPT}"

mkdir "${work}/bin"
cat >"${work}/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${FAKE}/calls"
next() { # the next line of a script; its last line repeats
  local n line
  n=$(($(cat "${FAKE}/$1.at") + 1))
  echo "${n}" >"${FAKE}/$1.at"
  line=$(sed -n "${n}p" "${FAKE}/$1")
  printf '%s' "${line:-$(tail -n 1 "${FAKE}/$1")}"
}
refuse() { echo "$1" >&2; exit 1; }
case "$1 $2" in
  "run rerun") answer=$(next rerun); [[ "${answer}" == ok ]] || refuse "${answer}" ;;
  api*/attempts/*/jobs\?per_page=100)
    answer=$(next lookup); [[ "${answer}" == ok ]] || refuse "${answer}"
    attempt="${2##*/attempts/}"
    jq -r "$4" "${FAKE}/jobs-${attempt%%/*}" ;;
  "api repos/automagik-si/omni/actions/runs/42")
    answer=$(next runs); [[ "${answer}" != 403 ]] || refuse "HTTP 403: API rate limit exceeded"
    read -r attempt status conclusion <<<"${answer}"
    jq -rn --argjson a "${attempt}" --arg s "${status}" --arg c "${conclusion}" \
      "{run_attempt: \$a, status: \$s, conclusion: (if \$c == \"\" then null else \$c end)} | $4" ;;
  *) refuse "unexpected gh $*" ;;
esac
GH
# shellcheck disable=SC2016
printf '#!/usr/bin/env bash\necho "$1" >>"${FAKE}/sleeps"\n' >"${work}/bin/sleep"
chmod +x "${work}/bin/gh" "${work}/bin/sleep"

job() { printf '{"name":"%s","conclusion":%s,"runner_id":%s,"steps":%s}' "$@"; }
jobs() { local IFS=,; printf '{"jobs":[%s]}' "$*"; }
linux=$(job "build / Build linux-arm64" '"success"' 7 '[{}]')
mac=$(job "build / Build darwin-arm64" '"cancelled"' 0 '[]')
publish=$(job publish '"skipped"' null '[]')
# The jobs of a release GitHub had no Mac for (runs 51238313456 and 51686419614).
no_mac=$(jobs "${linux}" "${mac}" "${publish}")
broken=$(jobs "${linux}" "$(job "build / Build darwin-arm64" '"failure"' 8 '[{}]')" "${publish}")

times() { local i; for ((i = 0; i < $1; i++)); do printf '%s;' "$2"; done; }
# scenario <name> <want exit> <want repeats> <run answers, ;-separated> [args]
# JOBS_1..3: the jobs of each attempt. RERUN, LOOKUP: answers to a repeat and to a jobs lookup.
scenario() {
  local name="$1" want="$2" repeats="$3" answers="$4" got=0 script
  for script in runs rerun lookup; do echo 0 >"${work}/${script}.at"; done
  : >"${work}/calls"; : >"${work}/sleeps"
  tr ';' '\n' <<<"${answers}" >"${work}/runs"
  tr ';' '\n' <<<"${RERUN:-ok}" >"${work}/rerun"
  tr ';' '\n' <<<"${LOOKUP:-ok}" >"${work}/lookup"
  printf '%s' "${JOBS_1:-${no_mac}}" >"${work}/jobs-1"
  printf '%s' "${JOBS_2:-${no_mac}}" >"${work}/jobs-2"
  printf '%s' "${JOBS_3:-${no_mac}}" >"${work}/jobs-3"
  FAKE="${work}" PATH="${work}/bin:${PATH}" GITHUB_REPOSITORY=automagik-si/omni \
    timeout 30 "${SCRIPT}" 42 "${@:5}" >"${work}/out" 2>&1 || got=$?
  [[ "${got}" == "${want}" ]] || fail "${name}: exit ${got}, want ${want}"
  got=$(grep -c '^run rerun' "${work}/calls" || true)
  [[ "${got}" == "${repeats}" ]] || fail "${name}: ${got} repeats asked, want ${repeats}"
}
gone="1 completed failure" # GitHub dropped the Mac build of attempt 1

scenario "a normal run" 0 0 "1 queued;1 in_progress;1 completed success"
[[ "$(wc -l <"${work}/calls")" -eq 3 ]] || fail "one look must be one API call"
[[ "$(sort -u "${work}/sleeps")" == 60 ]] || fail "must ask once a minute"

# The API limit resets within the hour: waited out. An API that never answers is not.
scenario "an hour of refused calls" 0 0 "1 queued;$(times 60 403)1 completed success"
scenario "refused calls only" 1 0 "403"
[[ "$(wc -l <"${work}/calls")" -eq 75 ]] || fail "must stop asking after 75 refused calls"

scenario "no Mac once" 0 1 "1 queued;${gone};${gone};2 queued;2 completed success" --retry-unstarted 2
grep -Fxq -- "run rerun 42 --repo automagik-si/omni --failed" "${work}/calls" || fail "a repeat must name the run and only its failed jobs"
scenario "no Mac twice" 0 2 "${gone};${gone};2 completed failure;2 completed failure;3 completed success" --retry-unstarted 2
scenario "no Mac three times" 1 2 "${gone};${gone};2 completed failure;2 completed failure;3 completed failure" --retry-unstarted 2
scenario "no repeats allowed" 1 0 "${gone}"

# One accepted repeat is one repeat, however long GitHub shows the attempt that ended.
scenario "the old attempt still shows" 0 1 "$(times 6 "${gone}")2 completed success" --retry-unstarted 2
scenario "the repeat never shows" 1 1 "${gone}" --retry-unstarted 2
scenario "an older attempt shows again" 0 2 "${gone};${gone};2 completed failure;2 completed failure;${gone};3 completed success" --retry-unstarted 2

# A repeat that was refused, or taken while its answer was lost.
RERUN="HTTP 502;ok" scenario "refused once" 0 2 "$(times 3 "${gone}")2 completed success" --retry-unstarted 1
RERUN="HTTP 502" scenario "taken, answer lost" 0 1 "${gone};${gone};2 queued;2 completed success" --retry-unstarted 1
RERUN="ok;HTTP 502" scenario "refused, then an older attempt shows" 0 2 "${gone};${gone};2 completed failure;2 completed failure;${gone};3 completed success" --retry-unstarted 2
JOBS_2="${broken}" RERUN="HTTP 502" scenario "answer lost, new attempt seen, then the old one again" 1 1 "${gone};${gone};2 in_progress;${gone};2 completed failure" --retry-unstarted 2
RERUN="HTTP 403" scenario "always refused" 1 75 "${gone}" --retry-unstarted 1
RERUN="HTTP 502" scenario "the last request was taken" 0 75 "$(times 76 "${gone}")2 completed success" --retry-unstarted 1
RERUN="$(times 74 "HTTP 502")ok;HTTP 502;ok" scenario "refusals of one attempt do not count for the next" 0 77 \
  "$(times 76 "${gone}")$(times 3 "2 completed failure")3 completed success" --retry-unstarted 2

# Somebody repeated the run while the jobs of the old attempt were being looked up.
JOBS_2="${broken}" LOOKUP="HTTP 502;HTTP 502;ok" scenario "a newer real failure" 1 0 "${gone};2 completed failure" --retry-unstarted 2
scenario "a newer run is going" 0 0 "${gone};2 in_progress;2 completed success" --retry-unstarted 2

# Never repeated: anything that ran, also beside a build without a runner.
JOBS_1="${broken}" scenario "a real failure" 1 0 "${gone}" --retry-unstarted 2
JOBS_1=$(jobs "${mac}" "$(job lint '"failure"' 8 '[{}]')") scenario "a real failure and no Mac" 1 0 "${gone}" --retry-unstarted 2
JOBS_1=$(jobs "${linux}" "$(job mac '"cancelled"' 8 '[]')") scenario "stopped with a runner, before a step" 1 0 "${gone}" --retry-unstarted 2
JOBS_1=$(jobs "${linux}" "$(job mac '"cancelled"' 0 '[{}]')") scenario "stopped after a step" 1 0 "${gone}" --retry-unstarted 2
JOBS_1=$(jobs "${linux}") scenario "a failure without a failed job" 1 0 "${gone}" --retry-unstarted 2
JOBS_2="${broken}" scenario "a real failure after a repeat" 1 1 "${gone};${gone};2 completed failure" --retry-unstarted 2
scenario "a cancelled run" 1 0 "1 completed cancelled" --retry-unstarted 2
scenario "cancelled after a repeat" 1 1 "${gone};${gone};2 completed cancelled" --retry-unstarted 2

for args in "" "x" "42 --retry-unstarted" "42 --retry-unstarted many" "42 --other 1"; do
  # shellcheck disable=SC2086
  if GITHUB_REPOSITORY=automagik-si/omni "${SCRIPT}" ${args} >/dev/null 2>&1; then fail "accepted arguments '${args}'"; fi
done
echo "wait-for-run: ok"
