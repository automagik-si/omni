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
# Env: GITHUB_REPOSITORY, GH_TOKEN (actions: read, or write to repeat).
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
wait_seconds=60
# The API limit resets within the hour, so 75 one-minute tries outlast it.
max_tries=75
api="repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}"

# Runs a command until it succeeds; its output is the result.
ask() {
  local out tries=0
  while ! out=$("$@"); do
    tries=$((tries + 1))
    if ((tries >= max_tries)); then
      echo "::error::GitHub did not answer ${tries} times in a row" >&2
      return 1
    fi
    echo "GitHub did not answer (${tries}/${max_tries}); asking again in ${wait_seconds}s" >&2
    sleep "${wait_seconds}"
  done
  printf '%s' "${out}"
}

look() { ask gh api "${api}" --jq '"\(.run_attempt) \(.status) \(.conclusion)"'; }

# "yes" when every job that did not succeed was skipped or never got a runner.
unstarted='[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped")]
  | if length > 0 and all(.[]; .conclusion == "cancelled" and (.runner_id // 0) == 0 and (.steps | length) == 0)
    then "yes" else "no" end'

last=""
newest=0    # the newest attempt GitHub has shown
repeating=0 # the ended attempt a repeat was decided for
accepted=no
tries=0
while true; do
  state=$(look)
  read -r attempt status conclusion <<<"${state}"
  # GitHub can show an older attempt again. It says nothing about the newest one.
  if ((attempt < newest)); then
    sleep "${wait_seconds}"
    continue
  fi
  newest="${attempt}"
  if [[ "${state}" != "${last}" ]]; then
    echo "run ${run_id}, attempt ${attempt}: ${status} ${conclusion}"
    last="${state}"
  fi
  if [[ "${status}" == "completed" ]]; then
    [[ "${conclusion}" != "success" ]] || exit 0
    if ((attempt > repeating)); then
      never_started=no
      if [[ "${conclusion}" == "failure" ]] && ((retries > 0)); then
        never_started=$(ask gh api "${api}/attempts/${attempt}/jobs?per_page=100" --jq "${unstarted}")
      fi
      if [[ "${never_started}" != "yes" ]]; then
        echo "::error::run ${run_id} ended as ${conclusion}: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY}/actions/runs/${run_id}"
        exit 1
      fi
      repeating="${attempt}"
      accepted=no
      tries=0
      retries=$((retries - 1))
      echo "::warning::GitHub had no free runner for run ${run_id}; repeating the jobs that never started (${retries} more after this)"
      # Look again before the request: it names only the run, and the jobs of
      # this attempt can have taken long to read.
      continue
    fi
    # The new attempt does not show yet. Once GitHub accepted the repeat, only
    # wait for it. A refusal can also be a repeat whose answer was lost, so the
    # next look comes before the next request, and before giving up.
    if ((tries >= max_tries)); then
      echo "::error::GitHub did not repeat run ${run_id}"
      exit 1
    fi
    tries=$((tries + 1))
    if [[ "${accepted}" == "no" ]] && gh run rerun "${run_id}" --repo "${GITHUB_REPOSITORY}" --failed; then
      accepted=yes
    fi
  fi
  sleep "${wait_seconds}"
done
