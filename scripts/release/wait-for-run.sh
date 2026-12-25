#!/usr/bin/env bash
# Wait for a workflow run with few API calls, and exit 0 only when it succeeded.
#
# `gh run watch` asks every 3 seconds. While a macOS build waited for a runner,
# that used up the hourly API limit of the repository token and the release
# stopped. This asks once a minute and rides out calls that fail.
#
# GitHub drops a job no hosted runner picked up: the run ends as `failure` and
# the job as `cancelled` with no runner and no steps. With --retry-unstarted N
# such a run is repeated (failed jobs only) up to N times. A job that ran and
# failed, or a run somebody cancelled, is never repeated.
#
# Usage: wait-for-run.sh <run-id> [--retry-unstarted N]
# Env: GITHUB_REPOSITORY, GH_TOKEN (actions: read, or write to repeat),
#      WAIT_SECONDS between questions (60), MAX_FAILED_CALLS in a row (75).
set -euo pipefail

run_id="${1:-}"
retries=0
if [[ $# -eq 3 && "$2" == "--retry-unstarted" ]]; then
  retries="$3"
elif [[ $# -ne 1 ]]; then
  echo "usage: wait-for-run.sh <run-id> [--retry-unstarted N]" >&2
  exit 2
fi
[[ "${run_id}" =~ ^[0-9]+$ && "${retries}" =~ ^[0-9]$ ]] || {
  echo "::error::invalid run id or retry count" >&2
  exit 2
}
: "${GITHUB_REPOSITORY:?}"
wait_seconds="${WAIT_SECONDS:-60}"
# The API limit resets within the hour, so 75 one-minute tries outlast it.
max_failed_calls="${MAX_FAILED_CALLS:-75}"
api="repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}"

failed_calls=0
# Runs a command until it succeeds; its output is the result.
ask() {
  local out
  while ! out=$("$@"); do
    failed_calls=$((failed_calls + 1))
    if ((failed_calls >= max_failed_calls)); then
      echo "::error::GitHub did not answer ${failed_calls} times in a row" >&2
      return 1
    fi
    echo "GitHub did not answer (${failed_calls}/${max_failed_calls}); asking again in ${wait_seconds}s" >&2
    sleep "${wait_seconds}"
  done
  printf '%s' "${out}"
}

# "yes" when every job that did not succeed was skipped or never got a runner.
unstarted='[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped")]
  | if length > 0 and all(.[]; .conclusion == "cancelled" and (.runner_id // 0) == 0 and (.steps | length) == 0)
    then "yes" else "no" end'

last=""
ended_attempt=0
repeats_refused=0
while true; do
  state=$(ask gh api "${api}" --jq '"\(.run_attempt) \(.status) \(.conclusion)"')
  read -r attempt status conclusion <<<"${state}"
  if [[ "${state}" != "${last}" ]]; then
    echo "run ${run_id}, attempt ${attempt}: ${status} ${conclusion}"
    last="${state}"
  fi
  if [[ "${status}" == "completed" ]]; then
    [[ "${conclusion}" != "success" ]] || exit 0
    if ((attempt > ended_attempt)); then
      ended_attempt="${attempt}"
      never_started=no
      if [[ "${conclusion}" == "failure" ]] && ((retries > 0)); then
        never_started=$(ask gh api "${api}/attempts/${attempt}/jobs?per_page=100" --jq "${unstarted}")
      fi
      if [[ "${never_started}" != "yes" ]]; then
        echo "::error::run ${run_id} ended as ${conclusion}: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${run_id}"
        exit 1
      fi
      retries=$((retries - 1))
      echo "::warning::GitHub had no free runner for run ${run_id}; repeating the jobs that never started (${retries} more after this)"
    fi
    # Still the attempt that ended: ask for the repeat. When GitHub took an
    # earlier request but its answer was lost, this one is refused and the next
    # look shows the new attempt, so a refusal alone decides nothing.
    if ! gh run rerun "${run_id}" --repo "${GITHUB_REPOSITORY}" --failed; then
      repeats_refused=$((repeats_refused + 1))
      ((repeats_refused < max_failed_calls)) || {
        echo "::error::GitHub did not repeat run ${run_id}"
        exit 1
      }
    fi
  fi
  sleep "${wait_seconds}"
done
