# Changelog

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
