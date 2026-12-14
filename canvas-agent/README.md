# Lumina Canvas Agent

`@lumina/canvas-agent` connects an external MCP client to the project currently open in Lumina.

## Development setup

From the Lumina repository root:

```bash
npm ci --prefix canvas-agent
npm run canvas-agent:build
npm run canvas-agent:config
```

Copy the displayed URL and token into Lumina under **Settings > External Agent**, enable the
connection, then keep the bridge running in a terminal:

```bash
npm run canvas-agent:start
```

Register the stdio entry with Codex using an absolute path:

```bash
codex mcp add lumina -- node /absolute/path/to/Lumina/canvas-agent/dist/index.js mcp
```

Remove the development registration with:

```bash
codex mcp remove lumina
```
