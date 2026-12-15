import { useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { ApiError } from "../../api/candidate.ts";
import { profileQuery, type Profile } from "../../api/profile.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, FieldError, Panel } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";
import { ProfileBanner } from "./profile-banner.tsx";

type CvVersion = {
  id: string; filename: string; status: "uploaded" | "processing" | "ready" | "failed";
  failure_code: string | null; is_active: boolean; created_at: string;
};
type CvPage = { items: CvVersion[]; next_cursor: string | null };

const parseStatus = { uploaded: "Queued for parsing", processing: "Processing", ready: "Ready", failed: "Parse failed" };
const failureReason: Record<string, string> = {
  encrypted_file: "Remove the password protection and upload a new copy.",
  unsafe_document: "Save the CV as a fresh PDF or DOCX and upload it again.",
  no_extractable_text: "Choose a PDF or DOCX with selectable text.",
};

export function ProfilePage() {
  const api = useWorkspace();
  const cache = useQueryClient();
  const profileOptions = profileQuery(api);
  const profile = useQuery(profileOptions);
  const cvKey = ["cvs", api.owner];
  const cvs = useInfiniteQuery<CvPage, Error, InfiniteData<CvPage>, string[], string>({
    queryKey: cvKey, initialPageParam: "", getNextPageParam: last => last.next_cursor ?? undefined,
    queryFn: ({ pageParam, signal }) => api.json<CvPage>(
      `/cvs${pageParam ? `?${new URLSearchParams({ cursor: pageParam })}` : ""}`, { signal }),
    refetchInterval: query => query.state.data?.pages.some(page => page.items.some(
      cv => cv.status === "uploaded" || cv.status === "processing")) ? 3_000 : false,
  });
  const [upload, setUpload] = useState<{ file: File; id: string }>();
  const [profileError, setProfileError] = useState<unknown>();
  const [cvError, setCvError] = useState<unknown>();
  const [profileNotice, setProfileNotice] = useState("");
  const [cvNotice, setCvNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [cvPending, setCvPending] = useState(false);

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile.data) return;
    const data = new FormData(event.currentTarget);
    setSaving(true);
    setProfileError(undefined);
    setProfileNotice("");
    try {
      const saved = await api.json<Profile>("/profile", { method: "PATCH", retryAfterRefresh: true, body: {
        expected_version: profile.data.version, full_name: String(data.get("full_name")).trim(),
        time_zone: String(data.get("time_zone")).trim(), daily_email_cap: Number(data.get("daily_email_cap")),
      } });
      cache.setQueryData(profileOptions.queryKey, saved);
      setProfileNotice("Profile saved.");
    } catch (error) {
      setProfileError(error);
      if (error instanceof ApiError && error.status === 409) await profile.refetch();
    } finally {
      setSaving(false);
    }
  }

  async function uploadCv(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!upload) return;
    const form = event.currentTarget;
    setCvPending(true);
    setCvError(undefined);
    setCvNotice("");
    try {
      if (upload.file.size > 10 * 1024 * 1024) throw new Error("Choose a CV that is 10 MiB or smaller.");
      const body = new FormData();
      body.append("cv_id", upload.id);
      body.append("file", upload.file);
      await api.json<CvVersion>("/cvs", { method: "POST", body, retryAfterRefresh: true });
      form.reset();
      setUpload(undefined);
      setCvNotice("CV uploaded. Check its parse status below.");
      await cache.invalidateQueries({ queryKey: cvKey });
    } catch (error) {
      setCvError(error);
    } finally {
      setCvPending(false);
    }
  }

  async function activate(id: string) {
    if (!profile.data) return;
    setCvPending(true);
    setCvError(undefined);
    setCvNotice("");
    try {
      const saved = await api.json<Profile>(`/cvs/${id}/activate`, { method: "POST", retryAfterRefresh: true,
        body: { expected_version: profile.data.version } });
      cache.setQueryData(profileOptions.queryKey, saved);
      setCvNotice("Active CV updated.");
      await cache.invalidateQueries({ queryKey: cvKey });
    } catch (error) {
      setCvError(error);
      if (error instanceof ApiError && error.status === 409) await Promise.all([profile.refetch(), cvs.refetch()]);
    } finally {
      setCvPending(false);
    }
  }

  const versions = cvs.data?.pages.flatMap(page => page.items) ?? [];
  return <main className="workspace-main profile-page">
    <ProfileBanner />
    <div className="settings-grid profile-grid">
      <Panel title="Profile settings" icon="user">
        {profile.isPending && <p role="status">Loading profile…</p>}
        <Feedback error={profile.error} retry={() => void profile.refetch()} />
        {profile.error && profile.data && <p>Last loaded {new Date(profile.dataUpdatedAt).toLocaleString()}.</p>}
        {profile.data && <form key={profile.data.version} onSubmit={saveProfile}>
          <label>Full name<span className="input-icon"><Icon name="user" />
            <input name="full_name" autoComplete="name" required maxLength={120} placeholder="Enter your full name" defaultValue={profile.data.full_name ?? ""} /></span>
            <FieldError error={profileError} field="full_name" /></label>
          <label>Time zone<span className="input-icon"><Icon name="globe" />
            <input name="time_zone" required defaultValue={profile.data.time_zone} placeholder="Asia/Manila" /></span>
            <FieldError error={profileError} field="time_zone" /></label>
          <label>Daily email cap<span className="input-icon"><Icon name="mail" />
            <input name="daily_email_cap" required type="number" min={0} max={100} step={1} aria-describedby="cap-help" defaultValue={profile.data.daily_email_cap} /></span>
            <FieldError error={profileError} field="daily_email_cap" /></label>
          <small id="cap-help">Set to 0 to pause application emails.</small>
          <button type="submit" disabled={saving}><Icon name="check" />{saving ? "Saving…" : "Save profile"}</button>
        </form>}
        <Feedback error={profileError} />
        {profileNotice && <p role="status">{profileNotice}</p>}
      </Panel>
      <Panel title="CV versions" icon="file">
        <form onSubmit={uploadCv}>
          <label className="cv-picker">
            <span className="picker-symbol"><Icon name={upload ? "file" : "upload"} /></span>
            {upload ? <strong>{upload.file.name}</strong> : <span><strong>Choose a file</strong> or drag it here</span>}
            <small id="cv-help">PDF or DOCX, maximum 10 MiB.</small>
            <input name="cv" aria-label="CV file" aria-describedby="cv-help" type="file" accept=".pdf,.docx" required disabled={cvPending}
              onChange={event => { const file = event.target.files?.[0]; setUpload(file ? { file, id: crypto.randomUUID() } : undefined); }} />
          </label>
          <button type="submit" disabled={!upload || cvPending}><Icon name="upload" />Upload CV</button>
        </form>
        <Feedback error={cvError} />
        {cvNotice && <p role="status">{cvNotice}</p>}
        {cvs.isPending && <p role="status">Loading CV versions…</p>}
        <Feedback error={cvs.error} retry={() => void cvs.refetch()} />
        {cvs.error && cvs.data && <p>Last loaded {new Date(cvs.dataUpdatedAt).toLocaleString()}.</p>}
        {cvs.isSuccess && versions.length === 0 && <p className="cv-empty"><Icon name="documents" />Upload a CV to start matching roles.</p>}
        {versions.length > 0 && <ul className="resource-list" aria-label="CV versions">{versions.map(cv => {
          const active = profile.data ? profile.data.active_cv_version_id === cv.id : cv.is_active;
          return <li key={cv.id}>
            <div><strong>{cv.filename}</strong><p className={active ? "active-cv" : undefined} aria-live="polite">{parseStatus[cv.status]}{active ? " · Active CV" : ""}</p>
              {cv.status === "failed" && <small>{failureReason[cv.failure_code ?? ""] ?? "Try a new copy of the CV."}</small>}</div>
            {cv.status === "ready" && !active && <button type="button" disabled={cvPending || !profile.data}
              onClick={() => void activate(cv.id)} aria-label={`Use ${cv.filename} as active CV`}>Use this CV</button>}
          </li>;
        })}</ul>}
        {cvs.hasNextPage && <button type="button" disabled={cvs.isFetching} onClick={() => void cvs.fetchNextPage()}>Load older CVs</button>}
      </Panel>
    </div>
  </main>;
}
