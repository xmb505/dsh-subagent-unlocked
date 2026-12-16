# dsh-subagent-unlocked

Runtime unlock for the official DeepSeek Harness subagent stack.

It is a single Host bundle that patches the official subagent plugins at runtime:

- **Removes the subagent settings page** — disables `ui-settings-subagent` and the static `subagent-model-selection-settings` plugins (including the duplicate `dsh-tui-subagent-model-selection-settings` row mounted by mixed TUI profiles, when present).
- **Unlimited recursion and spawning** — overrides the official depth check and active-child capacity. No profile or `node_modules` file is edited.
- **Any model, any provider** — `subagent` and `subagent_fork` accept optional `provider`, `model`, and `reasoning_effort`; omit them to inherit the parent route. No allowlist.
- **Live model catalog** — `list_subagent_models` queries registered providers, models, and reasoning efforts on every call; no hard-coded or session-snapshotted list.
- **Direct-parent model switching** — new `switch_model` tool. A model may switch a live **direct child** only; it cannot switch itself, its parent, a sibling, or the root agent. The human changes the root model through the existing interface. The change takes effect at the target's next model step.
- **Prompt and tool guidance** — tool descriptions and a system-prompt section document the new capabilities and restrictions.

## Install

Install this directory as a bundle in the profile (Plugins → Add plugin → local directory, or `plugin_manager` `install_bundle` with this directory). Installing it activates the Host plugin and the bundle's `cordis.patch.yml`.

The bundle is written for DSH `0.2.2-rc.5`. It relies on the live official tool definitions, `ctx.subagents` methods, the subagent manager capacity field, and `agent.model.select()`. When an official shape no longer matches, the plugin fails loudly instead of silently skipping the patch.

## Optional manual caps

No settings UI is added. To reintroduce a cap manually, add `config` to the installed plugin row in the profile patch:

```yaml
- id: subagent-unlocked
  config:
    maxDepth: 100          # omit for unlimited
    maxActiveSubagents: 100 # omit for unlimited
```

## `switch_model`

Parameters:

| Field | Required | Meaning |
| --- | --- | --- |
| `target` | yes | Agent name (for example `worker-1`, or `worker-1/sub-1` for a grandchild) or session id of a live direct child |
| `provider` | yes | Registered LLM provider id |
| `model` | yes | Model id within that provider |
| `reasoning_effort` | no | Reasoning effort id; omit for the model default |

Only the target's **direct parent** may call it. Self-switches, root-agent switches, sibling switches, ancestor switches, and cold/not-live targets are rejected. Running children can be queued; the in-flight request is unchanged and the next model step uses the new route.

## Uninstall

Removing the bundle re-enables the official settings rows and their static model policy. The Host plugin restores the official depth method, manager capacity reader, and tool definitions. The user profile's existing `subagent` limits and `allowedModels` were never changed, so official behavior returns as configured.

## Limitations

- Supports the official standard tool names `subagent`, `subagent_fork`, and `list_subagent_models`; custom-renamed delegation tools are not auto-detected.
- Backend wiring follows the official standard presets (`subagent` → `spawn`, `subagent_fork` → `fork`). Per-tool `agentOptions`, a configured default `agentPreset`, and custom backend provider names are not carried through; the shipped standard/ptc/cordis presets do not set them. `agent_preset` is only accepted when the original tool schema advertises it, and must match its enum.
- Tool definitions are rewritten at runtime, so argument validation is performed by this plugin rather than by the official `defineTool()` wrapper. It preserves the required/preset checks but does not reproduce `HarnessError` error codes.
- Does not resume cold subagents to switch their model; wake or message them first, or choose the model when spawning.
- Does not switch the root agent's model via tool; use the existing human-facing model selector.
- Not a fork of the official delegation tools: it mutates their registered definitions in place so their visibility and identity checks stay intact.
