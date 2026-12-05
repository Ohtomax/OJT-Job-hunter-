import { useInfiniteQuery, type InfiniteData } from "@tanstack/react-query";
import { applicationListKey, readApplications, type ApplicationPage, type Workflow } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";

export function useApplicationQueue(workflow: Workflow) {
  const api = useWorkspace();
  return useInfiniteQuery<ApplicationPage, Error, InfiniteData<ApplicationPage>, string[], string>({
    queryKey: [...applicationListKey(api), workflow], initialPageParam: "", getNextPageParam: last => last.next_cursor ?? undefined,
    queryFn: ({ pageParam, signal }) => readApplications(api, { workflow_state: workflow }, pageParam, signal),
  });
}
