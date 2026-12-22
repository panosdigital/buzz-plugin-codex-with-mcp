# Changelog

## 0.1.8 — 2026-12-22

- Choose which Codex-configured MCP servers each agent can use in Buzz Desktop 1.0.21+’s native **MCP servers** settings card, preserving Codex authentication, approval policies, and tool restrictions.
- External MCP servers start off by default—including on first update—and saved per-agent choices match by exact Codex server name, persist across settings edits, reloads, and plugin updates, and apply on the next turn without restarting the agent.
- Honors Buzz’s MCP pause state while keeping the internal Buzz bridge active; enabled Buzz-managed custom MCP entries remain unsupported and block execution until disabled or removed.

## 0.1.7 — 2026-12-20

- Configure device-wide and per-agent environment variables in Buzz Desktop 1.0.22+’s native **Environment variables** settings (adds the `agentEnv` host grant on upgrade; older Buzz builds fall back cleanly).
- Buzz Desktop 1.0.21+ can offer to resume interrupted mentions after you sign back into Codex.
- Cooperate with Buzz’s shared process limit on Buzz Desktop 1.0.22+ by making room for foreground mentions and yielding idle warm Codex processes when another harness needs a slot.
- Show Buzz’s inline model picker in chat when an agent’s configured model is retired or unavailable on Buzz Desktop 1.0.22+.
- Pass the active conversation to Buzz’s system prompt builder so session framing matches the composer instruction preview.
- Preserve total prompt token counts in Usage reporting when a rollout omits cache counts, fixing estimated costs and cache-hit rates on Buzz Desktop 1.0.22+.

## 0.1.6 — 2026-12-19

- Cache settled Codex sessions and their subagent trees in memory so warm Usage and Attention refreshes skip re-reading unchanged history while still picking up new or missing subagent rollouts.

## 0.1.5 — 2026-12-19

- Drop stale or superseded wakes cleanly before Codex starts a turn, without losing queued notes or posting error replies.
- Keep Buzz workspace tools working in private chats on Buzz Desktop 1.0.22+.

## 0.1.4 — 2026-12-06

- Switch conversations in Activity with Buzz’s native conversation picker.
- The README now shows the plugin icon.

## 0.1.3 — 2026-12-06

- See token usage for saved Codex sessions and their subagents in Buzz’s Usage dashboard.
- Updated the description and added a category and tags for the Buzz plugin sidebar.

## 0.1.2 — 2026-11-30

- Follow-up messages can reuse the loaded Codex thread and its MCP connections.
- The plugin now retains at most two idle Codex processes, each for up to five minutes.
- Open live and saved transcripts in Buzz’s built-in Activity viewer.
- Added listing details for the Buzz marketplace and updated the plugin icon.

## 0.1.1 — 2026-11-18

- Choose a thinking level in Buzz’s composer. In ordinary conversations, it applies to the next turn. Solo chats keep it until you reset it.
- The Model and Thinking dropdowns now match the style of the harness picker.

## 0.1.0 — 2026-11-18

- Initial release of Codex with MCP. Run local Codex agents in Buzz with your configured MCP servers.
