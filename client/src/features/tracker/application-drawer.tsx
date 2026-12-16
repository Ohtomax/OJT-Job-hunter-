import { useEffect, useRef, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { applicationListKey, httpsLink, readApplicationDetail, type Application, type ApplicationAction, type ApplicationDetail,
  type SentApplication, type ThreadMessage } from "../../api/applications.ts";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { ApplicationFiles } from "../../components/ui/application-files.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";
import { outcomeLabel, workflowLabel } from "./tracker-labels.ts";

function Time({ value, format }: { value: string; format: Intl.DateTimeFormat }) {
  return <time dateTime={value}>{format.format(new Date(value))}</time>;
}

function Content({ title, children }: { title: string; children: ReactNode }) {
  return <section className="drawer-section"><h3>{title}</h3>{children}</section>;
}

function SentContent({ id, sent, format }: { id: string; sent: SentApplication; format: Intl.DateTimeFormat }) {
  return <Content title="Sent email">
    <dl className="message-meta">
      <dt>From</dt><dd>{sent.from}</dd><dt>To</dt><dd>{sent.to}</dd><dt>Subject</dt><dd>{sent.subject}</dd>
      <dt>Sent</dt><dd><Time value={sent.sent_at} format={format} /></dd>
    </dl>
    <p className="mail-text">{sent.body}</p>
    {sent.cover_letter !== null && <><h4>Cover letter sent</h4><p className="mail-text">{sent.cover_letter}</p></>}
    <ApplicationFiles id={id} files={sent.files} />
  </Content>;
}

function TimelineMessage({ message, format, anchor }: { message: ThreadMessage; format: Intl.DateTimeFormat; anchor: string }) {
  return <li id={anchor} tabIndex={-1}>
    <header className="timeline-header"><strong>{message.direction === "inbound" ? "Received" : "Sent"} · {message.subject || "(No subject)"}</strong>
      <Time value={message.received_at} format={format} /></header>
    <dl className="message-meta"><dt>From</dt><dd>{message.from}</dd><dt>To</dt><dd>{message.to.join(", ")}</dd></dl>
    {message.body_state === "unavailable" ? <p>Message content is unavailable.</p> : <p className="mail-text">{message.body}</p>}
    {!!message.attachments.length && <ul aria-label="Message attachment names">{message.attachments.map((file, index) =>
      <li key={index}>{file.filename} · {file.media_type} · {file.size_bytes.toLocaleString()} bytes</li>)}</ul>}
  </li>;
}

function ActionItem({ id, item, format, updated, reload, source }: { id: string; item: ApplicationAction; format: Intl.DateTimeFormat;
  updated: (item: ApplicationAction) => void; reload: () => Promise<void>; source?: string }) {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [reloadError, setReloadError] = useState<unknown>();
  const stale = error instanceof ApiError && error.status === 409;

  async function toggle() {
    if (pending || stale) return;
    setPending(true);
    setError(undefined);
    try {
      const result = await api.json<ApplicationAction>(`/applications/${id}/action-items/${item.id}`, {
        method: "PATCH", retryAfterRefresh: true, body: { expected_version: item.version, done: !item.done },
      });
      updated(result);
    } catch (cause) { setError(cause); } finally { setPending(false); }
  }

  async function reloadAction() {
    setPending(true);
    setReloadError(undefined);
    try { await reload(); setError(undefined); }
    catch (cause) { setReloadError(cause); } finally { setPending(false); }
  }

  return <li className="checklist-item">
    <div className="actions"><strong>{item.text}</strong><small>{item.kind === "document" ? "Required document" : "Next step"}{item.done ? " · Complete" : ""}</small></div>
    {item.due_at && <p>Due <Time value={item.due_at} format={format} /></p>}
    {item.due_text && <p>Deadline wording <q>{item.due_text}</q></p>}
    <blockquote>{item.source_quote}</blockquote>
    {source && <a href={`#${source}`} onClick={event => {
      event.preventDefault();
      const message = document.getElementById(source);
      message?.focus();
    }}>View source message</a>}
    <Feedback error={error} />
    <Feedback error={reloadError} />
    <div className="actions">
      {stale ? <button type="button" disabled={pending} onClick={() => void reloadAction()}>Reload latest actions</button>
        : <button type="button" disabled={pending} aria-label={`${item.done ? "Reopen" : "Mark complete"} ${item.text}`}
          onClick={() => void toggle()}>{item.done ? "Reopen" : "Mark complete"}</button>}
    </div>
  </li>;
}

export function ApplicationDrawer({ row, format, close }: { row: Application; format: Intl.DateTimeFormat; close: () => void }) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const queryKey = ["application-thread", api.owner, row.id];
  const thread = useInfiniteQuery<ApplicationDetail, Error, InfiniteData<ApplicationDetail>, string[], string>({
    queryKey, initialPageParam: "", getNextPageParam: page => page.next_message_cursor ?? undefined,
    queryFn: ({ pageParam, signal }) => readApplicationDetail(api, row.id, pageParam, signal),
  });
  useEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => current?.close();
  }, []);
  const detail = thread.data?.pages.at(-1);
  const messages = [...new Map(thread.data?.pages.flatMap(page => page.messages.map(message => [message.gmail_message_id, message] as const))).values()];
  const anchors = new Map(messages.map((message, index) => [message.gmail_message_id, `application-message-${index}`]));

  function updated(item: ApplicationAction) {
    cache.setQueryData<InfiniteData<ApplicationDetail>>(queryKey, current => current && ({ ...current, pages: current.pages.map(page => ({
      ...page, action_items: page.action_items.map(action => action.id === item.id && action.version <= item.version ? item : action),
    })) }));
    void cache.invalidateQueries({ queryKey: applicationListKey(api) });
  }

  return <dialog ref={dialog} className="application-drawer" aria-labelledby="application-drawer-title" onCancel={event => { event.preventDefault(); close(); }}>
    <header className="drawer-header">
      <div><h2 id="application-drawer-title">{row.company}</h2><p>{row.role}</p></div>
      <button type="button" autoFocus aria-label="Close application details" onClick={close}>Close</button>
    </header>
    <div className="drawer-body">
      {thread.isPending && <p role="status">Loading application details…</p>}
      <Feedback error={thread.error} retry={() => void thread.refetch()} />
      {thread.error && detail && <p>Last loaded <Time value={new Date(thread.dataUpdatedAt).toISOString()} format={format} />.</p>}
      {detail && <>
        <p className="field-guidance">{workflowLabel[detail.application.workflow_state]} · {outcomeLabel[detail.application.status]}</p>
        {detail.analysis && <Content title="ChatGPT assessment">
          <strong>{detail.application.match_score}% skill match · {detail.analysis.fit === "recommend" ? "Recommended" : "Review fit"}</strong>
          <p>{detail.analysis.summary}</p>
          <p><strong>Gaps and uncertainties</strong> {detail.analysis.gaps}</p>
          <dl className="message-meta">
            <dt>Location</dt><dd>{detail.analysis.location ?? "Unconfirmed"}</dd>
            <dt>Compensation</dt><dd>{detail.analysis.compensation ?? "Unconfirmed"}</dd>
            <dt>Dates</dt><dd>{detail.analysis.dates ?? "Unconfirmed"}</dd>
          </dl>
          <h4>Requirements and résumé evidence</h4>
          <ul className="activity-list">{detail.analysis.matches.map((match, index) =>
            <li key={index}>{match.requirement}<small>{match.cv_evidence}</small></li>)}</ul>
        </Content>}
        {detail.sent ? <SentContent id={row.id} sent={detail.sent} format={format} /> : detail.draft && <Content title="Current draft">
          {detail.draft.recipient && <p>Draft recipient <strong>{detail.draft.recipient}</strong></p>}
          {detail.draft.subject && <p>Draft subject <strong>{detail.draft.subject}</strong></p>}
          {detail.draft.body && <p className="mail-text">{detail.draft.body}</p>}
          {detail.draft.cover_letter && <><h4>Cover letter</h4><p className="mail-text">{detail.draft.cover_letter}</p></>}
          <ApplicationFiles id={row.id} files={detail.draft.files} />
        </Content>}
        {detail.sent && <Content title="Gmail conversation">
          <div className="actions"><span role="status" className={detail.sync_status === "unavailable" ? "sync-warning" : "field-guidance"}>
            {detail.sync_status === "unavailable" ? "Gmail sync unavailable." : detail.sync_status === "pending" ? "Gmail sync pending." : "Gmail synced."}
            {detail.last_sync_at && <> Last successful sync <Time value={detail.last_sync_at} format={format} />.</>}
          </span><button type="button" disabled={thread.isFetching} onClick={() => void thread.refetch()}>Refresh conversation</button></div>
          {messages.length ? <ol className="timeline">{messages.map(message => <TimelineMessage key={message.gmail_message_id}
            message={message} format={format} anchor={anchors.get(message.gmail_message_id)!} />)}</ol> : <p>No conversation messages have loaded yet.</p>}
          {thread.hasNextPage && <button type="button" disabled={thread.isFetching} onClick={() => void thread.fetchNextPage()}>
            {thread.isFetchingNextPage ? "Loading messages…" : "Load more messages"}</button>}
        </Content>}
        {detail.sent && <Content title="Documents and next steps">
          {detail.action_items.length ? <ul className="action-checklist">{detail.action_items.map(item =>
            <ActionItem key={item.id} id={row.id} item={item} format={format} updated={updated} source={anchors.get(item.source_message_id)}
              reload={async () => { await thread.refetch({ throwOnError: true }); }} />)}</ul> : <p>No recruiter actions recorded.</p>}
        </Content>}
        {!!detail.sources.length && <Content title="Posting sources"><ul>{detail.sources.map(source => {
          const url = httpsLink(source.listing_url) ?? httpsLink(source.portal_url);
          const label = `${source.platform} · ${source.title}`;
          return <li key={source.id}>{url ? <a href={url} target="_blank" rel="noopener noreferrer">{label}</a> : label}</li>;
        })}</ul></Content>}
      </>}
    </div>
  </dialog>;
}
