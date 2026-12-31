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
/usr/bin/python3 -I -c 'import ctypes' 2>/dev/null || refuse "/usr/bin/python3 is missing (xcode-select --install)"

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

# PIDs under this run's sandbox, whatever their arguments, folder or environment: only its profile lets a
# process write in $tmp yet not $tmp/nowrite, so every one listed is provably from this run.
leftovers() {
  /usr/bin/python3 -I - "$tmp" <<'PY'
import ctypes, subprocess, sys
check = ctypes.CDLL("/usr/lib/libsandbox.1.dylib").sandbox_check
check.restype = ctypes.c_int
check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]  # the path is the variadic argument
def writable(pid, path):  # both paths must exist
    return check(pid, b"file-write-data", 0x40000001, ctypes.c_char_p(path.encode())) == 0
for pid in map(int, subprocess.check_output(["/bin/ps", "-axo", "pid="]).split()):
    if writable(pid, sys.argv[1]) and not writable(pid, sys.argv[1] + "/nowrite"):
        print(pid)
PY
}

tells="" # set once leftovers() is proven on this machine; until then nothing is listed or stopped
probes=""
cleanup() {
  code=$?
  trap - EXIT INT TERM
  local left="" try
  [ -n "$probes" ] && kill -9 $probes 2>/dev/null
  for try in ${tells:+1 2 3 4 5 6}; do
    left=$(leftovers)
    [ -z "$left" ] && break
    sleep 0.5
  done
  if [ -n "$left" ]; then
    echo "FAIL processes: left running by this run:"
    ps -o pid=,command= -p "$(echo $left | tr ' ' ,)"
    kill -9 $left 2>/dev/null
    sleep 0.5
    left=$(leftovers)
    [ -z "$left" ] && echo "all of them are now stopped" || echo "FAIL still running: $(echo $left)"
    code=1
  elif [ -n "$tells" ]; then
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
# the sandbox matches real paths, so a rule written through a symlink would do nothing
real() {
  "$node_bin" -e '
    const fs = require("fs"), path = require("path");
    let p = path.resolve(process.argv[1]);
    const rest = [];
    while (!fs.existsSync(p) && p !== path.dirname(p)) { rest.unshift(path.basename(p)); p = path.dirname(p); }
    console.log(path.join(fs.realpathSync(p), ...rest));
  ' "$1"
}
real_data="$HOME/Library/Application Support/agent-kb"
# $tmp/link proves on every run that a deny given through a symlink works
mkdir "$tmp/denied" && ln -s "$tmp/denied" "$tmp/link"
: >"$tmp/nowrite" # the one file in $tmp the run may not write: how leftovers() knows its own
denied=("$tmp/link" "$real_data" "$HOME/.claude")
for p in "${AGENT_KB_HOME:-}" "${AGENT_KB_VAULT:-}" "${CLAUDE_CONFIG_DIR:-}"; do
  [ -n "$p" ] && denied+=("$p")
done
{
  echo '(version 1)'
  echo '(allow default)'
  echo '(deny network*)'
  echo '(deny file-write*)'
  echo "(allow file-write* (subpath \"$tmp\") (literal \"/dev/null\") (literal \"/dev/tty\"))"
  echo "(deny file-write* (literal \"$tmp/nowrite\"))"
  echo "(deny file-read* (subpath \"$(real "$HOME")\"))"
  # node_modules may be a link to a folder shared between checkouts
  echo "(allow file-read* (subpath \"$repo\") (subpath \"$node_prefix\") (subpath \"$(real "$repo/node_modules")\"))"
  echo '(allow file-read-metadata)'
  # later rules win: these stay unreadable even if the repo or node sits above them
  for p in "${denied[@]}"; do
    echo "(deny file-read* (subpath \"$(real "$p")\"))"
  done
} >"$tmp/guard.sb"
guard() { /usr/bin/sandbox-exec -f "$tmp/guard.sb" "$@"; }

# Reading $1, through whatever path it was given, must be refused by the sandbox.
check_denied() {
  local out
  if [ -d "$1" ]; then
    out=$(guard /bin/ls "$1/" 2>&1) && refuse "guard allowed listing $1"
  elif [ -e "$1" ]; then
    out=$(guard /bin/cat "$1" 2>&1) && refuse "guard allowed reading $1"
  else
    return 0
  fi
  case "$out" in *"Operation not permitted"*) ;; *) refuse "unexpected result reading $1" ;; esac
}

