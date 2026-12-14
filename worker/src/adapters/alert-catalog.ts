import { registerSources } from "./source-registry.js";

const channels = [
  { id: "linkedin_alert_fixture", module: "jobs", platform: "linkedin", label: "LinkedIn job alert example", prefix: "/jobs" },
  { id: "jobstreet_alert_fixture", module: "jobs", platform: "jobstreet", label: "JobStreet job alert example", prefix: "/job" },
  { id: "freelancer_alert_fixture", module: "freelancer", platform: "freelancer", label: "Freelancer newsletter example", prefix: "/projects" },
  { id: "facebook_alert_fixture", module: "facebook", platform: "facebook", label: "Facebook group alert example",
    prefix: "/groups/10001/posts", group: "10001" },
] as const;

export function alertSources() {
  return registerSources(channels.map(channel => ({
    id: channel.id, module: channel.module, platform: channel.platform, name: channel.label,
    scope: "Synthetic local delivery", simulated: true, method: "alert",
    parser_version: `${channel.platform}_alert_v1`, territory: "PH",
    permission_reference: "Bundled local fixture",
    reviewed_at: "2026-12-15T00:00:00+08:00", retention_days: 7,
    permitted_fields: ["identity", "title", "description", "link", "dates", "location", "budget", "contact_instructions"],
    targets: [], links: [{ origin: `https://${channel.platform}.example.test`, path_prefix: channel.prefix }],
    alert_channel: {
      rule: channel.id, sender: `alerts@${channel.platform}.example.test`, template: `${channel.platform}_alert_v1`,
      ...("group" in channel && { group: channel.group }),
    },
  })), () => undefined);
}
