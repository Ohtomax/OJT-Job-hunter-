import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../app/workspace.tsx";
import { ChatgptControls, useChatgptConnection } from "../../components/ui/chatgpt-controls.tsx";
import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";
import { LessonPage } from "./lesson.tsx";
import "./study.css";

export type Settings = { topic: string; difficulty: string; language: string; notes: boolean; examples: boolean;
  count: number; explanations: boolean };
type Library = { items: { id: string; settings: Settings; date: string; attempts: number; fullScore: number | null }[]; more: boolean };

function NewLesson() {
  const api = useWorkspace();
  const connection = useChatgptConnection();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [topic, setTopic] = useState("");
  const [notes, setNotes] = useState(true);
  const [quiz, setQuiz] = useState(true);
  const create = useMutation({
    mutationFn: (settings: Settings) => api.json<{id:string}>("/study", {
      method: "POST", body: { ...settings, consent: true },
    }),
    onError: () => { void connection.refetch(); },
    onSuccess: () => { void client.invalidateQueries({queryKey:["study",api.owner,"library"]}); },
  });
  const ready = !!connection.data?.connected && !connection.error;
  return <Panel title="New lesson" icon="book">
    <form onSubmit={event => {
      event.preventDefault();
      if (create.isPending || !ready || !topic.trim() || (!notes && !quiz)) return;
      const data = new FormData(event.currentTarget);
      create.mutate({topic: topic.trim(), difficulty: String(data.get("difficulty")), language: String(data.get("language")),
        notes, examples: notes && data.has("examples"), count: quiz ? Number(data.get("count")) : 0,
        explanations: quiz && data.has("explanations")}, {onSuccess: ({id})=>navigate("/study?lesson="+id)});
    }}>
      <fieldset disabled={create.isPending} className="study-fields">
        <label>Topic<input value={topic} required maxLength={200} onChange={e=>setTopic(e.target.value)}
          placeholder="Try React hooks" /></label>
        <div className="study-options">
          <label>Difficulty<select name="difficulty" defaultValue="Intermediate">
            <option>Beginner</option><option>Intermediate</option><option>Advanced</option>
          </select></label>
          <label>Language<select name="language"><option>English</option><option>Filipino</option></select></label>
          <label>Quiz questions<select name="count" disabled={!quiz} defaultValue="10">
            <option>5</option><option>10</option>
          </select></label>
        </div>
        <div className="study-options two">
          <label className="choice"><input type="checkbox" checked={notes} onChange={e=>setNotes(e.target.checked)} />Study notes</label>
          <label className="choice"><input type="checkbox" name="examples" defaultChecked disabled={!notes} />Practical examples</label>
          <label className="choice"><input type="checkbox" checked={quiz} onChange={e=>setQuiz(e.target.checked)} />Interactive quiz</label>
          <label className="choice"><input type="checkbox" name="explanations" defaultChecked disabled={!quiz} />Answer explanations</label>
        </div>
        {!notes && !quiz && <span role="alert">Select study notes or a quiz.</span>}
      </fieldset>
      {connection.data?.enabled === false && <p>Start the local workspace with <code>CHATGPT_PLUS_LOCAL=1</code> to generate lessons.</p>}
      {connection.isPending && <p role="status">Checking ChatGPT…</p>}
      {ready && <div><span className="health" data-state="ready">ChatGPT connected</span></div>}
      {!connection.error && !ready && connection.data?.enabled &&
        <div className="actions"><ChatgptControls disabled={create.isPending} /></div>}
      <Feedback error={connection.error} retry={()=>void connection.refetch()} />
      <small>Generating shares this topic and your lesson settings with ChatGPT. Leave out personal details. Lessons and scores are saved locally.</small>
      <button type="submit" disabled={!ready || create.isPending || !topic.trim() || (!notes && !quiz)}>
        {create.isPending ? "Preparing your lesson…" : "Generate study materials"}</button>
      <Feedback error={create.error} />
    </form>
  </Panel>;
}

function LibraryPanel() {
  const api = useWorkspace();
  const [page,setPage] = useState(1);
  const library = useQuery({queryKey:["study",api.owner,"library",page],
    queryFn: ({signal})=>api.json<Library>("/study?page="+page,{signal})});
  return <Panel title="Study library" icon="documents">
    {library.isPending && <p role="status">Loading lessons…</p>}
    <Feedback error={library.error} retry={()=>void library.refetch()} />
    {library.data?.items.length === 0 && <EmptyState icon="book">Your saved lessons and quiz scores will appear here.</EmptyState>}
    {library.data?.items.map(({id,settings:s,attempts,fullScore,date})=>
      <Link key={id} className="study-row" to={"/study?lesson="+id}>
        <span><strong>{s.topic}</strong><small>{s.difficulty} · {s.language} · {new Date(date).toLocaleDateString()}</small>
          <small>{s.count ? attempts+" attempt"+(attempts===1?"":"s") : "Notes only"}</small></span>
        {fullScore !== null && <span className="health" data-state={fullScore<100?"paused":"ready"}>
          {fullScore}%{fullScore<100?" · Review":""}</span>}
        <Icon name="next" />
      </Link>)}
    {library.data?.items.some(item=>item.fullScore!==null) && <p><small>Scores show your latest full quiz. Review topics with missed answers.</small></p>}
    {(page>1 || library.data?.more) && <div className="actions">
      <button disabled={page===1} onClick={()=>setPage(page-1)}>Previous</button>
      <span>Page {page}</span>
      <button disabled={!library.data?.more} onClick={()=>setPage(page+1)}>Next</button>
    </div>}
  </Panel>;
}

export function StudyPage() {
  const [params] = useSearchParams();
  const id = params.get("lesson");
  return <main className="study">
    {id ? <LessonPage key={id} id={id} /> : <>
      <h1>AI Study Assistant</h1>
      <div className="study-layout"><NewLesson /><LibraryPanel /></div>
    </>}
  </main>;
}
