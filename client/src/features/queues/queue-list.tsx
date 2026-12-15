import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";
import type { useApplicationQueue } from "./use-application-queue.ts";

export function QueueList({ queue, title, empty, selected, select }: { queue: ReturnType<typeof useApplicationQueue>;
  title: string; empty: string; selected?: string; select: (id: string) => void }) {
  const rows = queue.data?.pages.flatMap(page => page.items) ?? [];
  return <Panel title={title}>
    {queue.isPending && <p role="status">Loading applications…</p>}
    <Feedback error={queue.error} retry={() => void queue.refetch()} />
    {queue.error && queue.data && <p>Last loaded {new Date(queue.dataUpdatedAt).toLocaleString()}.</p>}
    {queue.isSuccess && !rows.length && <EmptyState>{empty}</EmptyState>}
    {!!rows.length && <ul className="resource-list">{rows.map(row => <li key={row.id}>
      <button type="button" className="queue-select" aria-pressed={selected === row.id} onClick={() => select(row.id)}>
        <strong>{row.company}</strong><span>{row.role} · {row.match_score}%</span>
      </button>
    </li>)}</ul>}
    {queue.hasNextPage && <button type="button" disabled={queue.isFetching} onClick={() => void queue.fetchNextPage()}>Load more applications</button>}
  </Panel>;
}
