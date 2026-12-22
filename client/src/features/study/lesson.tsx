import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import type { Settings } from "./study-page.tsx";

type Attempt = { id: string; date: string; practice: boolean; correct: number; total: number };
type Result = Attempt & { missed: number[]; review: { index: number; selected: number; answer: number; explanation: string }[] };
type Lesson = {
  id: string; settings: Settings;
  sections: {heading: string; text: string; example: string}[];
  questions: {concept: string; prompt: string; choices: string[]}[];
  history: Attempt[]; latest: Result | null;
};
type Practice = { id: string; indices: number[]; practiceFrom?: string };

function Quiz({ lesson, session, done }: {lesson: Lesson; session: Practice; done: () => void}) {
  const api = useWorkspace();
  const client = useQueryClient();
  const [selections,setSelections] = useState<Record<number,number>>({});
  const { indices, id, practiceFrom } = session;
  const answered = Object.keys(selections).length;
  const submit = useMutation({
    mutationFn: () => api.json<Result>("/study/"+lesson.id+"/attempts", {
      method:"POST", body:{id,practiceFrom,answers:indices.map(index=>selections[index])},
    }),
    onSuccess: result => {
      client.setQueryData<Lesson>(["study",api.owner,lesson.id], data => data && ({...data,latest:result,
        history:[result,...data.history.filter(row=>row.id!==result.id)].slice(0,20)}));
      void client.invalidateQueries({queryKey:["study",api.owner,"library"]});
      done();
    },
  });
  return <Panel title={practiceFrom ? "Practice missed questions" : "Lesson quiz"} icon="rules">
    <form onSubmit={event=>{
      event.preventDefault();
      if (answered===indices.length && !submit.isPending) submit.mutate();
    }}>
      <div className="study-progress"><progress value={answered} max={indices.length} aria-label="Questions answered" />
        <span>{answered} of {indices.length} answered</span></div>
      {indices.map((index,i)=>{
        const question=lesson.questions[index];
        return <fieldset key={index} disabled={submit.isPending} className="study-question">
          <legend>{i+1}. {question.prompt}</legend>
          {question.choices.map((choice,j)=><label key={j} className="choice">
            <input type="radio" name={"answer"+index} checked={selections[index]===j}
              onChange={()=>setSelections({...selections,[index]:j})} />{choice}
          </label>)}
        </fieldset>;
      })}
      <Feedback error={submit.error} />
      <div className="actions">
        <button type="submit" disabled={submit.isPending || answered!==indices.length}>
          {submit.isPending?"Grading…":"Check answers"}</button>
        <button type="button" disabled={submit.isPending} onClick={done}>Cancel quiz</button>
      </div>
    </form>
  </Panel>;
}

function Review({lesson,result}:{lesson:Lesson;result:Result}) {
  const concepts = [...new Set(result.missed.map(index=>lesson.questions[index].concept))];
  return <Panel title={result.practice?"Practice results":"Quiz results"} icon="check">
    <div role="status" className="study-score">
      <strong>{result.correct} / {result.total} · {Math.round(100*result.correct/result.total)}%</strong>
      <p>{concepts.length ? "Review " + concepts.join(", ") + "." : "All answers correct."}</p>
    </div>
    {result.review.map(({index,selected,answer,explanation},i)=>{
      const q=lesson.questions[index];
      return <article key={index} className="study-section">
        <span className="health" data-state={selected===answer?"ready":"paused"}>{selected===answer?"Correct":"Missed"}</span>
        <h3>{i+1}. {q.prompt}</h3>
        <p>Your answer — {q.choices[selected]}</p>
        {selected!==answer && <p><strong>Correct answer — {q.choices[answer]}</strong></p>}
        {explanation && <p>{explanation}</p>}
      </article>;
    })}
  </Panel>;
}

export function LessonPage({id}: {id:string}) {
  const api=useWorkspace();
  const [session,setSession] = useState<Practice>();
  const lesson=useQuery({
    queryKey:["study",api.owner,id], refetchOnWindowFocus:false,
    queryFn: ({signal}) => api.json<Lesson>("/study/"+encodeURIComponent(id),{signal}),
  });
  useEffect(()=>{ window.scrollTo(0,0); },[session,id]);
  const data=lesson.data;
  const latest=data?.latest;
  return <>
    <div className="page-heading">
      <h1>{data?.settings.topic ?? "Study materials"}</h1>
      <Link to="/study">Back to study library</Link>
    </div>
    <Feedback error={lesson.error} retry={()=>void lesson.refetch()} />
    {lesson.isPending && <p role="status">Loading lesson…</p>}
    {data && (session ? <Quiz session={session} lesson={data} done={()=>setSession(undefined)} /> :
      <div className="study-layout reading">
        <aside className="study-stack">
          <Panel title="Your progress" icon="tracker">
            <p>{data.settings.difficulty} · {data.settings.language}</p>
            {data.questions.length ? <>
              <p>{data.questions.length} questions · {data.latest?"Graded locally":"Ready to start"}</p>
              <div className="actions">
                <button className="primary" onClick={()=>setSession({id:crypto.randomUUID(),indices:data.questions.map((_,i)=>i)})}>
                  {data.latest?"Retake full quiz":"Start quiz"}</button>
                {latest && latest.missed.length>0 &&
                  <button onClick={()=>setSession({id:crypto.randomUUID(),indices:latest.missed,practiceFrom:latest.id})}>
                    Practice missed questions</button>}
              </div>
            </> : <p>Notes only</p>}
          </Panel>
          {data.history.length>0 && <Panel title="Recent attempts" icon="calendar">
            {data.history.map(a=><div className="study-row" key={a.id}>
              <span>{a.practice?"Practice":"Full quiz"}<small>{new Date(a.date).toLocaleString()}</small></span>
              <strong>{a.correct}/{a.total}</strong>
            </div>)}
          </Panel>}
        </aside>
        <div className="study-stack">
          {data.latest && <Review lesson={data} result={data.latest} />}
          {data.sections.length>0 && <Panel title="Study notes" icon="book">
            {data.sections.map((s,i)=><article key={i} className="study-section">
              <h3>{s.heading}</h3>
              <p>{s.text}</p>
              {s.example && <pre><code>{s.example}</code></pre>}
            </article>)}
          </Panel>}
          {!data.latest && !data.sections.length && <Panel title="Quiz ready" icon="rules">
            <p>Choose one answer for each question. Check your answers at the end to see your score.</p>
          </Panel>}
          <small>ChatGPT generated this material. Check important details against your course references.</small>
        </div>
      </div>)}
  </>;
}
