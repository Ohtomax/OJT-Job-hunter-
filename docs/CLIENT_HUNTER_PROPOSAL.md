# Freelancer Hunter and Facebook Client Hunter

Both modules use the [local workspace](../client/src/app/workspace.tsx) and [automatic intake](AUTOMATION_ENGINE.md#notification-handoff). Their preferences and tracking are independent of each other and of the Job Hunter CV, rules and Gmail connection. The bundled notification channels are synthetic. The [local page scanners](LOCAL_WORKSPACE.md#freelance-page-setup) run independently of mail. [Per-source readiness](LOCAL_WORKSPACE.md#notification-delivery)

## User experience

After one-time setup, the user sees new opportunities and drafts without browsing groups, selecting posts or copying listing links into the app. Each recommendation shows why it qualified, where it came from and which details remain unknown. An incomplete delivery changes the source report. It does not produce a fabricated opportunity.

| Module | Views | Action left to the user |
| --- | --- | --- |
| Freelancer Hunter | **Recommended Projects** lists matching jobs with budgets. **Bid Proposals** shows editable drafts. **Bidding Tracker** records submitted bids and outcomes. | Open the verified project link, submit the bid on Freelancer and record the result. |
| Facebook Client Hunter | **Group Sources** shows coverage by group. **Potential Clients** lists buyer requests. **Message Drafts** offers contact-appropriate wording. **Client Tracker** records contact and follow-up dates. | Check the original request and group rules, send a permitted response personally and record the result. |

## Freelancer.com project discovery

With written permission, enable the [web development category](https://www.freelancer.com/jobs/web-development/) for scheduled first-page scans. Identify projects by an explicit ID when available and otherwise by their canonical URL. Never use average bids as buyer budgets.

For notification intake, start with [skill-matched newsletters](https://www.freelancer.com/support/freelancer/Project/how-to-find-projects). [Saved search alerts](https://www.freelancer.com/support/freelancer/project/saving-my-project-searches) may appear in the site's notification bell. Do not assume these are emailed. Direct automated site and API access require separate review under [section 33](https://www.freelancer.com/about/terms) and the [API terms](https://www.freelancer.com/about/apiterms). The authorized local category scan is separate from newsletter handling. There is no API access.

On 15 December 2026, Freelancer's help pages documented separate email newsletters and saved alerts in the site. The bundled channel verifies only a synthetic newsletter delivery. Live newsletter coverage is unverified until a permitted scoped rule delivers an actual newsletter with usable project details. The app uses no notification-bell polling. [Newsletter documentation](https://www.freelancer.com/support/project/how-to-find-projects) · [Saved searches](https://www.freelancer.com/support/freelancer/project/saving-my-project-searches)

Split digests into individual projects. Exclude contests, seller profiles and known expired or withdrawn offers. Require a stable project identity, direct HTTPS project link, title and useful brief. Strip tracking parameters offline and reject links that require a redirect to identify the project. Preserve the billing basis, original currency, published date, skills and deadline only when stated. Mark availability as unknown when it cannot be confirmed from the evidence.

Use [Build a Business Website, project 40865906](https://www.freelancer.com/projects/web-design/build-business-website-40865906) as a historical example. A synthetic alert describing a responsive business website at INR 750–1,250 per hour should pass an hourly INR 1,000 minimum filter because the range overlaps. It must fail a fixed-price or PHP filter. The reference makes no claim about current availability.

## Facebook group requests

Check group rules, permitted use, local receipt and actual preview quality for each source. A group with no usable previews stays unverified or limited. A single generic message cannot trigger an automated visit. Only a separately authorized public group root can be checked on schedule. Never browse in response to a notification, collect member lists, read private conversations or automate personal Messenger. See [Meta's collection policy](https://about.fb.com/news/2021/04/how-we-combat-scraping/) and [Messenger rules](https://developers.facebook.com/docs/messenger-platform/send-messages/).

The fixture binds its notification format and direct post links to one synthetic group ID. It distinguishes generic messages, usable previews and links from another group. Each local group registration starts disabled. No live group has been verified in this release.

Require an attributable group, stable post reference, safe direct link and enough text to identify what the buyer wants. Retain the minimum useful excerpt. Do not collect a contact directory. A buyer's stated instructions control draft eligibility. A public-comment-only request allows a public reply draft. A no-DM request forbids a private pitch. When contact preferences conflict, leave the draft blank and flag review.

| Synthetic input | Expected decision |
| --- | --- |
| “LF gagawa ng booking website para sa clinic, ₱15k–25k. PM portfolio.” | Website buyer, PHP 15,000–25,000. Draft a short question about booking needs. Do not invent portfolio links. |
| “Need a developer to redesign our restaurant website. Comment only.” | Website buyer. Prepare a public reply only. |
| “Gumagawa ako ng affordable websites. PM for rates.” | Seller promotion. Exclude. |
| “Hiring a full-time designer. Send your résumé.” | Employment request. Exclude from the client pipeline and never forward to application dispatch. |
| “Someone posted in your group.” | Insufficient evidence. Increment the incomplete count. |
| “May marerecommend ba kayong developer?” | Ambiguous scope. Hold for review only if an attributable request and safe link exist. No draft. |

## Preferences and ranking

Keep independent versioned preferences per module. Start with website builds, landing pages, redesigns, online stores and booking systems. Include English, Filipino and Taglish variants. An empty list imposes no additional restriction. Buyer intent and a website deliverable remain required for recommendations.

1. **Match the request.** Require explicit buyer intent and a website deliverable for a recommendation. Use normalized whole phrases. Match any `include` phrase, veto any `exclude` phrase and require every configured `skills` entry. Allow up to 50 distinct phrases per list, 1–120 trimmed characters each. Reject conflicting filters. Preserve the supporting text. Ambiguous requests with an attributable link can enter review without counting as matches.
2. **Apply constraints.** Optional `max_age_days` is an integer from 1 to 365, measured from publication at evaluation time. Each of up to 20 `budgets` entries has a unique ISO currency and basis (`hourly` or `fixed`) with at least one nonnegative decimal bound, `min` or `max`. Reject inverted ranges. A matching currency, basis and inclusive range overlap satisfy one budget entry. A single amount is a point range. Missing evidence fails the corresponding active filter. Never convert currencies, assume that “$” is USD or infer a fixed fee from an hourly rate.
3. **Rank explainably.** Give a qualifying request one point each for a stated budget, explicit deadline, named deliverable detail beyond the matched website term and explicit response instructions. Show these reasons, then sort by points descending, first match descending and UUID descending. A score measures detail, never probability of winning. Exclude known closed or expired entries from active recommendations.
4. **Draft locally.** Build a short editable proposal or greeting from the stated need and one useful scope question. Use local templates when no local model is available. Validate any model-proposed facts against the excerpt. No invented work history, portfolio, price, availability, delivery promise or personal details. No raw alert goes to a remote model. Mark user edits as user-authored.
5. **Handle updates.** Re-evaluate retained active requests after a preference change. Suppress ineligible recommendations. Keep first match time and user decisions. A material change invalidates an old generated draft. Preserve edited text for comparison and flag it for review. Never issue a duplicate new-match card.

### Optional ChatGPT analysis for public pages

After [explicit consent](SPECIFICATION.md#chatgpt-plus-opportunity-analysis--17-december-2026), the API can analyze eligible public page matches and offer a separate suggestion. The shared skill labels do not change the all-required filter. A strong fit requires at least one approved skill mentioned in the excerpt. Order by strong, possible, unassessed and weak, then by the existing points, time and UUID. Apply that order to pagination as well. Keep the original draft until the owner explicitly applies and saves a suggestion. Never transmit a raw notification or an existing draft.

## Tracking and privacy

| Current state | Permitted next states |
| --- | --- |
| `new` | `saved`, `dismissed`, `do_not_contact`, or the module's recorded action |
| `saved` | `dismissed`, `do_not_contact`, or the module's recorded action |
| `bid_submitted` for Freelancer or `contacted` for Facebook | `replied`, `won`, `lost`, `do_not_contact` |
| `replied` | `won`, `lost`, `do_not_contact` |
| `dismissed`, `do_not_contact`, `won`, `lost` | Terminal for automatic processing. Replays preserve the decision. |

The candidate alone records an action. The server timestamps the first such transition. A link click, generated draft or copy action never counts as contact. Follow-up reminders are optional and local to the dashboard after a recorded action. Clear them on terminal states. Limit a draft to 4,000 characters. Disable drafts and reminders for blocked requests. No automatic messages, bids, email, follow-ups or OJT attachments.

Merge exact platform identities. Flag similar text across distinct posts for review. Honor a do-not-contact decision for that stable request even after re-delivery. Do not infer that two people are the same across groups. Deletion erases the record and its draft. Explain before deletion that removing the last suppression record can allow a future distinct delivery to surface again. See [retention and identity](DATA_SCHEMA.md#discovery-data) and the [review API](SPECIFICATION.md#discovery-api).
