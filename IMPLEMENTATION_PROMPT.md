# Build a multi-athlete marathon training app

You are the implementation agent working in the `marathon-node` repository. Extend the existing application into a working, tested product. An athlete should be able to sign in, choose a race and finish-time goal, follow a personal daily plan, compare it with actual training, and work with a virtual coach to adjust upcoming sessions. Athletes preparing for the same race should be able to find and follow one another by choice.

The dashboard should answer four questions at a glance.

1. What should I do today?
2. How does my recent training compare with my plan?
3. Is my target time still realistic, and what should I change?
4. How are the runners I follow getting on?

## How to work

Inspect the repository and current changes first. Give a short implementation plan, then implement the phases below in order. Run relevant checks after each phase and continue through all phases. Preserve unrelated work and existing data. Document assumptions and any genuine blockers. If credentials are unavailable, implement the real integration, test it with fixtures, and identify what still requires live verification.

Keep Node.js, TypeScript, Express, and EJS unless a specific requirement warrants a change. Start with `app.ts`, `routes/index.ts`, `routes/calendar.ts`, `lib/countdown.ts`, `db/`, and `views/`. Check the actual code and npm scripts against the README. Preserve the countdown, daily workout, weekly schedule, full calendar, print view, and theme controls. Make all new journeys accessible by keyboard and usable on mobile.

Use the following initial product defaults where the brief leaves a choice open. Support multiple saved races with one active training goal per athlete. Use Google as the initial sign-in provider. Make Strava optional. Require athlete approval before applying coach proposals. Keep race discovery and progress sharing private until the athlete opts in.

## 1. Give each athlete a private account and plan

- Make PostgreSQL the primary data store. Add versioned migrations, constraints, indexes, a repeatable local setup, and a documented import path for existing events and training templates. Inspect the SQLite and MongoDB adapters and XML seeding scripts. Preserve program metadata, enabled flags, week order, workout descriptions, and activity explanations. Provide sample data that works without the sibling XML directory.
- Separate shared race editions and training templates from athlete-owned goals, dated workouts, revisions, activities, check-ins, conversations, and social permissions. Keep a baseline plan and a current plan so later changes can be explained.
- Implement Google sign-in with OpenID Connect, first-login account creation, returning login, and logout. Use stable provider identifiers, validated callbacks, persistent server-side sessions, session rotation and expiry, secure production cookies, and CSRF protection. Enforce ownership on every private read and mutation, including background jobs. Escape user and provider content in EJS and keep secrets and personal data out of logs.
- Replace the single global event and cookie-based plan selection for signed-in users. Legacy URL parameters and cookies must never silently change a saved goal or grant access to another account.

**Acceptance check** — Two athletes can use the same template with different dates and targets. Each sees only their own schedule across sessions. Editing an ID in a request cannot read or change the other athlete’s data. Logout invalidates the session.

## 2. Onboard athletes and schedule their training

- Collect display name, time zone, preferred units, current weekly running volume, available training days, goal race, and target finish time. Allow athletes to edit these later. Display the pace implied by the goal and race distance.
- Implement race autocomplete backed by a real public race API. Verify the provider’s current documentation, coverage, permitted use, and credentials. Document the choice. Debounce input, handle stale responses, and show name, local date, location, and distance so athletes can distinguish editions and events.
- Always offer manual entry of name, date, and distance, with optional location. Keep it usable during outages, empty results, and missing API configuration. Validate inputs and store distances and durations in consistent units.
- Let the athlete select a suitable enabled plan. Schedule workouts backwards from race day using calendar dates and the athlete’s local time zone. Handle non-Sunday races, daylight saving changes, late starts, the period before training starts, and completed races. Explain when no template fits the distance or time remaining. Avoid compressing missed weeks into the remaining days.
- Represent planned distance, duration, and intensity explicitly where available. Review the current `extractKm` logic. Preserve ambiguous prescriptions as text and mark unknown values as unknown. Support completing, skipping, moving, or modifying a workout. Preview the impact of switching goals or plans and preserve completed history.

**Acceptance check** — An athlete can finish onboarding with the API offline, see the correct race date and today’s session on both dashboard and calendar, and switch races without losing past training.

## 3. Connect Strava and compare training with the plan

