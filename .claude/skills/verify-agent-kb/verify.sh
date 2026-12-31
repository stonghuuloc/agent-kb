#!/bin/bash
# usage: verify.sh [--doctor | --self-test]   (macOS only; see SKILL.md)
set -u -o pipefail
trap '' PIPE # a reader that stops early must not cut cleanup short

mode=${1:-run}
case "$mode" in run | --doctor | --self-test) ;; *) echo "usage: verify.sh [--doctor | --self-test]" >&2; exit 2 ;; esac

refuse() {
  echo "REFUSED: $1" >&2
  exit 2
}

[ "$(uname)" = Darwin ] || refuse "macOS only: the sandbox guard is sandbox-exec"
[ -x /usr/bin/sandbox-exec ] || refuse "/usr/bin/sandbox-exec is missing"

skill=$(cd "$(dirname "$0")" && pwd -P)
repo=$(cd "$skill/../../.." && pwd -P)
node_bin=$(command -v node) || refuse "node not found (needs >= 22.16)"
"$node_bin" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 16) ? 0 : 1)' ||
  refuse "node $("$node_bin" --version) is older than 22.16"
[ -d "$repo/node_modules/@modelcontextprotocol" ] || refuse "no dependencies: run 'npm ci --ignore-scripts' in $repo"

tmp=$(mktemp -d /tmp/verify-agent-kb.XXXXXX) || refuse "mktemp failed"
tmp=$(cd "$tmp" && pwd -P)
run_id=${tmp##*/}
evidence=/tmp/agent-kb-verify-evidence/$run_id

cleanup() {
  code=$?
  trap - EXIT INT TERM
  if pgrep -f "$run_id" >/dev/null; then
    echo "FAIL processes: still running: $(pgrep -f "$run_id" | tr '\n' ' ')"
    code=1
  else
    echo "processes left from this run: none"
  fi
  mkdir -p "$evidence"
  for d in "$tmp"/*/evidence; do
    [ -d "$d" ] || continue
    name=${d%/evidence}
    cp -R "$d" "$evidence/${name##*/}"
  done
  # only ever the folder mktemp made above
  case "$tmp" in /private/tmp/verify-agent-kb.*) rm -rf "$tmp" ;; esac
  if [ -e "$tmp" ]; then
    echo "FAIL cleanup: $tmp is still there"
    code=1
  else
    echo "temp folder removed: $tmp"
  fi
  echo "evidence: $evidence"
  echo "exit $code"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- guard: writes only under $tmp, no network, no reads of the home folder beyond this repo and node
node_prefix=$("$node_bin" -p 'require("path").resolve(process.execPath, "../..")')
real_data="$HOME/Library/Application Support/agent-kb"
mkdir "$tmp/denied" && echo canary >"$tmp/denied/canary"
{
  echo '(version 1)'
  echo '(allow default)'
  echo '(deny network*)'
  echo '(deny file-write*)'
  echo "(allow file-write* (subpath \"$tmp\") (literal \"/dev/null\") (literal \"/dev/tty\"))"
  echo "(deny file-read* (subpath \"$HOME\"))"
  echo "(allow file-read* (subpath \"$repo\") (subpath \"$node_prefix\"))"
  echo '(allow file-read-metadata)'
  # later rules win: these stay unreadable even if the repo or node sits above them
  for p in "$tmp/denied" "$real_data" "$HOME/.claude" "${AGENT_KB_HOME:-}" "${AGENT_KB_VAULT:-}" "${CLAUDE_CONFIG_DIR:-}"; do
    [ -n "$p" ] && echo "(deny file-read* (subpath \"$p\"))"
  done
} >"$tmp/guard.sb"
guard() { /usr/bin/sandbox-exec -f "$tmp/guard.sb" "$@"; }

