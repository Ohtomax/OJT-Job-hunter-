import type { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { ChatgptPlan } from "../../integrations/chatgpt-plan.js";
import { grade, instructions, readMaterial, studyRequest, type Material } from "./material.js";

const attempt = z.strictObject({
  id: z.uuid(), practiceFrom: z.uuid().optional(), answers: z.array(z.int().min(0).max(3)).min(1).max(10),
});
const pageSize = 12;
const paging = z.strictObject({ page: z.coerce.number().int().min(1).max(100000).default(1) });
type Attempt = {
  id: string; practice_from: string | null; indices: number[]; answers: number[]; created_at: Date; correct: number;
};
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(422, "invalid_study_request", "Check the topic, settings and answers.");
  return result.data;
}

async function lesson(db: PoolClient, id: string) {
  const { rows } = await db.query<{ settings: object; material: Material }>(
    "select settings,material from app.study_lessons where user_id=app.current_workspace() and id=$1", [id]);
  if (!rows[0]) throw new HttpError(404, "lesson_missing", "This lesson could not be found.");
  return rows[0];
}

async function previous(db: PoolClient, lessonId: string, id: string) {
  const { rows } = await db.query<Attempt>(
    "select * from app.study_attempts where user_id=app.current_workspace() and lesson_id=$1 and id=$2", [lessonId,id]);
  if (!rows[0]) throw new HttpError(404, "attempt_missing", "This attempt could not be found.");
  return rows[0];
}

function summary(row: Attempt) {
  return { id: row.id, practice: !!row.practice_from, correct: row.correct, total: row.answers.length, date: row.created_at };
}

function result(row: Attempt, questions: Material["questions"]) {
  return { ...summary(row), ...grade(questions, row.indices, row.answers),
    review: row.indices.map((index, i) => ({
      index, selected: row.answers[i], answer: questions[index].answer, explanation: questions[index].explanation,
    })) };
}

export function mountStudy(router: Router, pool: Pick<Pool, "connect">, plan?: ChatgptPlan) {
  const transaction = createCandidateTransaction(pool);
  router.post("/study", async (request, response) => {
    const owner = response.locals.candidate;
    const { consent, ...settings } = parse(studyRequest, request.body);
    if (!plan?.connected(owner.userId)) throw new HttpError(409, "chatgpt_disconnected", "Connect ChatGPT to generate a lesson.");
    const material = readMaterial(await plan.generate(owner.userId, instructions, settings), settings);
    if (!plan.connected(owner.userId)) throw new HttpError(409, "chatgpt_disconnected", "ChatGPT disconnected during generation.");
    const saved = await transaction(owner, db => db.query(
      "insert into app.study_lessons(user_id,settings,material) values(app.current_workspace(),$1,$2) returning id",
      [settings, material]));
    response.status(201).json(saved.rows[0]);
  });

  router.get("/study", async (request, response) => {
    const { page } = parse(paging, request.query);
    const { rows } = await transaction(response.locals.candidate, db => db.query(`
      select l.id,l.settings,l.created_at as date,
        (select count(*)::int from app.study_attempts a where a.user_id=l.user_id and a.lesson_id=l.id) as attempts,
        (select round(100.0*a.correct/cardinality(a.answers))::int from app.study_attempts a
          where a.user_id=l.user_id and a.lesson_id=l.id and a.practice_from is null
          order by a.created_at desc,a.id limit 1) as "fullScore"
      from app.study_lessons l where user_id=app.current_workspace()
      order by created_at desc,id limit $1 offset $2`, [pageSize+1,(page-1)*pageSize]));
    response.json({ items: rows.slice(0,pageSize), more: rows.length > pageSize });
  });

  router.get("/study/:id", async (request, response) => {
    const id = parse(z.uuid(), request.params.id);
    response.json(await transaction(response.locals.candidate, async db => {
      const { settings, material: {sections,questions} } = await lesson(db,id);
      const { rows } = await db.query<Attempt>(`select * from app.study_attempts
        where user_id=app.current_workspace() and lesson_id=$1 order by created_at desc,id limit 20`, [id]);
      return { id,settings,sections,questions:questions.map(({concept,prompt,choices}) => ({concept,prompt,choices})),
        history: rows.map(summary), latest: rows.length ? result(rows[0],questions) : null };
    }));
  });

  router.post("/study/:id/attempts", async (request, response) => {
    const lessonId = parse(z.uuid(), request.params.id);
    const { id, practiceFrom, answers } = parse(attempt, request.body);
    response.json(await transaction(response.locals.candidate, async db => {
      const { material: {questions} } = await lesson(db,lessonId);
      let indices = questions.map((_, i) => i);
      if (practiceFrom) {
        const prior = await previous(db,lessonId,practiceFrom);
        indices = grade(questions,prior.indices,prior.answers).missed;
      }
      const { correct } = grade(questions,indices,answers);
      const { rows } = await db.query<Attempt>(`insert into app.study_attempts
        (user_id,lesson_id,id,practice_from,indices,answers,correct)
        values(app.current_workspace(),$1,$2,$3,$4,$5,$6) on conflict do nothing returning *`,
      [lessonId,id,practiceFrom,indices,answers,correct]);
      const saved = rows[0] ?? await previous(db,lessonId,id);
      if (saved.practice_from !== (practiceFrom ?? null) || saved.answers.join() !== answers.join()) {
        throw new HttpError(409, "attempt_changed", "This attempt is already graded. Reopen the lesson to see your score.");
      }
      return result(saved,questions);
    }));
  });
}
