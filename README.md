# Voxxly Web

A dependency-free web client for Voxxly. It uses the existing Spring Boot API for accounts, authentication, creator uploads, profile videos, and the personalized Soundbites feed.

## Features

- Voxxly branding with the supplied logo and Helvetica-first typography
- Minimal sign-in and two-step account creation followed by automatic JWT sign-in
- Emailed, expiring password-reset links with a dedicated new-password screen
- Access-token refresh and server logout
- Personalized, continuously loaded Soundbites recommendations
- Automatic play/pause behavior with recommendation watch, like, save, and repost signals
- Saved Soundbites in a dedicated playback library
- Live username search with public posts, reposts, follow controls, and follower/following lists
- A profile library with playable posts and a separate reposts view
- One unified upload queue for either a single clip or multiple clips
- A private one-clip approval page at `#/approve-upload` for links from the backend's `scripts/voxxly_upload.py`. The owner signs in on their phone, checks the reference, and can approve or cancel. The sending workspace keeps the one-time secret. See `Backend/backend/docs/phone-uploads.md` in the API repository for usage and cost checks.
- Per-clip names, sequential progress, processing status, and clear errors
- Keyboard-accessible forms, native video controls, visible focus states, and reduced-motion support

## Backend integration

Update `config.js` when the API origin or contract changes. The current client uses:

- `POST /ios/users` — create an account
- `POST /auth/login` — obtain access and refresh tokens
- `POST /auth/refresh` — rotate an expired session
- `POST /auth/logout` — revoke a refresh token
- `POST /auth/password/forgot` — email a password-reset link
- `POST /auth/password/validate` — check a reset link without consuming it
- `POST /auth/password/reset` — set a new password and revoke existing sessions
- `GET /auth/me` — load the signed-in account
- `POST /iosclips` — upload one clip at a time
- `GET /processing/status?clipId=...` — follow post-upload processing
- `GET /iosclips/feed?userId=...&sessionId=...` — load recommendations
- `POST /iosclips/interactions` — record recommendation signals
- `POST /clips/{clipId}/reports` — report a video from the feed or saved/profile viewer
- `POST /ios/saved-clips` / `DELETE /ios/saved-clips` — save or remove a clip
- `POST /ios/reposted-clips` / `DELETE /ios/reposted-clips` — repost or remove a repost
- `GET /ios/users/search?q=...` — search public profiles
- `POST /ios/follows` / `DELETE /ios/follows` — follow or unfollow a profile
- `GET /ios/users/{userId}/clips` — load profile videos
- `GET /ios/users/{userId}/reposted-clips` — load public reposts
- `GET /ios/users/{userId}/follow-counts` — load profile statistics
- `GET /ios/users/{userId}/followers` — load followers
- `GET /ios/users/{userId}/following` — load followed profiles

Every active signed-in account can upload clips. Regular accounts upload to their own profile; administrators retain managed upload access. Single clips, batch clips, and raw video uploads share this policy.

Before production, the backend should also return a public user-summary DTO for search/profile requests and enforce the authenticated user on save, repost, and follow mutations. The web UI only renders `id`, `username`, and `profilePhotoUrl`, but the current raw user responses contain additional account fields and the social controllers presently trust IDs supplied by the client.

## Local run

Serve the directory so browser routing and API requests use an HTTP origin:

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8080`.

## Container deployment

```bash
docker build -t voxxly-pages .
docker run --rm -p 8080:80 voxxly-pages
```

## Verification

```bash
node --check app.js
node --check config.js
git diff --check
```

## Session and release checks

The production web hosts use Pages Functions for `/session/*`. Deploy the functions directory, session-bridge.mjs, _routes.json and the static site together. Keep the API origin and production host list in sync with config.js. A static development server on localhost holds its session in memory and signs out on reload. A plain nginx image needs a separate same-origin function service before it can serve a production hostname.

On first load the client removes old browser credentials and exchanges any legacy refresh token once. A failed exchange requires signing in again. Subsequent restores rotate the HttpOnly cookie. Sign-out immediately clears local state, and the server revokes the refresh credential. A network failure leaves remote revocation unconfirmed. An existing access token can remain valid until its expiry.

Run `node version-assets.cjs` after changing any referenced JavaScript or stylesheet. Commit the updated index.html with the assets. HTML revalidates on load, and the public asset URLs carry SHA-256 content versions. Verify the build and run the local checks with Node, Wrangler and Playwright available.

```bash
node version-assets.cjs --check
node --test tests/*.test.js tests/*.test.cjs
node tests/session.browser.cjs
BROWSER_ENGINE=webkit node tests/session.browser.cjs
wrangler pages functions build functions --outfile=/tmp/voxxly-pages-worker.bundle
```

The session browser test uses an ephemeral loopback TLS certificate from OpenSSL and simulated API responses. After publishing, a GET on `/session/status` should return JSON with cookieSessions set to true and a private no-store policy. Verify that the live HTML references the tested asset versions.
