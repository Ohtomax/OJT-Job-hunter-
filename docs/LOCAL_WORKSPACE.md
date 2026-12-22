# Local workspace operations

The workspace shares the security boundary of your PC account. Anyone who can use the local desktop can open the workspace. The database, Storage gateway and Redis listen on `127.0.0.1:54322`, `127.0.0.1:54321` and `127.0.0.1:56379`. The Data API is disabled. The app requires the exact browser origin, including the port, for writes. Open the numeric loopback address printed by the launcher.

## Startup and troubleshooting

Start Docker Desktop or the local Docker daemon, then run `npm ci` and `npm run local:start`. The launcher builds the frontend, applies SQL migrations in order, provisions one workspace and starts the API and capability-specific workers. It creates random service credentials under `.local/` with owner-only permissions. Store the DB and Storage volumes together.

The first start needs internet to download dependencies and images. ClamAV uses its image’s bundled signatures with updates disabled during app startup. It can take a few minutes to load on Apple Silicon, where the current scanner image runs under emulation. Stop the launcher, refresh the scanner image and start the app again when updating the bundled signatures.

If startup reports a port conflict, free the required service port. Set `OJT_PORT` to change the browser port. Check `GET /health/ready` on the printed address or run `docker ps -a --filter label=com.docker.compose.project=ojt-job-hunter`. Use `docker logs` with the failing container name for details. After an interrupted launcher, check the PID in `.local/running.lock` and confirm the launcher and its API and workers have stopped before removing the stale lock. Leave `.local/credentials.json` in place while using its volumes.

