import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";

type Letter = { id: string; revision: string; title: string; company: string; url: string;
  letter: string; score: number; valid_until: string };

function LetterPreview({ item }: { item: Letter }) {
  const [expired,setExpired] = useState(false);
  const [until,setUntil] = useState(0);
  useEffect(() => {
    if (!until) return;
    const timer = window.setTimeout(() => setUntil(0),Math.max(0,until-Date.now()));
    return () => window.clearTimeout(timer);
  },[until]);
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0,Date.parse(item.valid_until)-Date.now()));
    return () => window.clearTimeout(timer);
  }, [item.valid_until]);
  if (expired || !(Date.parse(item.valid_until)>Date.now())) return <p>Letter expired. Wait for a fresh posting.</p>;
  return <section id="prepared-job-assistant" data-match={item.id} data-revision={item.revision}
    data-job={item.url} data-until={until}>
    <p><a href={item.url} target="_blank" rel="noopener noreferrer">Open original job</a> · {item.score}% match</p>
    <label>Prepared cover letter<textarea readOnly rows={9} value={item.letter}
      data-approved-letter={until > Date.now() ? "yes" : undefined} /></label>
    <label className="choice"><input type="checkbox" checked={until > Date.now()}
      onChange={event=>setUntil(event.target.checked ? Math.min(Date.now()+600_000,Date.parse(item.valid_until)) : 0)} />
      Allow the linked Chrome extension to retrieve this letter for this job for up to 10 minutes.</label>
    {until > Date.now() && <p role="status">Link this tab with the Job Hunter extension. Clear any manual selection,
      open the original job and choose <strong>Get approved letter</strong>.</p>}
    <small>Review before use. You handle résumé upload, questions and final submission.</small>
  </section>;
}

export function PreparedLetters({ running, matchIds }: { running: boolean; matchIds?: string[] }) {
  const api = useWorkspace();
  const [selection,setSelection] = useState("");
  const query = useQuery({ queryKey:["discovery-letters",api.owner], retry:false, gcTime:0,
    refetchInterval:running ? 10_000 : 30_000,
    queryFn:({signal})=>api.json<{ items:Letter[] }>("/discovery/job-letters",{signal}) });
  const items = query.data?.items.filter(item => (!matchIds || matchIds.includes(item.id))
    && /^https:\/\/(?:www\.linkedin\.com\/jobs\/view|ph\.jobstreet\.com\/job)\/[1-9]\d{0,18}$/.test(item.url)) ?? [];
  const current = items.find(item=>item.id===selection) ?? items[0];
  return <Panel title="Prepared letters" icon="mail">
    {query.error ? <Feedback error={query.error} retry={() => void query.refetch()} />
      : query.isPending ? <p>Checking recommendations…</p>
      : !current ? <p>No current letters. Turn on preparation when starting discovery. Only verified recommendations qualify.</p>
      : <>
        <label>Recommended job<select value={current.id} onChange={event=>setSelection(event.target.value)}>
          {items.map(item=><option key={item.id} value={item.id}>{item.title} · {item.company}</option>)}
        </select></label>
        <LetterPreview key={current.id+current.revision+current.valid_until} item={current} />
      </>}
  </Panel>;
}
