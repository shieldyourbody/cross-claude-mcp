# Teammate bridge: loads by itself, says if it is connected (bridge v0.7.0)

Asked for by R on 2026-12-29, after the Dec 28 call with Vicky. Teammate setup is in `docs/teammate-onboarding.md`.

## What failed on Dec 28
1. The bridge only loaded with `--mcp-config ... --dangerously-load-development-channels ...`.
2. Vicky's Claude answered "is it connected" from its built-in session list (ListAgents), which only covers one computer.
3. Nothing on screen said the bridge was missing.
4. With the bridge loaded, R's reply (#5794) was still lost. Delivery used Channels, which need the organization policy, and a Claude behind a local proxy does not fetch it.
5. There was no way to read a missed message.

## Design
| Part | How |
|---|---|
| Loads by itself | `bridge/setup.mjs` registers the server at user scope and adds hooks to the teammate's settings |
| Delivery | `BRIDGE_DELIVERY=hook`: the bridge verifies the envelope and files it in a local mailbox; an `asyncRewake` hook (`session-hook.mjs wait`) opens it and exits 2, which wakes the session. No start flag, no Channels policy, no model call |
| First line | SessionStart hook waits up to 8 s for the bridge's own status file, then prints CONNECTED or NOT CONNECTED plus the reason |
| `/bridge` | UserPromptExpansion hook answers and blocks the prompt, so no model is involved |
| Drops and recovery | UserPromptSubmit hook prints a line only when the state changes |
| Missed messages | The last seen id is saved per computer, so the next start catches up. `read_messages` looks back |
| Several windows | One session gets each message: last to post on the channel, else last typed in. Another may take it after 10 minutes |

R's own machines are unchanged. They keep courier delivery through ccx, and setup.mjs refuses R's real Claude folders.

## Safety (security-guard conditions, 2026-12-29)
- The taint marker (`<state>/taint/<session>.json`) is written and read back before any teammate text is released. If that fails, the text is held. `teammate-turn-guard.py` treats a marked session as teammate-started until a human types something newer. Unreadable or malformed means tainted.
- The mailbox stores the signed envelope. The hook verifies it again, and takes the age from the signed timestamp.
- Late messages (10 minutes to 7 days) are accepted only if the used-nonce record already existed when they were signed. Nonces are kept 14 days.
- Claims are atomic, and a nonce can be claimed once ever.
- The hook checks at delivery time that the guard is wired. If not, messages are held and the status says so.
- The fence id is drawn by the receiver. It used to come from the envelope nonce, which the sender picks.
- `claude -p` runs never take messages.

## Tests
```bash
node bridge/test-bridge-hook.mjs
python3 -m pytest -q tests/test_teammate_turn_guard.py
```
On R's machines the first one has to be run by R: the enforcement-layer guard refuses it from a Claude session.

## Premise Check
- VERIFIED: `asyncRewake` exit 2 wakes an idle session under a plain `claude` start in auto mode, twice in a row (studio, CC 2.1.358, 2026-12-29).
- VERIFIED: SessionStart `systemMessage` shows on screen, and MCP servers start in parallel with SessionStart hooks (same run).
- VERIFIED: a UserPromptExpansion block prints its reason without a model turn (same run).
- ASSUMED: the same behavior on Windows. Risk: Vicky sees no line or no wake-up. Check it on Vicky's PC before calling it done there.
