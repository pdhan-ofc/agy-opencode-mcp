#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_DIR="${AGY_WORKERS_DEFAULT_DIR:-$(dirname "$REPO_DIR")}"
WITH_AGENTS=false

for arg in "$@"; do
  case "$arg" in
    --with-agents)
      WITH_AGENTS=true
      ;;
    --default-dir=*)
      DEFAULT_DIR="${arg#*=}"
      ;;
    --help|-h)
      echo "Usage: ./install.sh [--with-agents] [--default-dir=/path/to/workspace]"
      echo ""
      echo "  --with-agents          Append AGENTS.example.md rules into ~/.gemini/config/AGENTS.md"
      echo "  --default-dir=PATH     Set AGY_WORKERS_DEFAULT_DIR in ~/.gemini/config/mcp_config.json"
      exit 0
      ;;
  esac
done

echo "==> [1/4] Checking Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 20) is required." >&2
  exit 1
fi
node -v

echo "==> [2/4] Installing dependencies & building agy-workers..."
cd "$REPO_DIR"
if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi
npm run build
chmod +x "$REPO_DIR/dist/index.js"

echo "==> [3/4] Initializing ~/.agy-workers/config.json (if missing)..."
node "$REPO_DIR/dist/index.js" init

echo "==> [4/4] Registering agy-workers in ~/.gemini/config/mcp_config.json..."
MCP_CONFIG="$HOME/.gemini/config/mcp_config.json"
mkdir -p "$(dirname "$MCP_CONFIG")"

node - "$MCP_CONFIG" "$REPO_DIR/dist/index.js" "$DEFAULT_DIR" <<'EOF'
const fs = require("node:fs");
const [mcpPath, entryPath, defaultDir] = process.argv.slice(2);

let data = {};
if (fs.existsSync(mcpPath)) {
  const raw = fs.readFileSync(mcpPath, "utf8").trim();
  if (raw) {
    data = JSON.parse(raw);
  }
}
if (!data.mcpServers || typeof data.mcpServers !== "object") {
  data.mcpServers = {};
}
data.mcpServers["agy-workers"] = {
  command: "node",
  args: [entryPath],
  env: {
    AGY_WORKERS_DEFAULT_DIR: defaultDir,
  },
};
fs.writeFileSync(mcpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
console.log("Registered agy-workers in " + mcpPath);
EOF

if [ "$WITH_AGENTS" = true ]; then
  AGENTS_FILE="$HOME/.gemini/config/AGENTS.md"
  MARKER="# Working with \`agy-workers\` (OpenCode SDK MCP)"
  if [ -f "$AGENTS_FILE" ] && grep -qF "$MARKER" "$AGENTS_FILE"; then
    echo "AGENTS.md already contains agy-workers instructions; skipping."
  else
    printf "\n" >> "$AGENTS_FILE"
    cat "$REPO_DIR/AGENTS.example.md" >> "$AGENTS_FILE"
    echo "Appended agy-workers instructions to $AGENTS_FILE"
  fi
fi

echo ""
if ! PATH="$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.bun/bin:$PATH" command -v opencode >/dev/null 2>&1; then
  echo "NOTE: 'opencode' binary was not found in PATH."
  echo "Install it with: curl -fsSL https://opencode.ai/install | bash"
  echo "Then login/configure your provider and verify models with: opencode models"
else
  echo "OpenCode detected: $(PATH="$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.bun/bin:$PATH" command -v opencode)"
fi

echo ""
echo "Done! Review ~/.agy-workers/config.json, then start a new agy session."