If readiness returns 503 after reinstalling Docker, check `docker context show`, `docker ps -a --filter label=com.docker.compose.project=ojt-job-hunter` and `docker volume ls --filter label=com.docker.compose.project=ojt-job-hunter`. If the volumes are missing, check the original engine and backups before choosing a fresh start. Downloading images cannot restore a profile, CV, rules or source history. For a new empty workspace, stop the old launcher normally, follow [Automatic discovery](#automatic-discovery) and configure the profile and sources again. Keep previously blocked sources off until the access issue is resolved.

To try the default workflow, save a name, upload and activate a CV containing TypeScript, PostgreSQL and React evidence, and create an approval rule targeting “Software Engineer Intern” and “Full-Stack Developer”. Upload an Endorsement Letter as a submission document, review the draft’s selected attachment, and approve. The tracked email and recruiter reply are synthetic. Open the portal queue to record the simulated portal submission separately.

## AI Study Assistant

1. Start the workspace with Docker Desktop running and `CHATGPT_PLUS_LOCAL=1` enabled. The standard launcher applies the study migration on startup. Open [AI Study Assistant](http://127.0.0.1:3000/study) under Workspace.
2. If disconnected, choose **Connect ChatGPT**, follow the sign-in link, then return and choose **Check connection**. Existing ChatGPT usage limits apply. The workspace can run only one inference at a time.
3. Type a topic such as “React hooks and state”. Choose a level and English or Filipino. Select notes, a quiz, or both. Practical examples can include code. Choose 5 or 10 questions and optionally turn off explanations.
4. **Generate study materials** sends the topic and settings to ChatGPT. Avoid personal details. Review important claims and answers against course materials. If generation fails, try a narrower topic or five questions. The library saves complete lessons automatically.
5. Choose **Start quiz**, select one answer per question and choose **Check answers**. Revisit missed concepts using **Practice missed questions** or **Retake full quiz**. Practice counts as an attempt while the library score reflects the latest full quiz. The lesson shows the most recent review and up to 20 recent scores.

The local app must stay running to open saved lessons and grade quizzes. ChatGPT can be disconnected for these actions. No CV, job source, Gmail account or browser extension is needed.

## Optional providers

Create an ignored root `.env.local` file only when you need overrides. Keep its permissions restricted.

| Setting | Purpose |
| --- | --- |
| `OJT_PORT` | Browser port. Defaults to `3000`. |
| `OJT_JOB_ALERTS=1` | Registers optional LinkedIn and JobStreet PH mail channels. Disabled by default. [Mail rule setup](#linkedin-and-jobstreet-job-alerts) |
| `OJT_ALERT_INTAKE_PATH` | Private notification directory outside the repository. With job alerts enabled this defaults to `~/.ojt-job-alerts`. Use a canonical absolute path for an override. |
| `OJT_DISCOVERY_BROWSER_PATH` | Optional absolute path to the browser executable for confined scans and assisted review. An invalid path stops browser work. |
| `OJT_GMAIL_MODE` | Defaults to `fixture` for simulation. Use `sandbox` for a designated mailbox and allowlist, or `live` to permit real delivery after explicit Google consent. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth web client for the designated mailbox. Register `http://127.0.0.1:3000/api/v1/gmail/callback` with Google, substituting the configured browser port if needed. |
| `TEST_RECIPIENT_ALLOWLIST` | Comma-separated recipient email addresses for Gmail sandbox mode. |
| `LOCAL_LICENSED_FEEDS_PATH` | Absolute path to a private JSON manifest for authorized listing sources. The [adapter schema](../worker/src/adapters/licensed-json-feed.ts) defines its fields. Sandbox and live modes have no default listings. |
| `LOCAL_MODEL_ENDPOINT` | Optional fixed `http://127.0.0.1:PORT/path` endpoint for tailoring, reply extraction and lead draft suggestions. A lead model can return a question already present in the excerpt. The worker falls back to its local template when that feature is unavailable. Run the model without tools or network access. |
| `CHATGPT_PLUS_LOCAL=1` | Enables optional ChatGPT sign-in. Confirm individual drafts in Approval. AI job search and automatic freelance analysis require separate permission for each run. |
| `OJT_MAIL_KEY_REF`, `OJT_PREVIOUS_MAIL_KEY_REFS` | Active Gmail wrapping key reference and comma-separated prior references. Defaults to `v1`. Preserve previous references until dependent grants have been reauthorized or rotated. |

Use separate local datasets for test and real applications. Finish testing in a disposable workspace before starting a fresh workspace for live use.

macOS uses Keychain for Gmail wrapping keys. Linux requires an unlocked Secret Service and the `secret-tool` CLI. First enablement creates the active key in the OS credential store. The default worker uses deterministic processing for draft generation and reply classification. If configured, the local model endpoint receives only the evidence admitted by the [versioned contracts](ARCHITECTURE.md#storage-ingestion-and-external-content).

## Part-time web developer scans

1. Run the local workspace on macOS and keep it awake. In [Job sources](http://127.0.0.1:3000/sources?module=jobs), find **LinkedIn · Part-time web developers** and **JobStreet PH · Part-time web developers**. Confirm platform permission and enable each authorized source. No mail rules or ChatGPT connection are needed for page checks.
2. Keep a web developer matching rule enabled. Each source checks the first Philippine results page once per interval (60 minutes by default) and reads up to eight relevant public job descriptions. Multiple rules share the same scan. Search terms are fixed. Changing a rule changes qualification only.
3. Use **Show recent job listings** for open part-time roles seen within seven days, including roles below your threshold. Check the source history for access failures. A blocked source stops automatic checks. After resolving access, pause and re-enable the source. The worker never signs into the board.
4. Activate your CV for matching. Open [Dashboard](http://127.0.0.1:3000/dashboard?module=jobs) for new job notices, coverage, original links and reasons. These four board and email channels do not create applications or send anything. The existing portal and letter workflows remain separate.

## AI job search

For local cover letters, check **Prepare cover letters locally** before starting Automatic discovery. Leave it unchecked for assessment only. **Prepared letters** shows up to 50 current recommendations, each tied to the original posting. An identical current recommendation can be reused without another AI request and counts toward the assessment limit. A changed résumé, rule or listing, a suspended source, or a discovery pause can make a letter unavailable. Gmail alerts alone cannot supply a verified opening. No discovery letter queues an application.

### Automatic discovery

1. Use the existing workspace and Docker volumes. To load an update, end the local launcher normally when no runs are active. Start from the repository root with `OJT_GMAIL_MODE=fixture OJT_JOB_ALERTS=1 CHATGPT_PLUS_LOCAL=1 npm run local:start`. The launcher builds the client, API and workers and applies outstanding migrations. No image rebuild or volume reset is required. A restart ends AI sessions.
2. Keep the Mac awake. For mail delivery, leave Apple Mail open and check the [two matching rules](#linkedin-and-jobstreet-job-alerts). Direct scans and mail operate independently. If a source is blocked, check the failure stage in Sources. Leave it suspended until the issue is resolved and access is confirmed. A website login in Chrome does not change the reader.
3. In [AI job search](http://127.0.0.1:3000/job-search), choose **Automatic discovery**. Connect ChatGPT yourself. Select the active part-time web rule and review up to 30 CV excerpts. **Select listed skills** chooses up to 30 skill lines locally. Review them before sharing. Choose 1–24 hours and 1–50 assessments, check consent and select **Start discovery agent**.
4. With web search enabled, the agent privately plans up to three roles per round, searches Lever and Greenhouse now and then hourly and adapts to results. The optional alert setting shares recent public employer and role pairs. Public web queries exclude résumé text. Without web search the agent watches qualifying local jobs only. A valid citation appears in **Web leads** and does not prove that the job is still open.
5. Check **Search history** for the actual queries, results and new links. Open **Dashboard → Discovered jobs** for both PH boards. Inspect a role for its evidence, eligibility and AI recommendation. A score from an alert remains provisional until availability is verified. An empty scan only verifies the check. An enabled source with no delivery remains unverified.
6. Use **Stop agent** to stop new AI work. A provider error, disconnection, discovery pause, session expiry or restart requires fresh consent. If web search is unavailable, start a session with web search unchecked to assess existing qualified jobs. Saved matches and independent source activity do not require ChatGPT.

If **Search history** shows “ChatGPT returned no search text”, the response was empty. No new web leads were saved from that attempt. The agent can still assess eligible local jobs. Check **Next search** for the next scheduled time if the session has another round. Check **Job sources** separately if there are no local listings.

### Search and draft

Select **Search and draft** for the earlier brief and application workflow. It cannot run at the same time as Automatic discovery.

If a previously used workspace is unreachable, first check the Docker context and the original database and Storage volumes. When those volumes are missing, locate the existing data or backup before starting the launcher. A new installation provisions an empty workspace.

1. With your intended local workspace available, run `CHATGPT_PLUS_LOCAL=1 npm run local:start` from the repository root. Wait for the ready address. Open [AI job search](http://127.0.0.1:3000/job-search) and connect ChatGPT. Sign-in alone does not establish web search availability. The app checks for a completed search and usable citations on each run.
2. Activate a parsed résumé in **Profile & CV**. In **Rules**, enable an Approval Queue rule for your target role. The default minimum is 70%. Try 80% for a narrower search. In **Sources**, enable employer boards that should verify listings. Their existing scans run separately. An immediate search can finish before the next board scan.
3. Select the rule and engagement. Freelance or contract is the default. Try “Remote React web development contracts open to applicants in the Philippines. Exclude senior roles.” Keep personal details out of the brief and public search terms. Preview the terms and edit the brief if needed. The preview expires in five minutes.
4. Select 1–30 résumé excerpts to share privately for assessment and drafting. Web queries use public criteria only. Start once or repeat hourly for up to 24 searches and 50 analyses. The shared ChatGPT allowance applies. Keep the local services running. Pause or stop from **AI job search**. A restart or disconnection requires a new run.
5. Check **Dashboard** for the latest run and daily counts. ChatGPT web searches cover Lever and Greenhouse. The two direct board scans run independently. An unverified link stays under **Web leads**. Verified jobs can also come from enabled boards or approved feeds. LinkedIn and JobStreet examples are simulated. [Set up real notification delivery separately](#linkedin-and-jobstreet-job-alerts). The app does not open your accounts or submit Easy Apply forms.
6. Open **Recent assessments** or **Tracker** for the skill score, assessment, evidence, gaps and draft. Use **Approval** for email review and **Portal** to complete and confirm a form yourself. A queued email counts as submitted only after confirmed acceptance. Check **Sources** for board failures and the search page for missing citations, unavailable search or partial results.

Automatic email requires a connected live mailbox, an Auto-Send rule and a separate checkbox for that run. Only newly qualified roles with verified direct application instructions and a current, supported packet can queue automatically. The existing document checks and daily limits apply. Starting a search puts new email matches for that rule revision behind AI checks or manual review even after the run ends. For ordinary searches, stopping leaves already queued mail unchanged. Other rules and freelance modules keep their own settings.

### Auto-apply for part-time web development

Choose **Search and draft → Part-time** to see your rule, licensed feed and live Gmail prerequisites before previewing a brief. Public board scans, discovery letters and saved-search emails remain separate. A positive setup check grants no permission to send. Review the run limits and employer requirements below.

This channel only delivers applications to a verified employer email address. The LinkedIn and JobStreet PH public page scanners generate portal links. Neither board has a verified automatic form submission adapter. Mail alerts, example listings and web search results cannot authorize delivery.

1. Start the updated workspace to load the migration. Use [AI job search](http://127.0.0.1:3000/job-search) with an active CV, connected ChatGPT, enabled Auto-Send rule with a positive cap, a live connected Gmail mailbox and a current licensed feed for LinkedIn or JobStreet. Fixture mode keeps the sending option disabled. Enabling Auto-Send on a rule also affects its normal email workflow. Review the existing rule before changing it.
2. Select **Part-time**, preview your criteria, select CV evidence and choose **Auto-apply by email**. Set the daily maximum (1–5), duration (1–24 hours) and analysis limit (1–50). Check the consent boxes, then choose **Start auto-apply**. This mode watches incoming verified matches instead of requesting a separate web search.
3. The higher of 70% and your rule threshold applies. Only new, open part-time web development roles with explicit Philippine location, employer instructions and positive AI assessment qualify. Missing evidence, unanswered questions and unsupported attachments block delivery.
4. Use **Stop auto-apply** on Dashboard or AI job search to revoke pending automatic delivery. Existing handoffs may still complete. Restarting the API disconnects the run. Check Tracker for the durable outcome of each application. An uncertain delivery counts toward the cap until reconciled. Never resubmit it as a workaround.

## Freelance page setup

1. Start the latest local app with `npm run local:start`. Restart the launcher once after updating to apply the migration and load the new workers. Keep the Mac awake and the launcher running. No account credentials, Gmail changes, CV or job rules are needed for public page reads.
2. In [Freelancer sources](http://127.0.0.1:3000/sources?module=freelancer), choose **Freelancer · Web development**, confirm written permission and select **Enable source**. The fixed [web development listing](https://www.freelancer.com/jobs/web-development/) supplies first-page projects. When only an average bid is available the project budget stays unknown.
3. In [Facebook sources](http://127.0.0.1:3000/sources?module=facebook), paste a group homepage such as `https://www.facebook.com/groups/123456789/` without tracking parameters. Confirm authorization, select **Add group**, then **Enable source** on its card. Repeat once per permitted group. Registration supports up to 50 groups. Only public posts in the initial document with a direct same-group link and website request evidence are eligible. Private groups, sign-in and content requiring extra navigation are unavailable.
4. **Sources** shows history, last check, next check and failures. The intake worker schedules one due page per minute. The default interval per page is 60 minutes. Select **Visible** in [Automation Center](http://127.0.0.1:3000/automation) to watch the isolated Chrome window. A login, redirect, access challenge or unrecognized layout can block a page. Resolve the cause before pausing and re-enabling it.
5. Review [Recommended Projects](http://127.0.0.1:3000/freelancer) and [Potential Clients](http://127.0.0.1:3000/facebook). Each module has independent preferences. Missing budgets, dates and skills can cause a strict filter to exclude a request. Check the original before using a draft. There is no automatic bidding or contact.

## ChatGPT Plus for freelance opportunities

1. Enable the permitted pages above. To enable ChatGPT sign-in, stop the launcher with **Ctrl+C** and run `CHATGPT_PLUS_LOCAL=1 npm run local:start` from the repository root. You can also set `CHATGPT_PLUS_LOCAL=1` in the root `.env.local` before starting. This feature uses the existing [Sign in with ChatGPT integration](https://developers.openai.com/siwc/token-sharing-open-source).
2. Open **ChatGPT Plus analysis** on [Freelancer](http://127.0.0.1:3000/freelancer) or [Facebook](http://127.0.0.1:3000/facebook). Select **Connect ChatGPT**, continue in the new tab, then come back to the same page and choose **Check connection** if needed. One connection serves both modules.
3. Enter up to 20 skills you want to share, such as WordPress or React. Include only skills you have. This list helps assess fit and leaves the search filters unchanged. Choose a request cap from 1 to 50. Try 1 first to check a single result. Confirm permission to share the excerpt, reply type and skills with OpenAI, then select **Start automatic analysis**. Repeat for the second module if desired. Both use the [shared plan allowance](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions).
4. **Watching for matches** means the app checks existing and incoming eligible records while the local services run. It cannot find projects by itself. Check **Sources** for a successful page scan. Simulations, alerts, review cases, closed requests and login-only groups are ineligible. Detection removes common links and contact details, but excerpts can still contain personal information. Authorize only material you can share.
5. Open a ranked result to inspect the need, supporting quote, skills, rationale and scope gap. Check facts against the original. **Use suggestion in editor** replaces the current editor text. **Save draft** is a separate action. No proposal, reply or application is sent.
6. Each attempt has a two-minute timeout. **Retry scheduled** means a temporary failure occurred. After at least ten seconds, the app checks that the same match is eligible and unchanged before trying once more. The retry counts toward the cap. Set the cap to 1 to prevent retries.
7. **Stop analysis** cancels scheduled retries for that module and discards pending results. A request already sent can still use the allowance. Disconnecting ChatGPT or reaching a ChatGPT usage limit stops both modules. Expand **ChatGPT Plus analysis** for recovery instructions, then start a fresh run when ready. Skipped matches may have changed, lacked usable evidence or returned an invalid response. Completed analyses and edited drafts are preserved. [Recovery specification](LEAD_ANALYSIS_RECOVERY.md)

## Discovery readiness

The default workspace includes [synthetic LinkedIn and JobStreet examples](../worker/src/adapters/fixture-feeds.ts). An explicitly configured licensed feed can replace those examples independently of mail settings. Gmail reads tracked application threads and supports narrowly scoped reconciliation. **Sources** shows the configured discovery scope, **Automation Center** shows recent work, and **Dashboard** links to saved records.

| Source and method | Verified scope |
| --- | --- |
| Coins.ph · Lever | A public board read returned 94 listings at 02:59 Manila time on 15 December 2026. |
| Career Team Enterprises · Greenhouse | A public board read returned nine listings at 03:01 Manila time on 15 December 2026. |
| Lingaro Group · Cheerio | A public career index returned 72 listings at 03:04 Manila time on 15 December 2026. The index supplied no full descriptions. |
| Browser test board · Playwright | The simulated board and portal form were verified on macOS. Live employer board rendering and live form filling remain unavailable. |
| Freelancer · Web development | On 17 December 2026 a confined public page read in a disposable workspace processed 50 cards, rejected 3, generated 39 matching drafts and left 8 for review. No bids. Availability and counts can change. |
| Facebook group pages | Registration, matching, access failures and duplicate checks were tested with synthetic group pages. Live coverage remains unverified until each permitted group is checked locally. |
| LinkedIn · Part-time web developers | A rate limit on 17 December 2026 was followed by a layout failure. The previous workspace suspended the source. No verified listing yet. |
| JobStreet PH · Part-time web developers | The site denied access on 17 December 2026. Checks stopped pending owner review. |
| LinkedIn and JobStreet PH job notifications | Optional local mail rules. Actual coverage stays unverified until the owner enables each rule and receives usable mail. |
| Freelancer and Facebook notifications | Synthetic examples only. Live delivery requires an approved rule and a verified sample for each channel or group. |
| Licensed JSON | Available when configured with an authorized feed. Coverage follows that provider's license, catalog and limits. |

All three public board reads were scoped to the named employer and performed with dispatch off. Coverage can change when a board or its policy changes. Private group access, private LinkedIn and JobStreet browsing, bid automation and personal Messenger automation are unavailable. [Source policy and coverage evidence](TASKS.md#automated-discovery-roadmap)

1. Keep the computer awake, Docker running and the launcher open. Verify the loopback app is reachable. The browser tab may be closed between visits. An internet connection is needed for live board reads and for providers to deliver new notifications.
2. In **Sources**, enable the employer boards you want checked. Set job rules, activate a ready CV and inspect the first successful read. Check its timestamp, board name and counts. Keep Gmail in fixture mode while checking discovery.
3. Set Freelancer and Facebook preferences separately. Use the synthetic channels to verify matching, drafts and tracking. Live notification intake becomes available only after a permitted local rule supplies authenticated source context, a direct link and a usable preview.
4. Open **Dashboard** and follow a match to its application or lead. Use **Sources** to disable a single adapter, or pause discovery in **Automation Center**. In the disposable rehearsal, disabling the board and Freelancer channel preserved a previously submitted portal record, a matched project and completed source history. The Facebook fixture still accepted a lead. Reopening the app under restore hold blocked re-enablement and preserved the same reads. [Recovery rehearsal](../worker/test/discovery-recovery.test.mjs)

| Symptom | Check |
| --- | --- |
| Only example listings | Inspect the simulation indicator and enabled sources. A fixture success proves the local workflow only. |
| Boards checked but no matches | Compare accepted, incomplete and rejected counts, enabled rules, CV readiness, locations, work mode and threshold. |
| No group posts or projects | Check last delivery, permitted channel and usable preview counts. A notification bell alone does not verify email delivery. |
| One source paused | Review the safe error code, source approval, parser status and next retry. Do not bypass a challenge or broaden account access. |
| Browser unavailable | Keep structured sources running. Use the existing copy workflow for portal applications. |
| Missed checks after sleep | Verify the next due pass and last completed checkpoint. A service that was asleep cannot report uninterrupted coverage. |

During backup, stop the local handoff producer as well as the workers. Keep any temporary intake directory, browser state and raw deliveries out of backup archives. After restore, keep the producer paused and let retention cleanup finish before resuming. Restore hold blocks live discovery, browser sessions and notification intake. On workspace erasure, include any pending handoff data in the confirmed procedure.

### Matching check

At 21:09 Manila time on 15 December 2026, a separate disposable workspace read 90 Coins.ph listings, nine Career Team Enterprises listings and 73 Lingaro listings. The 172 observations represented 166 distinct employer and role pairs. The test used approval mode with no mailbox and no dispatches.

Replaying the same snapshot with rules covering the observed titles and a synthetic 18-skill CV produced zero matches before the [skill extraction fix](SPECIFICATION.md#explicit-skill-evidence) and one after it at the default 70% threshold. Four listings had explicit requirements the extractor recognized. Seventy-four had no description, including all 73 from the static index. Other descriptions can use wording the extractor does not recognize. A successful read alone gives no assurance that a job can be scored. Existing application scores remain pinned.

### LinkedIn and JobStreet job alerts

Open **AI job search → Automatic discovery → Gmail alerts via Apple Mail** for the current rule names and sender addresses. Compare each source's last delivery with its last local intake check. The latter only confirms the worker checked for incoming files. No Gmail sending setup is required. An unusable HTML digest can fall back to labeled plain text in the same notification. Conflicting links are skipped.

This optional path assumes a Mac with Gmail already delivering new mail to Apple Mail. It processes only notifications matched by the rules you install. The workspace never needs your platform passwords or general inbox access. Leave this off if your mail client cannot authenticate incoming messages or if your permissions exclude notification processing.

1. Turn on email for the searches you want on [LinkedIn](https://www.linkedin.com/help/linkedin/answer/a511279) and [JobStreet PH](https://help.ph.jobstreet.com/article/Help-Why-have-I-stopped-receiving-my-JobStreet-Job-Alerts). Start with web development contracts in your desired location. Check the sender matches the supported channel below. A different sender, relay, or message format requires separate validation.
2. From the repository root run `npm run job-alerts:prepare`. This builds the local producer and creates two compiled scripts in a new private directory. It does not install or activate them. To override the default port or intake directory, export `OJT_PORT` and `OJT_ALERT_INTAKE_PATH` in the shell for both preparation and startup. Repeat preparation if Node, the checkout, port or directory moves.
3. In Finder choose **Go → Go to Folder** and enter `~/Library/Application Scripts/com.apple.mail/`. Copy the two printed `.scpt` files there. Follow Apple's [Mail rule instructions](https://support.apple.com/guide/mail/automatically-sort-incoming-emails-mlhlp1190/mac). In **Mail → Settings → Rules**, create one rule per channel. Use the exact rule name, require all conditions, select the intended Gmail account and exact From address, and choose **Run AppleScript** with the corresponding script. Restrict the rules to new, directly delivered job alerts. Do not run on historical, forwarded or imported messages.

| Rule name | From equals | Run AppleScript |
| --- | --- | --- |
| `linkedin_mail_ph` | `jobalerts-noreply@linkedin.com` | `linkedin_mail_ph.scpt` |
| `jobstreet_mail_ph` | `jobmail@s.jobstreet.com.ph` | `jobstreet_mail_ph.scpt` |

4. With the intended Docker volumes available, run `OJT_JOB_ALERTS=1 CHATGPT_PLUS_LOCAL=1 npm run local:start`. Open [Job sources](http://127.0.0.1:3000/sources?module=jobs) and enable the two mail sources without a Simulated label. Keep Apple Mail and the local launcher running. Check **Last delivery** and **Show run history** after a matching email arrives. The worker checks pending deliveries about once a minute. A paused, disabled, restored or offline workspace will not accept new handoffs. There is no historical backfill.
5. Check **Show incomplete job alerts** for links that lack requirements. Direct employer verification remains necessary for automatic email. Missing notifications, authentication failures, unsupported redirect links, unrecognized layouts or Mail restrictions on launching local scripts can limit coverage. Leave the source unverified until a real delivery succeeds. Stop the Mail rules before relocating, restoring or erasing the workspace.
6. For the separate manual workflow, choose **AI job search → Search and draft** and preview your brief. When recent titles match, **Employer searches from job alerts** lets you select up to ten. The bulk button selects the newest ten or fewer. This step shares only selected public employer names and titles with the search provider after you approve the run. Matching terms still apply. The web search looks for the corresponding role on the employer's Lever or Greenhouse board. No result is guaranteed.
7. In Search and draft, the selected employers stay fixed during hourly searches. Automatic discovery can use the latest eligible pairs each hour with separate permission. Incoming alerts are processed independently while enabled. Preview a new run to add newer employers. If the source or selected evidence changes, review a fresh preview. The **Enabled** indicator reports the channel setting. Last delivery and coverage in Sources show whether a usable message has arrived.

The producer uses a local pipe for the matching message. It requires a Gmail delivery trace, an aligned DMARC pass, the registered sender, a recent message ID and a supported template. Trust depends on the incoming Gmail rule. Header text from arbitrary files cannot establish provenance. Only sanitized listing fields are written to the private handoff. Messages with attachments, messages over 1 MiB or over 24 hours old and notifications with over 100 cards are rejected. The handoff limit is 256 KiB.

### Notification delivery

Set `OJT_ALERT_INTAKE_PATH` to an absolute, canonical directory outside the repository for a fixture run. The root and each registered source subdirectory are owner-only (`0700`). A scoped producer writes a regular file with mode `0600` and atomically renames it to the SHA-256 hex digest of the JSON array `[source, delivery_id]` followed by `.json`. Each envelope contains `version` (1), `source`, `delivery_id`, `received_at`, `provenance` (`rule`, `authenticated_sender`, `template`), `format` (`text` or `html`) and the permitted `content`. The consumer acknowledges accepted or rejected files after the database receipt commits. Keep this directory outside backups and stop the producer when its source is disabled.

| Source | Verified local fixture | Live delivery |
| --- | --- | --- |
| LinkedIn | A sparse direct link appeared in incomplete alerts. | Owner rule and real alert still need verification. |
| JobStreet | A complete alert produced a discovery record with no application or recipient. | Owner rule and real alert still need verification. |
| Freelancer | A newsletter preview with project URL, scope and budget produced one project. | Newsletter delivery requires a verified, permitted sample. Site-only alerts provide no local delivery. |
| Facebook | A group-specific preview with a direct post URL, scope and contact instructions produced one lead. | Delivery and acceptable preview fields must be verified per group. |

Across the four fixtures, absent and unrelated deliveries produced zero receipts. Generic previews produced four incomplete receipts with no items. Usable previews produced one item per source. The worker made no provider requests. The test producer is available under [worker fixtures](../worker/test/fixtures/deliver-notifications.mjs).

### Where the browser appears

Open `http://127.0.0.1:3000/automation` using the configured port. A visible Playwright session opens a separate temporary profile on the Mac running the worker. The Browser test board requires a working macOS sandbox. With no override, the worker looks for `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` first. If Chrome is absent, it uses Playwright Chromium. The bundled Chromium failed to launch inside the sandbox on the reference Mac. On that machine, installed Chrome worked for both modes and assisted review.

You can close the IDE if the launcher is running independently. Closing the terminal hosting the launcher can stop the services. [Automation Center contract](SPECIFICATION.md#automation-center)

| What you see | What to check |
| --- | --- |
| Progress with no window | API, Cheerio and notification jobs have no window. For Playwright, check the active mode. Selecting Visible affects future launches. |
| Assisted review | Enable the Browser test board and open its eligible draft in Portal. Preview the supported answer, save it if needed, and start a visible session. Use the browser window to review or edit the fixture field. Close assisted review from Portal or close the browser window. The session expires after ten minutes. Other portals use the manual copy workflow. |
| Visible selected but no scan yet | Check the next scheduled browser source and whether the desktop is available. Show Browser can focus an existing visible scan only. |
| Automation paused but mail is still running | Discovery controls leave previously queued applications and reply polling alone. Use Job Hunter controls for those actions. |
| A form needs assistance | Start from the reviewed portal draft. If the browser is busy or unavailable, use the existing copy tools. |

## Backup and restore

Stop the launcher with **Ctrl+C** and wait for its containers to stop. Back up into a new owner-only directory outside the workspace.

```sh
npm run local:backup -- /absolute/path/to/new-backup
```

The backup holds the PostgreSQL and private Storage volumes, their generated service credentials and a SHA-256 manifest. Guard it like the live data. Gmail wrapping keys remain in the OS credential store. Preserve them separately or reconnect Gmail after recovery. Keep the same service image versions when restoring a physical backup.

Restore into an empty installation with no workspace volumes or generated service credentials. The commands use fixed local service names and ports. Use a separate local Docker environment or remove a disposable installation before rehearsing recovery on the same PC.

```sh
npm run local:restore -- /absolute/path/to/backup
npm run local:start
```

Restore validates all archive checksums and creates `.local/restore-fixture`, which holds outbound integrations in fixture mode across restarts. Verify the profile, queued work and file downloads. Compare the rollback interval with the original Gmail Sent folder and resolve any missing delivery evidence before clearing that marker and re-enabling external providers. Uncertain deliveries retain their reconciliation hold. If a restore fails after writing volumes, leave the source backup intact and use the confirmed erase command on the incomplete destination before retrying.

## Erasure

Disconnect the mailbox while the sandbox workspace is running so the app can attempt to revoke the Google grant. Check the Google account’s connected apps if revocation cannot complete. Stop the workspace, then run the destructive command only for the installation you intend to erase.

```sh
npm run local:erase -- --confirm=ERASE-LOCAL-WORKSPACE
```

Erasure removes the local containers, both workspace volumes and generated service credentials. A pending marker blocks startup if erasure fails partway. Rerun the command to finish. Remove retained backups and optional provider configuration separately. Remove the `ojt-job-hunter-gmail-<reference>` entries from Keychain or Secret Service when they are no longer needed. Gmail messages and Google account data remain in the mailbox.

## Acceptance

Run the local acceptance suite only against a fresh disposable fixture workspace. It changes settings, uploads documents, creates a rule, and records simulated applications. Install Playwright Chromium first with `npx playwright-core install chromium`.

```sh
OJT_LOCAL_TEST_ORIGIN=http://127.0.0.1:3000 OJT_LOCAL_TEST_DATABASE=1 \
  node --test --test-concurrency=1 scripts/local-acceptance.test.mjs
```

The same suite can host an isolated fixture with `OJT_LOCAL_FIXTURE_DB`, `OJT_FIXTURE_PG_PORT`, `OJT_FIXTURE_REDIS_PORT` and `OJT_FIXTURE_CLAM_CONTAINER`. Use a fresh migrated `qa_` database with the scoped test logins, a disposable Redis instance, and a ready network-isolated ClamAV container named with the `ojt-qa-` prefix. This harness serves the built client and runs the API and normal job handlers against those services. Private file operations use a test Storage actor that checks each database grant. Gmail and provider reads use bundled fixtures. The harness requires no workspace credentials.

### Regression run

On 15 December 2026 in Manila, **132 tests passed, none failed and one was skipped**. The run covered five configuration tests, 41 server tests, 67 worker tests, 16 client tests and three local acceptance tests. The hosted Supabase sign-in test requires a separate account environment and was skipped. Combined Node coverage reached 7,020 of 8,261 compiled lines (85.0%) across the shared domain, server and worker. This excludes client code.

- Ran `npm test` and `npm test --workspace client`. Ran `node --test --test-concurrency=1 --test-timeout=150000 --experimental-test-coverage` separately for each server and worker test file and `scripts/local-acceptance.test.mjs` with isolated fixture settings. Used installed Chrome for confined tests with `OJT_DISCOVERY_BROWSER_PATH` unset. The default browser reached the portal queue with a 100% match. An invalid override stopped the launch. Visible review saved the answer and cancellation ended the session without submission.
- Applied 47 migrations on disposable PostgreSQL, exercised ten SQL suites at their applicable schema versions and verified forced row-level security on all 25 application tables. Used Redis, network-isolated ClamAV and a grant-checking Storage substitute. All ten OJT document categories, stale approval rejection, a single simulated send, reply processing, portal confirmation and both export formats passed.
- Checked 19 views at 390 and 1,440 pixels. Synthetic Freelancer and Facebook leads retained edited drafts, recorded actions, follow-up times and outcomes. No personal accounts, live messages, real submissions, backup, restore or erasure were exercised. See the [separate public board check](#matching-check).
- Built the server, worker and client with `npm run build --workspace <workspace>`, including the shared domain and local client settings. Ran `npm run typecheck --workspace server` and `./node_modules/.bin/tsc --noEmit -p <workspace>` for the other three workspaces. All passed. No workspace defines a lint script.

The [dashboard benchmark](../worker/test/dashboard-acceptance.test.mjs) measured 71.9 ms p95 for 80 reads and 75.5 ms p95 from receipt to digest for 20 synthetic deliveries with the worker run before polling. A separate 15-minute run repeated the [reference workload](#reference-run) against 10,000 applications. Tracker, drawer and edit p95 were 418.2 ms, 376.0 ms and 489.3 ms respectively. The slowest of three exports per format took 120.4 ms for CSV and 357.3 ms for XLSX.

### Discovery acceptance measurements

On 15 December 2026 in Manila, the disposable PostgreSQL and Redis run served the first dashboard page over 10,000 applications and 10,000 leads in **186.7 ms p95** across 80 loopback reads, four at a time. After each of 20 synthetic intake commits, the fixture ran the evaluation worker and read the digest in **154.8 ms p95**. That measurement excludes the worker's idle interval, the dashboard's polling interval and provider delivery time. The browser separately confirmed a refresh within 46 seconds while the dashboard stayed open. [Benchmark](../worker/test/dashboard-acceptance.test.mjs)

### Reference run

The reference PC was an Apple M5 with 16 GB RAM. Docker Desktop had 10 CPUs and approximately 8 GB RAM. The loopback HTTP test ran for 15 minutes after warm-up over 10,000 synthetic applications. Each burst ran 25 simultaneous tracker reads, 25 simultaneous drawer reads, and one status edit, with bursts 20 seconds apart.

| Operation | Samples | Observed p95 | Release target |
| --- | ---: | ---: | ---: |
| Tracker page | 1,125 | 321 ms | 500 ms |
| Drawer first page | 1,125 | 28 ms | 1,000 ms |
| Status edit | 45 | 6 ms | 750 ms |

Each of three 10,000-row CSV and XLSX exports completed within 368 ms on the local fixture. The integration tests verified rejection at 10,001 rows and that the client discards an incomplete transfer. This run used synthetic and mocked providers.

An existing hosted database is never read by the launcher. Import requires selecting a single profile and preserving its UUID, private object paths and dispatch evidence. The launcher rejects an existing profile database without a selected singleton.

### Selected job in Chrome

For a discovery letter, reload the unpacked extension, link **AI job search** as below and keep that tab open. Clear any manual selection. Choose one job in **Prepared letters**, review the text and check **Allow the linked Chrome extension**. Choose **Open original job** and select **Get approved letter** in the popup. This avoids transferring the posting back for a second analysis. The extension checks the current local letter each time you retrieve, copy or fill it. Changing the selection or unchecking the box revokes further retrieval. The link and release each last up to ten minutes. File uploads and final submission remain manual.

Use this optional assistant for **one public posting at a time** when you have permission to share its contents. The local workspace must be running with ChatGPT enabled. You need an active, ready CV for analysis. No new environment variables, board credentials or Gmail setup are required.

1. Open `chrome://extensions` in Chrome. Turn on **Developer mode**, choose **Load unpacked**, and select the [job-assistant folder](../extensions/job-assistant) containing `manifest.json`. Pin **Job Hunter · Selected job**. Use **Reload** on this extension after updating its files.
2. Open [AI job search](http://127.0.0.1:3000/job-search) on your configured local port, connect ChatGPT and keep that tab open. Click the extension and **Link this workspace for 10 minutes**. Relink after a page reload or expiry.
3. From [Job sources](http://127.0.0.1:3000/sources?module=jobs) in another tab, choose **Open public search**. Open an individual LinkedIn `/jobs/view/…` or JobStreet PH `/job/…` posting. A list of search results or a login or challenge screen cannot be used.
4. Click the extension and **Send public posting to workspace**. Return to AI job search. Check the extracted posting, select CV excerpts and approve sharing for one analysis. Choose **Analyze selected job**. If the layout is unsupported or the posting is closed, stop and use the portal yourself.
5. Review the assessment and letter. Choose **Allow the linked extension** if you want it on the posting tab. On the same job click **Get approved letter**. **Copy letter** is the usual option. **Fill empty cover letter field** requires a single empty cover letter textarea on a form explicitly marked with autosave off and no other controls. No live form has been verified. Once inserted, the page can read that text.
6. Handle uploads, questions, declarations and submission yourself. **Clear selected posting** before switching jobs. Use **Disconnect workspace** to remove the link. The local selection expires after ten minutes and disappears on reload. Clear the clipboard separately if you copied the letter.

If the popup says the posting is still loading, wait for the title, employer and description and click again. If it asks you to expand the description, use the posting's **Show more** control before retrying. If the popup reports an expired workspace link, return to **AI job search** and relink. Persistent missing-field or unsupported-layout messages can be reported without sharing the job's raw HTML. If the description exceeds the size limit, use the posting directly in Chrome. Reload the extension at `chrome://extensions` after updating its files. These extension changes can be loaded without restarting the local services.

This assistant neither resumes suspended sources nor records an application. Scheduled scans have a separate window. Choose **Automation Center → Visible on this Mac** to see the next permitted scan. The window uses the approved public search and up to eight job descriptions with scripts disabled. It cannot see your tabs.

For an isolated popup test, run `OJT_EXTENSION_FIXTURE=1 node --test client/test/job-extension.test.mjs` with Playwright's matching Chromium installed. The test loads the unpacked folder into a disposable test profile and intercepts both example tabs.

## Overnight Agent

1. Start the updated local app using the [standard launcher](#startup-and-troubleshooting). The startup migration adds run history without resetting saved workspace data or Docker volumes. Keep the Mac awake and the launcher running. Keep Gmail in fixture mode for verification.
2. In **Sources**, enable the already approved methods you want to use. Enable and verify the specific Apple Mail rules first if you want new LinkedIn or JobStreet alerts. The public category is the currently implemented live Freelancer reader. Its newsletter parser has fixture coverage only. A disabled or suspended reader needs its own source review before it can be used.
3. Open [Overnight Agent](http://127.0.0.1:3000/job-search?mode=overnight). Select an active CV and matching rule. Choose the platforms, duration, check interval and minimum. Connect ChatGPT and explicitly select résumé excerpts if you want AI prioritization and assessment. Select preparation to produce reviewable letters and freelance suggestions from verified matches.
4. Choose **Start Overnight Agent**. The first cycle checks local results immediately. The existing workers follow their own source schedules. You may close the dashboard tab. If the API restarts or ChatGPT disconnects, local reports can continue and you can authorize AI again using the same evidence.
5. Open **Morning report** and **Run opportunities**. Check availability, original links and source failures first. Open verified letters or freelance suggestions for review. The run never sends any submissions. **Stop run** ends that run. Pause independent source scans through **Automation Center**.

The [overnight plan and limitations](OVERNIGHT_AGENT.md) describe the intended live acceptance run.

### Direct source rate limits

In **Job Sources**, **Partial · rate limited** means the scanner saved the usable portion and stopped on HTTP 429. Check the saved count and **Next check**. **Show run history** records the corresponding `Next eligible check`. The source waits for the provider's delay or a longer local cooldown. Keep the existing source setting while it waits. A check can still produce zero matches. Job alert intake runs independently.
