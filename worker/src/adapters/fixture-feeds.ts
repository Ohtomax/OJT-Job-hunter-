import type { DiscoveryAdapter } from "./discovery-feed.js";

function fixture(platform: "linkedin" | "jobstreet", requiresDocument: boolean): DiscoveryAdapter {
  const direct = {
    listing_id: `${platform}-email`, company: "Fixture Labs", title: "Software Engineer Intern",
    listing_url: `https://jobs.example.test/${platform}/email`,
    description: "Build internal tools.\nRequired skills: TypeScript, PostgreSQL"
      + (requiresDocument ? "\nAttach your endorsement letter." : ""), location: "Manila",
    work_mode: "hybrid", recruiter_email: "hiring@example.test",
    recipient_excerpt: "Email your CV to hiring@example.test.",
    subject_template: "INTERN - [Full Name]", subject_excerpt: "Use subject INTERN - [Full Name].",
    cover_letter_required: true, letter_format: "pdf", letter_excerpt: "Attach a PDF cover letter.",
    availability: "open",
  };
  const portal = {
    listing_id: `${platform}-portal`, company: "Fixture Studio", title: "Full-Stack Developer",
    listing_url: `https://jobs.example.test/${platform}/portal`, listing_is_apply_page: true,
    description: "Develop and test interfaces.\nRequired skills: React, TypeScript", work_mode: "remote", location: "Philippines",
    questions: [{ question: "Share a portfolio link.", excerpt: "Include a portfolio link with your application." }],
    availability: "open",
  };
  return {
    id: `fixture_${platform}`, platform,
    async fetchPage(_filters, cursor) {
      return cursor === null ? { listings: [direct], nextCursor: "portal-page" }
        : { listings: [portal], nextCursor: null };
    },
  };
}

export function createFixtureFeeds(requiresDocument = false): DiscoveryAdapter[] {
  return [fixture("linkedin", requiresDocument), fixture("jobstreet", requiresDocument)];
}
