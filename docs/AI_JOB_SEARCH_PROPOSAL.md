# AI web search and applications for Job Hunter

**17 December 2026 · Approved for implementation**

## What the owner would see

Describe the work once, review the interpreted search and start a run. For example, “Find remote contract web development work open to applicants in the Philippines. Skip internships and permanent roles.” This example leaves saved preferences unchanged. Show which searches ran, the posting link, match evidence, gaps, next step and application outcome. The owner does not need to provide individual vacancy links.

Keep existing freelance discovery independent. Never convert a Facebook request or a Freelancer project into a job application. Leave full-time roles, OJT and real delivery off unless separately enabled by the owner. This proposal does not activate any source or send anything.

## Approved changes to current behavior

The [current workflow](SYSTEM_FLOW.md#3-discover-match-and-tailor) checks configured employer boards and feeds. The starter catalog includes Coins.ph, Career Team Enterprises and Lingaro Group. LinkedIn and JobStreet examples use simulated data. The existing ChatGPT connection matches excerpts for an individually confirmed letter. The new behavior adds scheduled web search, automatic analysis and cover letter generation under bounded, per-run consent. It keeps the existing matching rules, review requirements, delivery controls and confirmed application history.

### 1. Turn a brief into a search

- In Job Hunter, let the owner select a rule, describe desired work and select which skills and résumé excerpts can be shared. Show the interpreted titles and synonyms, engagement type, must-have terms, exclusions, geographic eligibility and work arrangement before starting. Preserve existing rules and the 70% default. Offer 80% as a suggested threshold for a new search only. Only accepted alternatives can affect eligibility. Treat missing required information as unresolved.
- Separate consent for searching and drafting from permission to send an application. Default to review. Allow an immediate search and optional repeat while the local services are running, initially hourly, with caps on searches and analysis requests per run. Show the shared plan usage warning, next check, pause and stop. Expire AI consent on restart, disconnect or exhaustion. Keep other workflows independent.

### 2. Find real vacancies on the web

- First validate the [ChatGPT plan's web search capability](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) for the user's selected model and account. Use the existing local API connection. Search with only approved public job criteria. Never include résumé text, contact details or private identifiers in a web query. Keep model-based résumé analysis separate and disable web tools for it.
- Use [domain-filtered web search and clickable citations](https://developers.openai.com/api/docs/guides/tools-web-search) to discover vacancies across approved public hiring sites, including employers beyond the existing three. Generate queries for equivalent roles and screen results against the original constraints. A completed search needs evidence of an actual search operation. Label unavailable search, missing citations and partial coverage separately from zero results. Keep configured employer board scans visibly distinct.
- Treat citations as leads. Validate HTTPS links, domains and paths, remove tracking data and deduplicate. No arbitrary fetching of model-provided URLs. Verify title, employer, requirements, location eligibility, availability and application instructions using an independently approved source through the existing discovery pipeline. Show a newly discovered employer lacking a verified source as a linked lead awaiting verification. It cannot trigger delivery or count as an application.
- Support LinkedIn and JobStreet via authorized public part-time page scans, licensed feeds or verified alert intake. Label examples and unverified sources clearly. No account browsing, automated Easy Apply, private contact lookup or portal submission. Respect [LinkedIn's policy](https://www.linkedin.com/help/linkedin/answer/a1341543) and [JobStreet's terms](https://ph.jobstreet.com/terms). Alert-only evidence cannot authorize email.

### 3. Explain fit and prepare the application

- Reuse [local qualification and deduplication](SPECIFICATION.md#matching-instructions-and-deduplication). Show the deterministic skill score separately from ChatGPT's assessment of responsibilities, strengths, missing qualifications, experience, location, compensation and dates where stated. Cite requirements and résumé evidence. Unknown facts stay unknown. AI can recommend review but cannot relax a filter or choose a recipient.
- For an eligible match, generate a posting-specific cover letter and email using only the approved excerpts of the pinned résumé and the verified job description. Check factual claims, required wording, attachment instructions and unanswered questions before saving. Preserve manual edits. Changed inputs, failed generation, unsupported claims or missing evidence require review. Never allow an existing auto-send rule to dispatch an AI-managed application before these checks finish.

### 4. Apply and report outcomes

- Use the existing versioned application, attachment and Gmail dispatch path. Only a verified employer instruction expressly inviting applications at a specific address can qualify for direct email. Require explicit Auto-Send selection for the rule, a connected live mailbox, current evidence and all existing rule, profile and document checks. Keep daily caps and exactly-once protections. A manual portal or OJT document review remains mandatory when applicable.
- Show the original link, prepared letter and supported answers for portal-only positions. The owner submits and confirms. Record an application as applied only on confirmed email acceptance or owner-confirmed portal submission. Preserve uncertain delivery and reconciliation without blind retries.
- Add search coverage, reasons for review, verified matches, drafts, confirmed sends and portal actions to the existing dashboard and tracker. Keep unverified leads and simulations outside live totals. Show failures without exposing personal data. New run controls must clearly distinguish stopping search from cancelling queued mail.

## Example decisions for the proposed workflow

The following are test scenarios for a remote contract rule with an 80% threshold. These examples assume no live sending.

| Search result | Expected decision |
| --- | --- |
| Remote web developer, contract, Philippines eligible, four of five required skills supported, employer explicitly accepts applications by email | Show 80% coverage and the missing skill. Prepare the packet. In review mode wait for approval. Simulate automatic delivery only if separately opted in and all other checks pass. |
| Same verified opening found again through an alert | Retain both sources on one record. Never dispatch twice. |
| Remote developer, applicants must reside in another country | Exclude regardless of the skill score. |
| Eligible role requiring the employer's application form | Prepare the letter and supported answers. Show the portal link and wait for confirmation of submission. |
| Search snippet contains a recruiter address without verified application instructions | Hold for verification. Never send the résumé to an address from a snippet. |
| Search access unavailable, or a page could not be verified | Show the limitation with the last successful check. Do not report an empty successful search. |

## Implementation tasks and acceptance gates

The subsequent [approved job notification integration](SPECIFICATION.md#linkedin-and-jobstreet-discovery--17-december-2026) allows the owner to select employer names and job titles from recent eligible notifications for an employer-board search. The notification itself remains insufficient for automatic email.

- [x] **JOB-AI-01** Verify the local service baseline and document the approved changes to the specification, architecture, data schema, flow and task list. Preserve existing workspace storage. Test in isolation if the owner's services remain unavailable.
- [x] **JOB-AI-02** Add the brief, preview, active rule binding, explicit permissions, run limits and search status. Test inaccurate expansion, missing CV, exclusions, pause, restart and disconnection.
- [x] **JOB-AI-03** Add scoped web search, citation validation, deduplication and verified-source handoff. Test out-of-scope URLs, source drift, fabricated results, rate limits and an employer outside the starter list. Verify each live source separately before claiming coverage.
- [x] **JOB-AI-04** Add evidence-based fit analysis, letter generation and safe routing through existing application review, email and portal flows. Test malicious listings, unsupported claims, stale versions, duplicates, daily limits, OJT holds, portal-only roles and uncertain sends.
- [x] **JOB-AI-05** Verify dashboard counts and status on desktop and mobile. Run isolated end-to-end tests, SQL checks, type checks and builds. Audit the diff and documentation for each task. Use simulated delivery only. Record live dependencies and unverified capabilities separately.

No deployment, credential handling, live application or personal-data transfer is authorized by implementation approval. If the ChatGPT connection lacks web search, report that limitation and retain verified board scans. Any additional provider or expansion of source permissions needs separate approval.

### Approved extension for part-time roles

If **Preview search** reports a response interruption, check connectivity and retry manually. For incomplete text or invalid search criteria, try a shorter public brief. A failed preview supersedes the previous preview and cannot start a run. The app keeps the brief available for editing. See [response handling](SPECIFICATION.md#chatgpt-response-handling-for-job-previews).

LinkedIn and JobStreet PH public web developer page scans supply local discovery results with original links. The public reader cannot create applications or drafts. The Part-time engagement option accepts explicit part-time employment or contract evidence. The existing ChatGPT search domain list, evidence selection, request caps and application review still apply. Local scans operate independently of a ChatGPT run.

### Bounded automatic email run

The [approved part-time extension](JOB_AUTO_APPLY_PROPOSAL.md) uses the existing public preview and selected CV evidence. An explicit email run watches the licensed job intake. It skips web queries and alert target sharing. Its stop action revokes queued automatic handoffs before dispatch admission. Existing search-only runs and unsupported portal forms retain their ordinary workflows.

### Approved discovery agent · 18 December 2026

The [approved Phase 2 option](PHASE_2_JOB_ASSISTANT.md) permits local preparation after a verified recommendation. No background extension access, account control or submission rights are granted.

When the optional employer search lacks a completed search or usable citations, or its completed reply has no text, record the issue in hourly history and continue checking eligible local jobs. Count the attempt toward the session limit. The next web search follows the hourly schedule if time remains. Retain the original stop conditions for invalid evidence, provider limits, pause and disconnection.

Under the [Phase 1 scope](PHASE_1_JOB_DISCOVERY.md) the owner may start a separate discovery-only session from AI job search. The agent uses selected evidence and previous search outcomes to choose up to three approved role variants per hour. Keep private evidence out of web queries. Restrict the public search to the provider's existing employer boards. Optionally target current public employer and title pairs from approved PH notifications. Neither a citation nor a planning decision changes board access or verification. Independently assess qualified current board jobs with grounded excerpts. Each hourly round permits at most one planning call and one web search. Per-session assessment limits are separate. Keep letter preparation off by default and submissions unavailable throughout discovery. Require explicit restart after a stop, expired session, connection loss or discovery pause.
