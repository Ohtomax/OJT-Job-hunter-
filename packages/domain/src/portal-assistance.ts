export const portalFixture = {
  adapter: "rendered_job_fixture",
  url: "https://rendered.example.test/jobs/frontend",
  formVersion: "frontend-v1",
  field: "development-tools",
  question: "Which development tools have you used?",
  options: ["React and TypeScript", "React", "TypeScript"],
} as const;

export function availablePortalAnswer(answers: readonly { question: string; answer: string | null }[]) {
  const [entry] = answers;
  if (answers.length !== 1 || entry.question !== portalFixture.question) return undefined;
  return portalFixture.options.find(value => value === entry.answer);
}
