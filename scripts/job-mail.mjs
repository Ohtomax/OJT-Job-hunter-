import { deliverJobMail } from "../worker/dist/adapters/job-mail.js";

const [directory, port, rule] = process.argv.slice(2);
try {
  if (!await deliverJobMail(directory, Number(port), rule, process.stdin)) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
