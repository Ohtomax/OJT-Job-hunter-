// Normalize only explicit statements in already permitted public fields. A
// remote team or a remote interview does not establish where the job is done.
export function jobWorkMode(labels: string, description: string) {
  const text = (labels + "\n" + description).normalize("NFKC");
  if (/\b(?:no|not|without|excluding)\s+(?:(?:a|fully)\s+)?(?:remote|hybrid|on[ -]?site|wfh|work[ -]from[ -]home)\b|\b(?:remote|hybrid|on[ -]?site|wfh|work[ -]from[ -]home) (?:work )?(?:is )?not\b/i.test(text)) return null;
  const remote = /\bremote\b/i.test(labels) || /\b(?:wfh|work[ -]from[ -]home|fully remote|100% remote|work remotely|remote (?:work|role|position|job|in|from)|(?:location|arrangement|setup|mode)\s*:\s*remote)\b/i.test(text)
    || /(?:^|[\n.!?])\s*remote\s*(?:[,.!?\n]|$)/i.test(description);
  const onsite = /\bon[ -]?site\b/i.test(text);
  const hybrid = /\bhybrid\b/i.test(text);
  if (Number(remote) + Number(onsite) + Number(hybrid) !== 1) return null;
  return remote ? "remote" : onsite ? "onsite" : "hybrid";
}
