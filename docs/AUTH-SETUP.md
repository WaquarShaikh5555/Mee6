# Account sign-in: what the app does, and what the Supabase project must have

The app talks to Supabase Auth (GoTrue). Passwords are hashed there, sessions are
refreshed there, and every email (confirmation, reset, sign-in code) is sent from
there. The app cannot change any of these settings, so each one below is a step in
the Supabase dashboard (and Google Cloud, for Google sign-in).

## What the app does

| Action | Flow | Why |
| --- | --- | --- |
| Sign in with email | Password is checked, then a **6–8 digit code is emailed**. The session is created only after the code is entered (`verifyOtp`). | Every sign-in proves the person can read the account's inbox. A password alone creates no session. |
| Sign in with Google | System browser, OAuth authorization code with **PKCE**, `exchangeCodeForSession`. | No password in the app, no tokens in the URL. Cancelling the browser is not an error. |
| Create account | Password + name. Supabase emails a **confirmation link** (when "Confirm email" is on). | Confirms the address belongs to the person who created it. |
| Forgot password | Email with a **reset link** to `shaikhs://reset-password`. | Existing flow; now a visible "Forgot password?" button on sign-in. |
| Sign out | Home screen button, with confirmation. Also in Settings. | Clears the session on this phone. |

Why the password step is not a session: Supabase's built-in MFA only supports
authenticator apps and phone numbers, not email. So the app does it this way:
the password proves the password, the emailed code proves the inbox, and the
session is minted only by the second step. The first step's session is dropped
immediately. (Trade-off: the server briefly holds that first session. It is not
stored on the phone and expires on its own.)

## 1. Supabase: Google sign-in

1. **Google Cloud Console** → APIs & Services → Credentials → *Create OAuth client ID* → type **Web application**.
   - Authorised redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`
     (the exact value is shown on Supabase's Google provider page).
   - Copy the client ID and client secret.
2. **Supabase** → Authentication → Sign In / Providers → **Google** → enable, paste the client ID and secret, save.
3. **Supabase** → Authentication → URL Configuration:
   - **Site URL**: your real production URL (not `localhost`).
   - **Redirect URLs**: add `shaikhs://**`. Without it Supabase silently falls back to the Site URL.

No Android or iOS OAuth client is needed: the app uses the browser flow.

## 2. Supabase: email codes and confirmation emails

1. **Authentication → Email Templates**:
   - **Magic Link** (used for sign-in codes): the body must contain `{{ .Token }}`, e.g.
     `<p>Your Shaikh's sign-in code: <strong>{{ .Token }}</strong></p>`.
     Keep the link too if you want; the app uses the code.
   - **Confirm sign up**: include `{{ .Token }}` as well. A user who has not confirmed
     their address gets this template when they sign in.
   - **Reset password**: keep the link; it goes to `{{ .RedirectTo }}` with `token_hash`.
2. **Authentication → Sign In / Providers → Email**:
   - Keep the **Email** provider enabled.
   - **Confirm email**: on (so new accounts prove their address).
   - **Email OTP length**: 6 or 8. The app accepts 6 to 10 digits.
   - **Email OTP expiration**: 1 hour is the default. Do not exceed one day.
3. **Authentication → SMTP settings**: configure a custom SMTP sender for production.
   The built-in mailer is rate-limited and is for trying things out only.
4. **Security notifications**: turn on the notifications for *password changed* and
   *email changed* (Supabase's "secure email change" is on by default). These send
   a notice to the account's address when those things happen, including after a
   password reset. Look under Authentication for the notification settings; the
   menu name can differ between dashboard versions.

## 3. What is not in the app

- **"A new sign-in" alert email.** Supabase does not send one by default, and
  the app cannot send one without a server. The sign-in code already puts an
  email in the inbox on every sign-in, which is the confirmation asked for. If
  you want a separate notice, it needs a Send Email hook (Supabase Edge
  Function) to customise the copy.

## 4. Checks before shipping

- Sign in with a real account: password → code arrives → code signs in.
- Wrong code: the error says the code is wrong or expired, and a new one can be requested.
- Google: browser opens, account picker, returns to the app signed in. Cancel the browser: no error.
- Forgot password: email arrives, link opens the app's reset screen, new password works.
- Sign out from Home: back on the welcome screen, and the session is gone after a restart.
