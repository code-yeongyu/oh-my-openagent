# Sourced by publish.yml's "Prepare release state (generation)" step from the dispatch commit, like
# release-state-stamp.sh: the job checks out the pin, which may predate this file.
#
# retry_git <description> git <args...> runs one remote git call (fetch, ls-remote) with a per-attempt time limit and
# retries it. A TLS handshake to github.com can stall until curl gives up after five minutes, which failed a release
# twice in a row with "SSL connection timeout" before anything was tagged. One stalled attempt now costs a minute.
#
# The command and its arguments are unchanged; only the attempts around it are added. Its stdout is printed once, from
# the attempt that succeeds, so a caller capturing it ($(...)) never sees a failed attempt's partial output. Its stderr
# passes through on every attempt, so the original error stays in the log, and the last failure's exit status is
# returned (124 when the time limit killed it).
#
# A retried attempt runs with git's trace on (GIT_TRACE, and GIT_CURL_VERBOSE without the transfer data) to show where
# it stalls. Git redacts Authorization and Cookie headers in that trace (GIT_TRACE_REDACT, set explicitly here), and
# this job checks out with persist-credentials: false, so no credential is configured for these calls at all.
#
# The time limit is release_git_time_limit below, plain bash with no GNU coreutils: macOS runners have no `timeout`
# (it exited 127 there). It sends TERM when the limit passes, KILL ten seconds later, and returns 124 like timeout does.
#
# Tunables, for tests: RELEASE_GIT_ATTEMPT_SECONDS (default 60) and RELEASE_GIT_RETRY_PAUSES, the seconds slept
# before each retry (default "5 15", so three attempts).

release_git_time_limit() {
  local seconds="$1"
  shift
  local fired pid watchdog status=0
  fired="$(mktemp)"
  rm -f "$fired"
  "$@" &
  pid=$!
  (
    elapsed=0
    while kill -0 "$pid" 2>/dev/null; do
      if [ "$elapsed" -ge "$seconds" ]; then
        : > "$fired"
        kill -TERM "$pid" 2>/dev/null
        grace=0
        while kill -0 "$pid" 2>/dev/null && [ "$grace" -lt 10 ]; do
          command sleep 1
          grace=$(( grace + 1 ))
        done
        kill -KILL "$pid" 2>/dev/null
        exit 0
      fi
      command sleep 1
      elapsed=$(( elapsed + 1 ))
    done
  ) &
  watchdog=$!
  wait "$pid" || status=$?
  wait "$watchdog" 2>/dev/null || true
  if [ -e "$fired" ]; then
    rm -f "$fired"
    return 124
  fi
  return "$status"
}

retry_git() {
  local description="$1"
  shift
  local seconds="${RELEASE_GIT_ATTEMPT_SECONDS:-60}" pauses=() attempt=1 attempts status out
  read -r -a pauses <<< "${RELEASE_GIT_RETRY_PAUSES:-5 15}"
  attempts=$(( ${#pauses[@]} + 1 ))
  out="$(mktemp)"
  while :; do
    if (
      if [ "$attempt" -gt 1 ]; then
        export GIT_TRACE=1 GIT_CURL_VERBOSE=1 GIT_TRACE_CURL_NO_DATA=1 GIT_TRACE_REDACT=1
      fi
      release_git_time_limit "$seconds" "$@"
    ) > "$out"; then
      cat "$out"
      rm -f "$out"
      return 0
    else
      status=$?
    fi
    if [ "$status" -eq 124 ]; then
      echo "::warning::${description}: attempt ${attempt}/${attempts} timed out after ${seconds}s." >&2
    else
      echo "::warning::${description}: attempt ${attempt}/${attempts} failed with exit ${status}." >&2
    fi
    if [ "$attempt" -ge "$attempts" ]; then
      rm -f "$out"
      echo "::error::${description} failed after ${attempts} attempts (last exit ${status}): $*" >&2
      return "$status"
    fi
    echo "::warning::${description}: retrying in ${pauses[$((attempt - 1))]}s with GIT_TRACE and GIT_CURL_VERBOSE on." >&2
    sleep "${pauses[$((attempt - 1))]}"
    attempt=$(( attempt + 1 ))
  done
}