# Fails closed: nothing of agent-kb starts unless every probe behaves.
check_guard() {
  local outside="/tmp/verify-agent-kb-probe.$run_id" p a b found
  guard /usr/bin/true || refuse "the sandbox does not start (already inside another sandbox?)"
  if guard /usr/bin/touch "$outside" 2>/dev/null; then
    rm -f "$outside"
    refuse "guard allowed a write outside the temp folder"
  fi
  guard /usr/bin/touch "$tmp/inside" 2>/dev/null || refuse "guard blocked a write inside the temp folder"
  guard /bin/ls "$HOME/" >/dev/null 2>&1 && refuse "guard allowed listing the home folder"
  for p in "${denied[@]}"; do check_denied "$p"; done
  [ -d "$real_data" ] && echo "guard: listing the real data dir is denied"
  echo "guard: write outside the temp folder is denied"

  # the leftover check must see a detached process of this sandbox, and no other
  (cd / && exec /usr/bin/sandbox-exec -f "$tmp/guard.sb" /bin/sleep 20) &
  a=$!
  probes=$a
  /bin/sleep 20 &
  b=$!
  probes="$a $b"
  sleep 1
  found=$(leftovers)
  kill "$a" "$b" 2>/dev/null
  wait "$a" "$b" 2>/dev/null
  probes=""
  [ "$found" = "$a" ] || refuse "cannot tell this run's processes apart (found: ${found:-none})"
  tells=1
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

# A copy of the code under test; with a file, one piece of it is broken (the text must occur exactly once).
mutant() {
  local dir=$tmp/src-$1 file=$2 from=$3 to=$4 f
  mkdir -p "$dir"
  for f in src bin hooks package.json package-lock.json .mcp.json; do cp -R "$repo/$f" "$dir/"; done
  ln -s "$repo/node_modules" "$dir/node_modules"
  [ -n "$file" ] || return 0
  "$node_bin" -e '
    const fs = require("fs");
    const [file, from, to] = process.argv.slice(1);
    const parts = fs.readFileSync(file, "utf8").split(from);
    if (parts.length !== 2) { console.error(`mutation of ${file}: ${parts.length - 1} matches, need exactly 1`); process.exit(1); }
    fs.writeFileSync(file, parts.join(to.split("\\n").join("\n")));
  ' "$dir/$file" "$from" "$to"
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
  # one broken copy per kind of check: secrets, search, plugin wiring, a second run over the same data
  while IFS='|' read -r name file expect from to; do
    mutant "$name" "$file" "$from" "$to" || exit 1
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
redact|src/redact.js|save-redact|export function redact(text) {|export function redact(text) {\n  return { text, hits: {} };
search|src/search.js|capture-search|export function search(db, raw, opts = {}, now = Date.now()) {|export function search(db, raw, opts = {}, now = Date.now()) {\n  return [];
hooks|hooks/run.sh|recall-hooks|mode=${1:-}|exit 0\nmode=${1:-}
reindex|src/backfill.js|capture-search|cur.size === st.size && cur.mtime_ms === mtime && !renamed|!renamed
EOF
fi

if [ "$(git -C "$repo" status --porcelain)" != "$before" ]; then
  echo "FAIL repo: git status changed during the run"
  result=1
else
  echo "git status unchanged by the run"
fi
exit "$result"
