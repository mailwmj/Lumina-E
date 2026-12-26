# Lumina Canvas Agent

`@lumina/canvas-agent` connects an external MCP client to the project currently open in Lumina.

## Desktop setup

In **Settings > External Agent**, enable access for trusted local clients. Copy the generated
`mcpServers` JSON, or use the same `command` and `args` fields in your client's stdio settings.
Codex users can instead copy and run the displayed registration command. Keep the paths private.
No token belongs in your MCP client configuration. Restart the client and open a Lumina project.
The packaged server supports MCP 2026-07-28 discovery and legacy initialization.

## Shot workflows

Read `canvas_get_state` and call `canvas_list_models` with its `projectId`. Use the exact public
model IDs or omit them to select compatible models. Review the resolved settings after building.
For example, `canvas_build_workflow` can reuse an existing image and prepare a second shot
with four candidates. Replace the project, revision and image placeholders with live IDs.

```json
{
  "projectId": "<project>",
  "baseRevision": "<revision>",
  "shots": [
    { "id": "01", "video": { "prompt": "Pan left", "references": ["<image node>"] } },
    {
      "id": "02",
      "image": { "prompt": "A moonlit harbor", "outputCount": 4 },
      "video": { "prompt": "Drift forward", "inputMode": "first-last", "references": ["$image", "<image node>"] }
    }
  ]
}
```

To import files in the same undo step, add `images` with a distinct `clientId` and absolute
`source` per file. Use those client IDs in reference order. Building never starts generation.

Only after explicit authorization for the charges, pass a fresh `requestId`, the current
`projectId` and `baseRevision`, and the generator `nodeIds` to `canvas_run_workflow`.
Include both stages to use the first successful batch's first candidate automatically when
nothing is pinned. A failed candidate blocks that dependency. To pick manually, run only the
image stage, inspect ready nodes with `canvas_get_node_images`, call
`canvas_select_workflow_image`, refresh the revision, then run the video stage with a new ID.
After reconnecting or restarting Lumina, sign in to the same account and reopen the project.
Call `canvas_workflow_status` with the original project and request ID. Native jobs with
saved identifiers resume polling. No pending authorization survives restart. Inspect uncertain
results in Lumina and never submit another request to retry a lost response. To continue a
confirmed unsubmitted video step, select a ready candidate if needed, read the latest revision,
and obtain explicit authorization to run only that video node with a fresh request ID.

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
