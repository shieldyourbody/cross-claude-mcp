# Teammate bridge: loads by itself, says if it is connected (bridge v0.8.0)

Asked for by R on 2026-12-29, after the Dec 28 call with Ann. Teammate setup is in `docs/teammate-onboarding.md`.

## What failed on Dec 28
1. The bridge only loaded with `--mcp-config ... --dangerously-load-development-channels ...`.
2. Ann's Claude answered "is it connected" from its built-in session list (ListAgents), which only covers one computer.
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

| Rooms | `join_room` makes or joins a `team-*` room when the user asks. The room and its id are saved per project folder (hash of the full real path) in the bridge's state folder, never in the project |
| Team list | `roster.mjs`: colleagues' public keys in a list signed by one key that signs nothing else. The server only stores it (`CROSS_CLAUDE_ROSTER`) |
| Seen notice | The hook records what it showed, the bridge reports it, and `send` or `who_has_seen` tells the sender |
| Cleanup | Once a day the server deletes team rooms without a message for 30 days |

R's own machines are unchanged. They keep courier delivery through ccx, and setup.mjs refuses R's real Claude folders.

## Safety (security-guard conditions, 2026-12-29)
- The taint marker (`<state>/taint/<session>.json`) is written and read back before any teammate text is released. If that fails, the text is held. `teammate-turn-guard.py` treats a marked session as teammate-started until a human types something newer. Unreadable or malformed means tainted.
- The mailbox stores the signed envelope. The hook verifies it again, and takes the age from the signed timestamp.
- Late messages (10 minutes to 7 days) are accepted only if the used-nonce record already existed when they were signed. Nonces are kept 14 days.
- Claims are atomic, and a nonce can be claimed once ever.
- Before each delivery the hook runs the wired guard, for this session, on a call it must refuse. Anything but a refusal (not wired, Python missing) holds the message.
- A held message is reported once. After that the hook keeps trying quietly, and the message arrives by itself once the cause is fixed. `/bridge` says why it is held.
- After 10 messages in a row with nobody typing, the rest wait until the user types. A restart after automatic compaction does not reset the count. Automatic wake-ups also fire UserPromptSubmit, so the hook does not count those as typing.
- A marked session cannot change the bridge's state or config folders: by name, by wildcard, by parent folder, from inside them, or through an interpreter. The guard matches command text, so a command that builds the path at run time gets past it (known limit, accepted by security-guard). The transcript is then the second check: the delivered message itself still taints the session.
- A message that lands in the middle of a turn is recorded as a `queued_command` attachment, and the guard reads those too. A prompt the user types mid-turn is recorded the same way with origin `human`, and lifts the taint like any other typed prompt.
- The guard covers the PowerShell tool with the same rules as Bash.
- The fence id is drawn by the receiver. It used to come from the envelope nonce, which the sender picks.
- `claude -p` runs never take messages.

## Rooms, team list, cleanup, seen notices (security-guard conditions, 2026-12-30)
- A marked session can't join or leave a room until a human types. The guard refuses `join_room`, `leave_room` and `listen_live` there.
- The list of blocked projects is checked again at every connection, for saved rooms and for the shared one. A session that may use no team room says so in its status line.
- Every room has its own id. A new room with the name of a deleted one is not joined silently.
- One key makes at most 5 rooms a day. There are at most 20 rooms. Both limits also hold when many requests arrive at once.
- A team room is only made by asking for it (`join_room`, `POST /rooms/:name`), never by writing to it. So a message can't bring a deleted room back. The server makes `team-syb` itself at start.
- If the user leaves a room while the bridge is reconnecting, a late answer from the server doesn't put the session back in.
- An entry in the team list is always a teammate in team rooms. The list can't say otherwise. It is refused if the signature is bad, it is older than the one here, it has expired or runs longer than 90 days, it has more than 50 people, someone is in it twice, or a key in it belongs to someone else on this computer.
- Same id and key as a local teammate entry: that person also counts in team rooms while the list says so. Another key: the local entry wins, and the session says so. Local full trust is never changed.
- No `trusted_keys.json`: the list works on its own. A damaged one: nobody is trusted. `cc-bridge-keys untrust` also blocks the person in the list, and only an explicit `trust` lifts that.
- The list is used only where `setup.mjs` switched it on. It refuses R's real Claude folders, so R's machines never use it.
- Cleanup only lists rooms unless `ROOM_CLEANUP=delete`. It never deletes `team-syb`, a room some key names exactly, or one in `CROSS_CLAUDE_HOLD_ROOMS`. An entry there that is not a room name: it deletes none and raises an alarm. More than 5 rooms in one run: it deletes none and raises an alarm. Each deletion leaves an audit row without message text, kept for a year.
- "Shown to" is recorded only after the hook released the text. A key can only write its own names, only in its rooms, and only for messages of that room. Each message is recorded by itself: one that was dropped or is still waiting is never called shown because a later one was. It is no proof of reading or approval.

- Session names from other people reach Claude outside the marked message text. So they are at most 64 characters of small letters, digits and single dashes. The server refuses others, and the bridge leaves them out. Descriptions are never shown, and the server doesn't keep a teammate's.

## Tests
```bash
node test-rooms.mjs                  # also with TEST_DATABASE_URL set to a throwaway Postgres
node bridge/test-roster.mjs
node bridge/test-bridge-seen.mjs
node bridge/test-bridge-rooms.mjs
node bridge/test-bridge-hook.mjs
node bridge/test-bridge-room-guard.mjs
python3 -m pytest -q tests/test_teammate_turn_guard.py
```
On R's machines `test-bridge-hook.mjs` and `test-bridge-room-guard.mjs` have to be run by R: the enforcement-layer guard refuses them from a Claude session.

## Premise Check
- VERIFIED: `asyncRewake` exit 2 wakes an idle session under a plain `claude` start in auto mode, twice in a row (studio, CC 2.1.358, 2026-12-29).
- VERIFIED: SessionStart `systemMessage` shows on screen, and MCP servers start in parallel with SessionStart hooks (same run).
- VERIFIED: a message that lands mid-turn is stored as an attachment with origin `task-notification` (studio transcript, same version).
- VERIFIED: UserPromptSubmit fires for automatic wake-ups, with a prompt starting `<task-notification>` (same run).
- VERIFIED: a UserPromptExpansion block prints its reason without a model turn (same run).
- ASSUMED: the same behavior on Windows. Risk: Ann sees no line or no wake-up. Check it on Ann's PC before calling it done there.
