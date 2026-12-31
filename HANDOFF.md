# Handoff

Read this first. It is the current state of the project. Keep it under about 150 lines.
Finished sessions move to `docs/handoff/archive/YYYY-MM.md`. Full history: `git log`.

## Now

- **Repo / branch:** `WaquarShaikh5555/Mee6`, branch `arena/10a3c987-mee6`. Open PR: #14.
- **Latest commit:** `06450ee` (0.16.8). Published: CI run `52536658514` succeeded and released the `apk` build.
- **Latest release:** 0.16.8. Install link: `https://github.com/WaquarShaikh5555/Mee6/releases/download/apk/shaikhs-arm64.apk`
- **Supabase project:** `WaquarShaikh5555's Project`, ref `ngufuocbyqrucrytqzbt`. Do not use "Eternalz" (`zwnxatgqhxeihxjbefrm`).
- **Checks:** `cd apps/mobile && npm run verify` passes, 371/371. Jest prints a "did not exit" warning but exits 0.

## Shipped recently

- 0.16.8: Pro gift popup (`src/gifts/`, migration `0004_pro_gifts.sql`, applied live). The update sheet title is "Fixes".
- 0.16.7: update prompt checks on launch, on foreground, and every 15 minutes.
- 0.16.6: sign-up asks for the emailed code.
- 0.16.5: sign-in code step, Google button, sign-out on Home.

## Open

- **Focus Mode:** not fixed. Reels/Home-feed scoping, DM and snap detection, and sent-by-others Reels are still wrong. Native code is in `apps/mobile/modules/focus/android/`.
- **Forgot password:** still has no emailed-code step.
- **Gift popup:** tested in Jest only. Not checked on a phone.
- **Supabase auth config:** not changed yet. Waiting for approval. Problems: the Magic Link template lacks `{{ .Token }}`, the redirect list lacks `shaikhs://**`, auto-confirm is on, and the mailer is limited to 2 emails per hour.
- **Google sign-in:** needs a tester email, and the consent screen must be changed from Internal to External.
- **Resend email domain** (`shaikhs.eternalz.me`): DNS verification not confirmed.

## Decisions to keep

- Sign-in and sign-up use an emailed code, not a link, because email scanners can use up one-time links.
- Pro gifts are written only by `admin_set_access`. Clients can read and acknowledge them, nothing more.
- "Later" in the update prompt is remembered only for that version.
- Manual dashboard steps are given in chat, not in files.

## Working rules

- Work only on `arena/10a3c987-mee6`. Push only to it.
- Before work: `git fetch origin`, then confirm `git rev-parse HEAD` matches `origin/arena/10a3c987-mee6`. Do not reset or clean without a backup.
- Kotlin does not compile in the sandbox. Only CI checks it.
- `gh run watch` was aborted by the user. Use `gh run view`.
- Replies stay short.
