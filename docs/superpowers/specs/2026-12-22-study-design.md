# AI Study Assistant

Approved December 22, 2026. A learner can enter any academic or technical topic in a local workspace, read AI notes with examples, take a mixed quiz, review feedback, track progress and practice mistakes. No automatic recommendations from applications or changes to discovery, email or browser access.

## Approaches

The owner selected a standalone page using the existing ChatGPT connection and local database. This supports studying before setting up a CV and revisiting lessons while disconnected. Coupling generation to job matching would require additional consent and exclude unrelated topics. Browser-only storage would lose progress on browser resets.

## User flow and acceptance

- Open /study in Workspace. Enter a 1–200 character topic. Choose Beginner, Intermediate or Advanced, English or Filipino and 5 or 10 questions. Default to Intermediate, English and 10. Offer notes, examples, quiz and explanation switches with at least notes or quiz selected.
- Generating explicitly shares the topic and lesson settings with ChatGPT. Show connection and usage failures. Keep existing materials available. Never send workspace records or quiz attempts. One bounded generation produces plain-text sections, practical examples (code when appropriate), unique four-choice and true/false questions, an answer key and explanations. Reject malformed material before saving. Render code as inert text.
- Save complete lessons automatically. A paginated library shows topic, difficulty, attempt count, latest full score and topics needing practice. Review saved notes and quiz results without ChatGPT. No automatic retries or live sends.
- Grade all answers together on the server. Withhold the answer key until submission. Show each response alongside the correct answer and optional explanation. Retake the full quiz or just missed questions. Practice scores stay distinct from full scores. Persist attempt history and show which concepts to revisit. Repeated submission of one attempt counts once.
- Apply existing API admission, owner transactions, forced row-level security and local backup boundaries. No new runtime dependencies.
