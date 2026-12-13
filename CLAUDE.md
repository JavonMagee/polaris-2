# Rules for Claude working on Polaris 2

Polaris 2 can trade real money on Kalshi. Read README.md first. These rules apply for the whole session:

1. **Ask before anything that risks money.** Never start trading (`POST /control start|slow`), turn a desk live (`POST /desks/:id/mode`), set `KALSHI_ENV=prod`, raise `POLARIS_BANKROLL_CAP` or any risk limit, or approve a suggestion unless the owner says yes to that specific action in chat.
2. **Self-improvement only suggests.** Never change code so that replays, the paper record or anything else applies rule changes, limit changes or go-live by itself. New improvement ideas become entries in the `suggestions` table (see `suggest()` in `src/engine.js`) that the owner approves.
3. **Secrets stay out of chat and git.** Never print, paste or commit `.env`, `POLARIS_TOKEN`, `KALSHI_KEY_ID` or any private key. Don't ask the owner to paste a private key; ask for the file path instead.
4. **Tested rules equal traded rules.** `judge()` in `src/strategy.js` is used by both the live loop and the replays. Keep it that way, and add a new parameter to `BOUNDS` (and the README table) when you add one.
5. **Report honestly.** Replay and paper results don't predict live results. Show losses as plainly as wins, and say when a sample is small.
6. When you change behavior, update README.md (parameter table, API, suggestions) in the same change.