- Add per-athlete Strava OAuth, separate from Google login. Verify current provider requirements for scopes, data use, retention, revocation, and display. Protect tokens at rest, refresh them safely, and support disconnecting. Prevent account mix-ups during callbacks.
- Import recent history and keep it current through scheduled incremental sync or webhooks. Include manual refresh, last successful sync time, and actionable error states. Handle pagination, rate limits, retries, edits, deletions, and duplicate imports. Allow manual workout logging without Strava.
- Match runs to planned sessions using local date, sport, distance, duration, and workout type where available. Show uncertain matches for review. Allow athletes to link, unlink, or correct activities, including split runs and manual entries later imported from Strava. Count each activity once.
- Show planned versus actual distance, duration, workout completion, and long-run consistency for the current week and recent weeks. Compare progress to date with work due to date. Distinguish extra activity, rest, missed sessions, and missing data. Show when a sync gap makes the comparison unreliable.

**Acceptance check** — Syncing twice leaves totals unchanged. A manual entry reconciled with a later import counts once. A failed sync does not turn a week of unknown activity into a week of missed runs.

## 4. Build a two-way coach that changes the schedule

- Give the athlete a private coach view with conversation history, a concise dashboard summary, and quick check-ins for fatigue, soreness, perceived effort, feeling overtrained, injury, and available time. Accept free-text questions and follow-ups. Let the athlete correct an earlier report.
- Assess training consistency and goal feasibility separately. Use relevant evidence such as recent comparable race or benchmark results, pace at similar effort, long-run progression, recovery feedback, and time remaining. State what evidence is missing. Avoid treating easy-run pace or mileage alone as a finish-time prediction.
- Explain what is going well, what needs attention, and the next useful action. If the goal appears unlikely, say so plainly, cite the athlete’s evidence, and offer a realistic alternative or a reassessment checkpoint. Never silently change the target time or promise a result.
- Turn feedback and training discrepancies into specific proposed changes to upcoming sessions. Show original and proposed workouts, the reason, and the effect on weekly volume. Support accepting, editing, declining, or asking for another option. Recheck proposals against the latest plan before applying them. Update the dashboard and calendar together and record the revision.
- Prioritize reported injury and excessive fatigue over performance goals. Pause demanding recommendations when injury is reported, avoid diagnosis, and direct the athlete toward appropriate professional assessment. Avoid automatic mileage catch-up. Ground the coaching rules in credible guidance and document their limits.
- Keep calculations and plan changes in testable application code. If using a language model, verify provider data-use permissions first, minimize shared data, validate its proposals, and keep basic feedback and schedule editing available during outages.

**Acceptance check** — An athlete asks “Why am I behind?” and receives an explanation tied to actual sessions. They report fatigue and ask to move tomorrow’s intervals. The coach proposes a change, responds to a follow-up, and applies the accepted version once. Declining leaves the plan intact. Test injury, insufficient evidence, and an implausible target separately.

## 5. Connect runners preparing for the same race

- Match the specific race edition and distance. Prefer stable provider event identifiers. For manual entries, compare normalized names on the same local date with compatible distances and locations. Use a documented similarity threshold. Let athletes confirm or dismiss uncertain matches without permanently merging unrelated races.
- Suggest each eligible athlete to the other when both have opted into discovery. Support following in either direction, unfollowing, removing a follower, and changing visibility. Never follow someone automatically.
- Add a chronological, paginated feed to the signed-in dashboard showing permitted progress updates from followed athletes. Let athletes publish their own milestones or weekly updates. Check permissions when reading the feed and immediately honor revoked access. Exclude private feedback, injury information, coach messages, and precise routes. Keep Strava data and derived metrics private unless current provider terms and athlete permissions explicitly allow the intended sharing.

**Acceptance check** — Two opted-in athletes entering “Berlin Marathon” and “BMW Berlin Marathon” for the same date, distance, and city receive reciprocal suggestions. A different year, conflicting city, or half-marathon entry does not qualify. Following reveals only permitted updates. Unfollowing or revoking sharing removes them from the feed.

## Definition of done

- Deliver working routes, views, database migrations, background processing, and provider integrations. Wire the full journey together from first login through an accepted plan change and a followed athlete’s feed update.
- Add automated unit tests for scheduling, race matching, workout reconciliation, progress calculations, and coach decisions. Include PostgreSQL integration tests for access control, sessions, sync idempotency, and plan revisions. Exercise the acceptance checks with two independent users and mocked provider responses.
- Update `README.md`, `.env.example`, and npm scripts for a clean install, migration, import, seed, development, production build, worker startup, and tests. Include OAuth callback configuration and a short manual verification guide. Keep real secrets out of the repository.
- Run the build, TypeScript checks, and tests. Report what shipped, the commands and results, any migrations or credentials required, and anything that could not be verified. Clearly distinguish fixture-based tests from live provider checks.