# Fails closed: nothing of agent-kb starts unless every probe behaves.
check_guard() {
  local outside="/tmp/verify-agent-kb-probe.$run_id" out
  guard /usr/bin/true || refuse "the sandbox does not start (already inside another sandbox?)"
  if guard /usr/bin/touch "$outside" 2>/dev/null; then
    rm -f "$outside"
    refuse "guard allowed a write outside the temp folder"
  fi
  guard /usr/bin/touch "$tmp/inside" 2>/dev/null || refuse "guard blocked a write inside the temp folder"
  guard /bin/cat "$tmp/denied/canary" >/dev/null 2>&1 && refuse "guard allowed a denied read"
  guard /bin/ls "$HOME" >/dev/null 2>&1 && refuse "guard allowed listing the home folder"
  if [ -d "$real_data" ]; then
    out=$(guard /bin/ls "$real_data" 2>&1) && refuse "guard allowed listing the real data dir"
    case "$out" in *"Operation not permitted"*) ;; *) refuse "unexpected result listing the real data dir" ;; esac
    echo "guard: listing the real data dir is denied"
  else
    echo "guard: no real data dir on this machine (denied reads proven by the canary)"
  fi
  echo "guard: write outside the temp folder is denied"
}

# Runs the drive against the code in $1, in its own empty home, data and vault under $tmp/$2.
drive() {
  local src=$1 root=$tmp/$2
  mkdir -p "$root/home" "$root/data" "$root/tmp" "$root/vault" "$root/evidence"
  env -i PATH="$(dirname "$node_bin"):/usr/bin:/bin:/usr/sbin:/sbin" HOME="$root/home" TMPDIR="$root/tmp" \
    AGENT_KB_HOME="$root/data" AGENT_KB_SWEEP=off \
    /usr/bin/sandbox-exec -f "$tmp/guard.sb" \
    "$node_bin" --disable-warning=ExperimentalWarning "$skill/drive.mjs" "$src" "$root" 2>&1 | tee "$root/evidence/drive.log"
}

# A copy of the code under test with one function broken; fails unless exactly one line matched.
mutant() {
  local dir=$tmp/src-$1 file=$2 signature=$3 body=$4
  mkdir -p "$dir"
  [ -e "$dir/src" ] || cp -R "$repo/src" "$repo/bin" "$repo/package.json" "$dir/"
  ln -sfn "$repo/node_modules" "$dir/node_modules"
  [ -n "$file" ] || return 0
  "$node_bin" -e '
    const fs = require("fs");
    const [file, signature, body] = process.argv.slice(1);
    const re = new RegExp("^export function " + signature + "\\(.*\\) \\{$", "gm");
    const text = fs.readFileSync(file, "utf8");
    const n = (text.match(re) || []).length;
    if (n !== 1) { console.error(`mutation ${signature}: ${n} matches, need exactly 1`); process.exit(1); }
    fs.writeFileSync(file, text.replace(re, (line) => line + "\n  " + body));
  ' "$dir/$file" "$signature" "$body"
}

check_guard
[ "$mode" = --doctor ] && {
  echo "doctor: ok (node $("$node_bin" --version), $repo at $(git -C "$repo" rev-parse --short HEAD))"
  exit 0
}

before=$(git -C "$repo" status --porcelain)
result=0

if [ "$mode" = run ]; then
  drive "$repo" main || result=1
else
  mutant control "" "" "" || exit 1
  echo "== control: unbroken copy, must pass"
  drive "$tmp/src-control" control || result=1
  while read -r name file signature expect body; do
    mutant "$name" "$file" "$signature" "$body" || exit 1
    echo "== mutant $name: must fail at $expect"
    drive "$tmp/src-$name" "$name"
    code=$?
    if [ "$code" -ne 0 ] && grep -q "^FAIL $expect" "$tmp/$name/evidence/drive.log"; then
      echo "CAUGHT $name (drive exit $code, FAIL $expect)"
    else
      echo "MISSED $name (drive exit $code)"
      result=1
    fi
  done <<'EOF'
redact src/redact.js redact save-redact return { text, hits: {} };
search src/search.js search capture-search return [];
EOF
fi

if [ "$(git -C "$repo" status --porcelain)" != "$before" ]; then
  echo "FAIL repo: git status changed during the run"
  result=1
else
  echo "git status unchanged by the run"
fi
exit "$result"
