# Chrome extension job extraction

## Audit

The reported LinkedIn posting opens at an individual `/jobs/view/` URL. The expanded description is visible and the extension shows its LinkedIn job controls. Clicking **Send public posting to workspace** still produces “Could not verify a single open job description on this page.”

The popup recognizes the URL and checks the page before reading it. In [`selectedTab`](../extensions/job-assistant/tab.mjs), each field lookup requires exactly one visible selector match. A missing title or employer, multiple matches, an inaccessible description container, a description outside the length limits or a closure marker can all surface as the same error. In [`popup.js`](../extensions/job-assistant/popup.js), this error exits the action before the posting reaches the local workspace.

An isolated Chromium run reproduced the same message in five sample layouts covering a duplicate heading, nested description matches, an unrecognized employer element, an unrecognized description section and a description above 12,000 characters. Standard LinkedIn and JobStreet PH samples passed. Five existing browser tests also passed, including the unpacked popup, the local review panel, the consented AI fixture and exact-job letter release. The real posting's failing field is still unconfirmed. These checks establish the extension's failure modes and baseline behavior.

## Proposed behavior

- Keep the [approved extension contract](SPECIFICATION.md#approved-chrome-extension) and [selected-job workflow](SYSTEM_FLOW.md#one-selected-job). Require a supported individual URL, check its canonical identity and bind actions to the current tab and document. Keep the ten-minute link and the existing transfer and analysis payloads.
- Use separate platform selectors and scope extraction to a supported detail view. For alternative layouts, use bounded title, employer and description structures associated with the selected posting. An **About the job** heading may identify a description only inside a supported posting container. Ignore recommendations and ads. Read only visible posting fields.
- Resolve identical sticky header values within the same verified posting and prefer the appropriate nested description when both matches represent the same section. Reject conflicting identity, title, employer or description evidence. Treat an absent location as unknown. Check employment type and workplace arrangement when present as part of the visible description. Dedicated fields would require a separately approved contract change.
- Handle delayed rendering with an actionable loading message and a new explicit click. For visibly collapsed descriptions, ask the user to expand the description and retry. Preserve the 30–12,000 character description limit and report overlong descriptions without silently dropping requirements.
- Show fixed messages for missing title, employer or description, conflicting data, unsupported layouts, closed postings, access barriers, workspace disconnect and workspace link expiry. Keep the existing redaction. Exclude page markup, profile data, messages, credentials and form values.
- Keep analysis opt-in with selected CV excerpts. Preserve approval, expiry and revocation for the letter and keep the exact-posting and empty non-autosaving field checks. Uploads and submissions remain manual.

## Implementation and verification

1. Add failing Chromium regressions for duplicate and nested matches and alternate field layouts using synthetic posts. Add fixtures for missing, conflicting, delayed, collapsed and overlong fields. Cover both supported boards and confirm the precise live failing field only if the existing permitted page can be verified directly.
2. Update the extension's reader and popup. Keep all three existing permissions and the same workspace and server validation. Update the extension section of the runbook and applicable specifications.
3. Run the real unpacked extension in an isolated browser. Verify the transfer, workspace preview, CV-sharing consent, synthetic assessment, letter release, copy and supported fill. Verify both platforms independently, including tracked URLs, withheld and revoked approval, expiry, wrong jobs and blocked, closed or results pages. Exercise the prepared-letter flow too.
4. Run the relevant server and client checks, type checks and builds, plus lint where configured. Review the diff and record synthetic results and any real compatibility findings separately in [TASKS](TASKS.md). List any live checks still pending. Provide reload and retest steps for the unpacked extension.

## Acceptance

- The normal workflow imports the selected visible posting on the supported fixture layouts for LinkedIn and JobStreet PH and displays its correct title, employer and description in **AI job search**.
- Identical duplicates and safe nesting import once. Conflicting jobs, closed or restricted pages and unrelated content cannot enter the workspace. Loading, incomplete, oversized and unsupported cases yield a useful, specific message.
- The consented assessment and exact-job letter handoff still pass end to end using synthetic AI responses. The extension retains its existing permissions and sends no application.
- Real compatibility is reported only for a directly verified posting. The reported LinkedIn incident remains open until verified on the real page.

The owner approved implementation under `AGENTS.md`.

## Verification

The new regression cases failed against the original extension. The updated version passed 50 selected checks with zero skips, including the unpacked extension on both simulated boards, a posting with no location, the synthetic AI assessment, letter approval and withdrawal, copy, supported fill, and portal guardrails. All 56 migrations ran in disposable PostgreSQL. Type checks and production builds passed. The workspaces have no configured lint script.

The tested extension files are ready to reload. Real LinkedIn and JobStreet PH extraction still needs a check in the user's browser. The reported LinkedIn posting was unavailable to the browser inspection tool and the local app did not respond on port 3000 during verification.
