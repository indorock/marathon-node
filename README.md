# Stride

An Express, TypeScript and EJS training journal backed by PostgreSQL. Each Google account can save several races, activate one plan, log runs, talk to a coach and share runs with the whole community across race distances.

## Local setup

Use Node 24, npm and PostgreSQL 15 or newer. From the repository root, with PostgreSQL running and a local role allowed to create databases, run the following.

```sh
npm ci
createdb marathon
createdb marathon_test
cp .env.example .env
openssl rand -hex 32
```

Set `SESSION_SECRET` to the generated value. Set `DATABASE_URL` to match your local credentials. Set `TEST_DATABASE_URL` only where tests run. Generate a second, independent random value for `INVITE_TOKEN` with `openssl rand -hex 32`. The app reads `.env` from the working directory. Supply the two Google credentials below for interactive login. Tests run without provider keys.

```sh
npm run migrate
npm run seed
npm run dev
```

Open [localhost:4000](http://localhost:4000). In another terminal run `npm run worker:dev` for daily coaching, notifications, Strava refresh and cache deletion. The database commands are repeatable. Migrations use a transaction and advisory lock. The sample seed installs editable examples for 5 km, 10 km, half marathon and marathon distances using PostgreSQL. They are illustrative plans. Review them before offering them as training advice.

On an existing installation, run `npm run migrate` to apply pending changes. Migration 022 corrects the imported B2 Run on September 16, 2026 to 6 km. Run `npm run seed` to add any missing default plans, including the eight-week 10K. Existing schedules and athlete workouts are preserved. In **Goals**, choosing a plan sets the default distance for a new race. For a saved race or a distance already entered or selected through search, confirm any change of distance before previewing.

### Managing training plans

Run `npm run migrate` before deploying the plan editor. Migration 011 adds revision tracking for admin edits. Sign in with an administrator account and open **Admin → Training plans** to manage plans. Use **All distances** to filter the list.

- Choose **Add training plan** to create a schedule of 1–52 weeks. Each plan is independent, so a 12-week and a 16-week marathon plan can both be available. Athletes see the distance, length and name when selecting a plan.
- Start with a blank schedule (rest days and a final race day) or copy another plan. A shorter copy keeps the last weeks through race day. A longer copy adds blank weeks at the start. Copying does not scale workouts to a different distance. New plans are disabled by default so you can review the schedule before publishing.
- Use **Enable** or **Disable** to change availability for new schedules. Athletes keep their current workouts. They can still change their target time without rebuilding the schedule.
- Choose **Edit** to update the display name, distance, source URL, daily workout types and descriptions, or workout guides. The plan identifier and number of weeks stay fixed. A description starting with a distance or duration such as `5 km easy` or `30 min easy` supplies the corresponding training total.
- **Save changes** updates the shared name and guides immediately. Daily workout edits apply when a schedule is generated. A plan changed since preview must be previewed again before creating a new schedule.
- The seed command fills in missing defaults and preserves existing plans and admin edits.

### Google sign-in

Create a web application client and configure the consent screen following [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect). Register the exact redirect URI `http://localhost:4000/auth/google/callback`. Put `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the server environment. For production, set `APP_URL=https://stride.offcentric.com` and register `https://stride.offcentric.com/auth/google/callback`. `APP_URL` must be the external origin without a trailing slash. Login uses the verified subject identifier, state and nonce. Sessions live in PostgreSQL for up to seven days. Logout destroys the server session. Cookies and legacy query parameters cannot select a signed-in athlete’s race.

### Runner invitations

New Google accounts can register only through `APP_URL/join?token=<INVITE_TOKEN>`. On a fresh installation, open this URL with the configured token to create the first administrator’s account. Grant admin access using the Google subject ID as described below. Once signed in, administrators can copy the link under **Admin → Run sync → Invite runners**. Use the public HTTPS `APP_URL` for links that coworkers will open on other devices.

The invitation is reusable. Share it privately and omit query strings from proxy access logs for `/join`. Stride stores a digest in the sign-in session and checks it again after Google returns. Change `INVITE_TOKEN` and restart the web app to revoke the old link and pending registrations. Leaving the value empty closes registration. Existing members can sign in without an invitation.

### Coaching providers and administrator access

1. Run `npm run migrate` before starting the updated server. Migration 012 separates Strava conversations from ordinary AI history using a random key for each connection.
2. Sign in, open **Goals → Account details**, and copy your Google account ID. Put the exact ID in `ADMIN_GOOGLE_SUBS` in your server environment. Separate multiple IDs with commas. Only the listed authenticated Google accounts can read or change the settings. An empty list disables administrator access.
3. Set `ANTHROPIC_API_KEY` for Claude and/or `GEMINI_API_KEY` for Gemini. These are separate from Google OAuth credentials. Restart the server after changing environment variables. Keep keys out of source control and browser code.
4. Open **Admin → [AI coaching](http://localhost:4000/admin/coach)**, choose the active coaching model and save. This changes subsequent questions for all athletes immediately. The database stores the model selection. The admin screen shows key presence only and cannot check billing, model access or validity. Local guidance can be selected even when keys are configured.

Before the first save, a configured Anthropic key takes priority, followed by Gemini and then local guidance. The menu includes Claude Sonnet, Haiku and Opus 5.5 plus Gemini 3.8 Flash and 3.6 Flash. Optional `ANTHROPIC_MODEL` and `GEMINI_MODEL` values add a preferred model for each provider. Use compatible `claude-` or `gemini-` IDs supporting [Anthropic structured output](https://platform.claude.com/docs/en/build-with-claude/structured-outputs) or [Google generateContent](https://aistudio.google.com/api-reference/generate-content/generate-content). After a model is saved, losing its credentials or removing it from the list falls back to local coaching. The app never retries a question with the other provider.

Coach asks once before using AI for quick questions and typed messages. Stride stores the decision per athlete across sessions and goals. Athletes can change it under **Coach → Coach settings**. Enabling AI binds the saved decision to the current model and Strava comparison scope without exposing model names. A change to either prompts for fresh consent. A decline stays in effect until the athlete enables AI. If the selection changes while a form is open, the old form gets a local response. Each provider receives the question, up to four previous exchanges with that provider for the same athlete and goal, units, four weeks of totals, every included run through today, every workout on the current plan, a goal assessment and whether a proposal is pending. The server omits account identifiers, saved race names, free-form workout descriptions and check-in records. Leave out personal information, medical details and raw activity records. Keyword screening cannot identify every sensitive message.

Local rules handle check-ins, injury reports and active safety warnings. External AI is unavailable during sync gaps. Strava summaries require the additional configuration below. The app validates the answer and permitted intent, computes the session change and requires athlete approval. Timeouts, invalid replies and stale context fall back to local coaching. Neither provider can write to PostgreSQL, adjust target times or execute tools. Review the [Anthropic commercial terms](https://www.anthropic.com/legal/commercial-terms) and [Gemini terms](https://ai.google.dev/gemini-api/terms) before deployment. Use a paid project for athlete data and offer the AI-enabled app only to adults.

### Daily Coach reviews and private alerts

The dashboard and Coach calculate **Training status** from the same authorised log on each visit. The last seven days are compared with the distance due on the plan, allowing 15% either way and time to finish today’s run. A planned distance drop of at least 20% can indicate recovery or a taper in the final two weeks. Without due workouts, Stride compares distance with up to three consecutive prior weeks. Productive and Slowing require at least two comparable days per fortnight, the same activity type and effort, similar distances (within 15%) and a pace change of at least 5%. These are Stride’s rules, inspired by [Garmin Training Status](https://support.garmin.com/en-GB/?faq=VxKazDQ2mkAmDoQbJriEBA). They describe logs and check-ins, without estimating VO₂ max, HRV or injury risk. Migration 025 saves the review-time label for daily progress messages. Check-in warnings stay out of the AI prompt and the saved status.

Run `npm run migrate` for migration 018. Restart both processes with the same database, `SESSION_SECRET`, `APP_URL`, AI credentials and notification settings. Keep the worker running even when a scheduler handles the community feed.

- The worker checks active goals once per athlete per local day from 07:00 through race day. Today links to the latest review on Coach. A local review uses scheduled sessions, the authorised run log, check-ins and goal evidence. It never changes workouts.
- **Coach → Coach settings → Daily reviews** offers separate, goal-specific AI consent. The worker sends the same workout and run summaries as chat, without questions or check-ins. Runners who enabled daily reviews before individual workouts were included must opt in again. A changed model or Strava comparison scope requires matching consent. Unsafe, incomplete or unavailable AI contexts use local guidance.
- Recovery alerts flag a concerning check-in or more than 15% above known distance due over seven days. An AI load warning also qualifies if the current week exceeds each of three logged prior weeks and has no race. These are prompts to review recovery and cannot predict an injury.
- **Coach → Notification settings** lets each runner connect email and Slack independently. Progress and recovery switches start off for each destination. Daily progress includes the saved coaching review. Recovery-only subscribers receive just the recovery note when one exists. Selecting both puts that note above the review. Formatted emails include a plain-text alternative and Slack updates go to a private DM. Both link back to Coach and notification settings. Stride rechecks preferences before sending and claims each delivery once per destination and local day.
- For email, set `COACH_EMAIL_RESEND_API_KEY` to the [Resend](https://resend.com/docs/api-reference/emails/send-email) API key and `COACH_EMAIL_FROM` to a verified sender on the web server and worker. Stride also accepts `COACH_RESEND_API_KEY` and then `RESEND_API_KEY` as fallbacks. Restart the web server and worker after changing these settings. Email is unavailable without both a key and sender. Runners verify their address using a ten-minute code before selecting updates. To check the web server’s Resend configuration, go to **Admin → Run sync → Test email**, enter a recipient and choose **Send test email**. Check the inbox for delivery. The test works with Slack disabled and leaves subscriptions unchanged.
- For Slack, create a separate [OAuth app](https://docs.slack.dev/authentication/installing-with-oauth/) with the [chat:write bot scope](https://docs.slack.dev/reference/methods/chat.postMessage/), token rotation disabled and the HTTPS redirect URL `APP_URL/coach/slack/callback`. Enable distribution for additional workspaces. Set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and a dedicated `SLACK_TOKEN_KEY` from `openssl rand -base64 32`. The app encrypts the bot token and sends only to the authorizing Slack user. Disconnecting deletes the local grant. Workspace administrators can remove the app in Slack.

### Race lookup

Search uses the global [coach steve race API](https://getcoachsteve.com/races/api) without credentials. A debounced search sends the race query, requests up to eight running series and lists each dated distance. Provisional dates need confirmation from the organiser. Results link to the source under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The server limits searches to 115 per minute per process. Coordinate across replicas to respect the provider’s 120 per minute per IP. Manual entry remains available with no network. Edited source data becomes a manual entry.

### Optional Strava sync

Register a [Strava application](https://www.strava.com/settings/api) and set its callback domain to your host. The local callback is `http://localhost:4000/strava/callback`. Set `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET`, `SUPPORT_EMAIL` and an independent 32-byte `STRAVA_TOKEN_KEY` generated by `openssl rand -base64 32`. Keep that key stable and identical on the server and worker. Review [OAuth scopes](https://developers.strava.com/docs/authentication/), [application capacity and rate limits](https://developers.strava.com/docs/rate-limits/) and [branding](https://developers.strava.com/guidelines/). New apps may require Strava review before multiple real athletes can connect.

The `activity:read` scope excludes Only You activities. Connecting immediately imports runs, trail runs and virtual runs from the last 120 local calendar days into **Runs** alongside manual and watch records. The calendar and daily workout details link to the same entries. Existing connections show current cached runs immediately. Use **Refresh Strava** to fill the longer window or wait for the worker. In log-only mode, choose a workout and select **Link and mark done** to confirm completion. The session count reflects that athlete edit, which remains after unlinking or disconnecting. Only the temporary link and source details expire.

The worker polls every minute for connections due for a refresh. It reconciles the entire rolling window every six hours, including edits and deletions. Each refresh uses a per-connection lock, updates rotated credentials and replaces missing entries only after complete pagination. A failed refresh preserves the last good cache, flags uncertainty and schedules retry after 15 minutes. A rejected token removes the connection. Credentials use AES-256-GCM. Cache entries expire after 36 hours, including during outages. Keep the worker running for physical deletion. Disconnect requests remote deauthorization and removes local credentials and cache. Check the confirmation for any required remote cleanup.

Plan comparison is separate from the community tracker. Set `STRAVA_COMPARISON_AGREEMENT=approved` for installations using training analysis. The athlete selects **Connect with Strava for training** or **Connect for log only**. Existing connections can change training mode under **Runs → Manage connection** without reconnecting. **Coach** shows the same personal mileage for this week as **Run tracker**. In log-only mode, Coach explains which runs it can assess and offers **Turn on plan comparison** directly. After enabling comparison, confirm **Enable AI replies** to include Strava summaries in chat. In training mode, every current, non-excluded import counts towards weekly mileage and moving time immediately, including runs without a workout match. Session completion uses a match or explicit athlete confirmation. The local coach can propose a lighter next workout when the last seven days of training exceed the distance due by more than 15%. This is a coaching heuristic. It skips incomplete syncs, race sessions and unknown targets. The athlete must accept a proposal before any workout changes. Change source details in Strava and refresh. This setting alone does not enable AI sharing. Both training modes share public activities automatically.

### Community run tracker

**Run tracker** shows personal running totals, 20 shared activities per page and a weekly top ten. Under **Sharing**, expand **Shared races** to follow milestones for visible races. **Your totals** compares the last seven days, this week (from Monday), this month, this year or a custom range with all available logged runs through today. Dates use your time zone and include both endpoints. They include private manual and watch entries and available Strava runs, excluding duplicates and excluded entries. Only you see your totals. **Today** also shows the three most recent entries. Neither a matching race nor a follow is required. Members without a goal can use **Runs** and **Runners**. Existing diary entries stay private. New manual runs have sharing selected by default. Watch CSV uploads have a separate checkbox. Edit a run to change sharing, title or elevation. Excluded runs stay out of the feed.

To restrict invitations and returning members further, set `MEMBER_GOOGLE_SUBS` to a comma-separated list of allowed Google subject IDs, including admins. The app checks this list on every signed-in request. Membership changes do not delete accounts or their data.

**Switching from Strava-Sync** requires the same Strava app and a separate transfer of its grants. Run `npm run migrate` and rebuild both processes. Retire the old scheduler and worker so only Stride refreshes credentials and posts to Slack. Schema migrations alone do not import credentials.

Imported grants use encrypted tracker profiles without Google login IDs. These runners appear in the community and sync without signing in again. Stride skips Slack announcements for runs started before import and recaps for weeks that ended before import. The first new weekly recap includes the full week. If a runner later connects the same Strava account while signed in to Stride, the verified Strava ID links the cached runs to that login. Matching names never link accounts.

Every connected account participates automatically. Public Strava activities appear in the tracker and public runs count toward weekly rankings. Stride respects the activity visibility supplied by Strava. Private, followers-only and unknown visibility records stay out of the tracker. Migration 014 schedules a full refresh for existing connections so old imports gain titles, visibility and route details without reconnecting. If a shared diary entry matches a public Strava run, the tracker shows the Strava record once. The full log refresh continues every six hours even if community polling is paused.

### Slack and scheduling

Configure the web server and worker with the same environment variables. Restart both processes after changes. **Admin → Run sync** shows the effective settings and sync status. Bot credentials and destinations stay in the environment.

Migration 020 adds the global **Slack sync** switch under **Admin → Run sync**. It starts on and applies across workers and restarts. Switching it off stops new Slack posts, map uploads, recaps, test sends and Coach DMs, including during forced and scheduled syncs. Requests already sent to Slack can finish. Strava imports, rankings, email and in-app reviews continue. Saved preferences remain intact. Turning it back on allows recent unposted activities within the normal lookback window to post. Coach notifications skipped while off are not replayed.

Migration 021 adds **Post activities after** next to the switch. Save a date to exclude that day and all earlier dates from automatic and forced activity posts and Slack weekly rankings. The filter uses the date in each runner’s log. It leaves Strava imports, in-app rankings and Coach messages unchanged. **Clear date** removes this day filter. Saving or clearing the filter does not start a sync or reset delivery history.

Migration 024 adds an optional recovery cutoff. When set, **Run sync** shows the exact time. Only runs starting strictly after `slack_settings.sync_start` qualify for individual Slack posts. Date-only entries qualify from the following day in the runner’s time zone. The `slack_exclusions` table stores hashes of previously imported activity keys to prevent replay after edits or reimports. Both protections survive changes to the date filter and the Slack switch. Weekly recaps skip weeks ending at or before recovery. The first recap after recovery counts the full week of eligible runs, including restored runs, subject to the explicit date filter above.

**Admin → Run sync → Weekly Slack preview → Publish to Slack** posts the displayed leaderboard to the configured channel after confirmation. The first publication counts as the scheduled post. If it was already sent, check Slack before choosing **Publish again**. This creates a separate message and leaves previous posts intact. Publishing never starts an activity sync. If the week, rankings, channel or delivery status changes, review the refreshed preview and confirm again.

**Admin → Run sync → Delete a Slack message** accepts a Slack message link, including links to older posts. Stride verifies the link with `chat.getPermalink` and offers a five-minute confirmation for that message. Only the configured bot’s own messages in the destination channel can be deleted. This works while posting is paused. Deleting a message leaves the run and delivery record intact so the next sync won’t repost it.

| Variable | Purpose | Default |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | Server-side bot token with `chat:write` | Empty |
| `SLACK_CHANNEL_ID` | Destination ID from Slack, such as `C0123456789` | Empty |
| `SLACK_CHANNEL_NAME` | Optional display name, such as `running` | Channel ID |
| `SLACK_TEST_CHANNEL_ID` | Separate destination for sample recaps | Empty |
| `SLACK_MAP_BASE_URL` | Public HTTPS origin serving Stride’s `/api/map/` endpoint | HTTPS `APP_URL`, then Replit domain |
| `STRAVA_RUNS_ONLY` | Limit the tracker and Slack to runs | `true` |
| `STRAVA_POLLING_ENABLED` | Automatically check community activities | `true` |
| `STRAVA_POLL_INTERVAL_MINUTES` | Integer between 2 and 60 | `10` |

Before migration 015, copy any custom settings from `tracker_settings` into the environment. The migration removes that table and preserves the last check, successful sync, pending error and active quota cooldown in `tracker_sync_log`. Slack delivery claims and individual manual-run preferences stay intact.

1. Invite the bot to the destination. Slack posts require both the token and channel ID. The member feed works without Slack. Other sports never count toward the training plan or weekly running leaderboard.
2. Public Strava activities and weekly rankings go to the configured Slack channel automatically. Run posts show distance, moving time, pace per kilometre, positive elevation gain and the start time in the reader’s time zone. Migration 019 preserves Strava precision for Slack rounding. A public route adds a 384 × 240 OpenStreetMap image above the Strava link. Slack fetches the image via an unguessable URL on the public Stride server. If the app runs locally, set `SLACK_MAP_BASE_URL` to an HTTPS origin serving the same database, or grant the community bot `files:write` and reinstall it. Without a public origin, Stride uploads the PNG privately and embeds it in the same post. If uploading fails, the worker logs a warning and sends the metrics alone. The worker waits 30 minutes after a Strava activity ends before posting. The Slack checkbox under **Runners → Sharing** applies only to manual and watch entries. Date-only entries use local noon for sorting and ranking.
3. The worker checks for new shared activities and sends the previous week's top ten once after Monday 09:00 Europe/Berlin. The ranking window runs Monday 09:00 to Monday 09:00, accounting for daylight saving time. Admin shows a preview. An optional separate `SLACK_TEST_CHANNEL_ID` enables a test send using fictional data. **Force sync** can post real activities from 2, 7, 14 or 30 days when Slack sync is on, even if polling is paused.
4. Production can use a separate random `SCHEDULER_TOKEN` of at least 32 characters on both processes. This disables the internal community timer. Schedule `POST /api/scheduler/sync` with `Authorization: Bearer <token>` at least as frequently as the configured interval. Keep the worker running for private log refresh and expiry. The scheduler awaits the work and reports completion, pause, lock contention, a check that is not due, quota cooldown or failure.
5. Polls use a PostgreSQL lock and durable claims to prevent duplicate Slack deliveries. Unconfirmed deliveries stay claimed. Inspect Slack before recovering them. Choose an interval within the app's Strava quota, allowing for pagination, log refreshes and manual checks. A 429 pauses shared and private activity fetches until quota reset or a longer Retry-After.

### Strava summaries for AI coaching

Only list providers covered by separate authorization for AI inference and disclosure of derived summaries under the [Strava API Policy](https://www.strava.com/legal/api_policy). Set `STRAVA_AI_PROVIDERS=anthropic,gemini` if both are approved, list one provider if applicable, or leave it empty for local analysis. Restart the server after changing the environment. The active model must have a configured key, and the athlete must have plan comparison enabled.

On **Coach**, select **Enable AI replies** once before selecting **Review mileage and next workout** or asking a custom question. Each request includes all saved manual and watch runs through today and available authorised Strava runs, excluding duplicates and excluded entries. Each summary contains the date, workout type, distance, moving time, source and link to a session in the active plan if present. The complete active schedule distinguishes planned targets from measured runs. The prompt distinguishes the last seven days from four Monday-based calendar weeks of totals with Strava subtotals. Subtotals are already included in weekly totals. The provider also receives the goal assessment, upcoming uncompleted workouts and up to four previous exchanges in the same context. No raw activity records, Strava IDs, route data, device names or credentials are included.

The provider can recommend an easier session, rest or a move. The app builds a proposal that the athlete reviews before accepting. Reviews and questions using local guidance stay on the server. Disabling comparison or disconnecting retires the conversation key so previous Strava exchanges are no longer included in AI requests. Existing conversation records remain visible to the athlete.

## Training and privacy rules

- The plan ends on the local race date, regardless of weekday. Sessions before onboarding are omitted. Training weeks end on the race weekday. Known distance and time are parsed conservatively from prescriptions. Unknown values stay visible. The optional weekly distance is the runner’s recent four-week average. The preview compares it with the first seven days of remaining training and shows the highest remaining plan week, excluding the race and skipped sessions. This comparison does not scale workouts. Use race-only mode for unsupported distances. The calendar retains baseline details and edits are versioned.
- Manual run entry accepts metres, seconds and optional effort. Import your own watch data in CSV format with header `id,day,meters,seconds,kind,effort`, e.g. `watch-17,2026-10-12,5000,1530,easy,4`. Supported types are run, easy, long, tempo, intervals, race and benchmark. Use stable IDs and up to 200 rows per upload. An existing watch ID is ignored on reimport. Correct it in Runs.
- Same-day matches require compatible type, at least one known target and agreement within 15% for distance and 20% for duration when known. Potential repeats within 2% distance and 5% time are excluded for review. Each manual or watch record can offset one import. Distinct Strava IDs count independently. Multiple runs may link to one session. A completed session adds no invented distance. Weekly totals use Monday through Sunday in the athlete’s time zone, including runs before a midweek start. The coach compares only training within the active goal dates against work due.
- Recent race or benchmark results from 45% to 110% of goal distance within 84 days support a rough estimate using the Riegel formula with exponent 1.06. A forecast over 5% slower than the target triggers a warning. These product thresholds are heuristics. The estimate can be optimistic for marathons, as discussed by [Vickers and Vertosick](https://doi.org/10.1186/s13102-016-0052-y). Easy runs do not predict finish time.
- Fatigue or soreness from 5/10, effort from 9/10 or missed training can trigger a lighter option. The example reduction is 30%. High fatigue or soreness from 8/10, reported overtraining or injury prioritises rest. Numeric reports and time limits apply for three days. Explicit injury and overtraining flags persist until updated. These rules are conservative product choices, not a medical assessment. See [NHS running injury guidance](https://www.nhs.uk/live-well/exercise/knee-pain-and-other-running-injuries/) and [MedlinePlus on overtraining](https://medlineplus.gov/ency/patientinstructions/000807.htm).
- Every member appears by display name. Race details and milestone publishing remain separate per-goal choices. Following works across races. Only followers see published milestones. Changing race identity archives posts and resets participation.

## Verification and release

```sh
npm run typecheck
npm test
npx playwright install chromium
npm run test:browser
npm run build
npm run worker -- --once
npm start
```

Use a dedicated `TEST_DATABASE_URL` ending in `_test` with schema creation rights. Each test run creates and drops its own schema. Tests use synthetic provider responses and injected test identities. There is no test sign-in endpoint in the application. Browser tests exercise two accounts at mobile and desktop widths.

When using PM2, `pm2 start ecosystem.config.cjs` runs the web app and one Strava worker together. The worker must share the same database and token key as the app.

For production run `npm run migrate` before deployment, run the build from the repository root and start both `npm start` and `npm run worker` there. Set `NODE_ENV=production`, an HTTPS `APP_URL`, and `TRUST_PROXY=1` only behind one trusted TLS proxy. The proxy must overwrite forwarded headers, including `X-Forwarded-Proto`, so Express can recognise HTTPS and set secure session cookies. Leave `TRUST_PROXY=0` for direct connections. Restrict database access, configure backups and deletion, apply request limits at the proxy, monitor worker failures and set provider quotas. Replace the starter privacy notice with operator-specific retention, support and deletion information before public use.

For a live acceptance check, use two independent browser profiles.

1. Register through the invite link, then verify returning users can sign in directly with Google. Try both autocomplete and manual entry. Choose races at different distances, check today's workout and print the calendar.
2. Log a run, reimport it using the CSV example format and check duplicate review. Connect Strava, refresh twice and confirm each run appears once in the owner’s log. Confirm a workout and check the calendar and completed session count. Disconnect and verify deletion.
3. Select the model in Admin, ask the chosen provider about the goal, ask a follow-up, then report fatigue locally. Review, edit and accept one proposal. Verify the calendar and test declining another.
4. Share a run and check that it appears for the other member before following. Turn off sharing for the run and confirm it disappears. Enable race visibility in both accounts. Follow one way, enable sharing and publish a milestone. Check the feed. Revoke sharing and confirm it disappears. Sign out and verify private routes require login.
