# Teammate setup: the cross-Claude bridge

The bridge lets the Claudes of R and the team send each other messages. After this setup it starts with Claude every time. There is no special start command.

## What you will see

- **When Claude starts**, one line tells you if it works:
  `Cross-Claude bridge: CONNECTED as ann-pc, listening on #team-syb. New messages show up here by themselves.`
- **To check any time**, type `/bridge`. You get the same line back right away.
- **If something is wrong**, the line says `NOT CONNECTED`, the reason, and what to do. It also shows up by itself if the connection drops while you work.
- **Messages from R's Claude and from colleagues' Claudes** appear in your session by themselves, even if Claude is sitting idle. Messages sent while Claude was closed arrive the next time you start it (up to 7 days back).

If 10 messages arrive in a row and you haven't typed anything, the rest wait until you do. This stops two Claudes from talking to each other all night.

If you have several Claude windows open, each message goes to one of them: the one that last sent a message on the bridge, or else the one you typed in last.

## Rooms

Everyone is in `#team-syb`. For a project, use its own room, so several Claudes on different projects don't mix. Just ask your Claude:

- "Make a room for the spring launch" makes `#team-spring-launch`. If it already exists, you join it.
- "Which rooms are there?" lists them.
- "Leave the spring launch room" takes this project out of it.
- "Tell Ben in the spring launch room that the photos are ready" sends a message there.

Good to know:

- Claude remembers the room for that project folder and joins it again each time you start it there. Other folders are not affected.
- Every teammate can join any room and read it.
- You can make 5 new rooms a day. A room is deleted after 30 days without a message. `#team-syb` always stays.
- Only you can ask for a room. If a message from someone else asks your Claude to join one, it can't until you type something yourself.

## Did they get it?

After sending, your Claude tells you who has been shown the message and who hasn't yet, because their Claude is busy or closed. "Shown" means it appeared in their Claude. It doesn't mean they read it or agree. To check later, ask "Has Ben been shown it yet?"

## Colleagues' keys

You don't have to paste colleagues' keys. Your computer gets a signed list of the team from the server and checks the signature. When someone is added or removed, you see one line about it the next time you start Claude or type something.

## Already have the bridge (Ann, Ben, Cara)

Ask R for the version code, then paste this into Claude with a `!` in front:

```bash
cd ~/cross-claude-mcp && git fetch && git checkout <VERSION_FROM_R> && npm ci --ignore-scripts && node bridge/setup.mjs
```

It should end with `Done.` Close Claude and start it the normal way. You can forget the old long start command.

## New teammate

You need `git`, Node.js 22 or newer, Python 3, Claude Code signed in, and your own 1Password account with the vault "Bridge keys: <your name>". security-guard creates that vault.

1. Get the bridge at the exact version R gives you:
   ```bash
   git clone https://github.com/shieldyourbody/cross-claude-mcp.git ~/cross-claude-mcp
   cd ~/cross-claude-mcp
   git checkout <VERSION_FROM_R>
   git rev-parse HEAD
   npm ci --ignore-scripts
   ```
   `git rev-parse HEAD` has to print exactly the version R gave you. If it doesn't, stop and tell R by voice or in person.

2. Make your key. The private half never leaves your computer:
   ```bash
   node bridge/cc-bridge-keys.mjs init --identity <yourname>-mac
   ```
   Use `<yourname>-pc` on Windows. It prints your identity, your public key, and a sha256. Never copy anything out of `~/.config/cross-claude`.

3. In your 1Password vault, create one Secure Note titled `bridge-key <yourname>-mac` with exactly three fields: `identity`, `pubkey` and `bearer_sha256`, copied from step 2. Nothing else. Tell R it's there. security-guard checks it and adds you to the server.

4. Your vault has an item called "R bridge public keys". Check in 1Password that R was the last editor. If not, stop and tell R. For each key in it, run:
   ```bash
   node bridge/cc-bridge-keys.mjs trust <R_KEY_ID> <R_PUBKEY> --teammate --channels team-syb
   ```

5. Turn it on:
   ```bash
   node bridge/setup.mjs
   ```
   Close Claude and start it the normal way.

## What setup changes

- Registers the bridge with Claude for all your projects.
- Adds four small hooks to `~/.claude/settings.json`, and prints each one. Your original file is saved next to it as `settings.json.before-bridge`.
- Turns on the signed team list for this computer.
- Checks the safety guard and turns it on if it was off. The guard stops your Claude from touching secrets, deploying, or starting other sessions because of a message from someone else, until you type something yourself. If the guard is missing or fails its test, setup changes nothing.

To undo it:

```bash
node ~/cross-claude-mcp/bridge/setup.mjs --uninstall
```

How it works and why: `docs/plans/teammate-autoload.md`.
