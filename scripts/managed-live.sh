#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

case "${1:-}" in
  "") export G_LIVE_FOLLOWUP=0 ;;
  --follow-up) export G_LIVE_FOLLOWUP=1 ;;
  *) printf '%s\n' 'Usage: scripts/managed-live.sh [--follow-up]' >&2; exit 2 ;;
esac

# Compile before loading credentials so build tools never inherit them.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/home/mir/.cache/lumina-e-target}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-6}"
test_build=$(cargo test --manifest-path src-tauri/Cargo.toml --locked --lib --no-run --message-format=json)
test_binary=$(node -e '
  const fs = require("node:fs");
  const messages = fs.readFileSync(0, "utf8").trim().split("\n").map(JSON.parse);
  const test = messages.find(({ reason, target, profile, executable }) =>
    reason === "compiler-artifact" && target.name === "lumina_lib" && profile.test && executable);
  if (!test) process.exit(1);
  process.stdout.write(test.executable);
' <<< "$test_build")

set -a
if ! { . "${G_LIVE_ADMIN_ENV:-/home/mir/lumina-e2e.env}" &&
       . "${G_LIVE_UPSTREAM_ENV:-/home/mir/Documents/worktrees/tranapi/S1/.env.spike}"; } >/dev/null 2>&1; then
  printf '%s\n' 'BLOCKED credential sources could not be loaded' >&2
  exit 2
fi
set +a
export G_LIVE_AGENT_INSTRUCTIONS
G_LIVE_AGENT_INSTRUCTIONS=$(env -u TRANAPI_ADMIN_PASSWORD -u ZNT_TEST_KEY -u TEXT_TEST_KEY \
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import ts from "typescript";
    const source = readFileSync("src/features/agent/application/agentInstructions.ts", "utf8");
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const { buildAgentInstructions } = await import(
      "data:text/javascript;base64," + Buffer.from(outputText).toString("base64")
    );
    process.stdout.write(buildAgentInstructions({
      budget: { limit: 1, used: 0 }, requestedImageCount: null, vision: false, imageResolution: "1K",
    }));
  ')
export G_LIVE_DATA
mkdir -p .reports
G_LIVE_DATA=$(mktemp -d .reports/g-live.XXXXXXXX)
cleanup_local() {
  if rm -rf -- "$G_LIVE_DATA" && [[ ! -e "$G_LIVE_DATA" ]]; then
    printf '%s\n' 'G 11 local_cleanup PASS temporary app data removed, passwords held in memory'
  else
    printf '%s\n' 'G 11 local_cleanup FAIL temporary app data removal failed' >&2
    return 1
  fi
}
trap cleanup_local EXIT
exec_status=0
"$test_binary" managed::state::live_e2e::tranapi_managed_live --exact --ignored --nocapture || exec_status=$?
exit "$exec_status"
