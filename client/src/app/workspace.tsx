import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation, useOutletContext } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createCandidateApi, type CandidateApi } from "../api/candidate.ts";
import type { CandidateSession } from "../features/auth/session.ts";
import { Icon, type IconName } from "../components/ui/icon.tsx";

export function useWorkspace() {
  return useOutletContext<CandidateApi>();
}

type Destination = { path: string; title: string; icon: IconName; local?: boolean };
const groups: { title: string; links: Destination[] }[] = [
  { title: "Workspace", links: [
    { path: "/dashboard", title: "Dashboard", icon: "dashboard", local: true },
    { path: "/profile", title: "Profile & CV", icon: "user" },
    { path: "/study", title: "AI Study Assistant", icon: "book", local: true },
    { path: "/documents", title: "OJT Documents", icon: "documents" },
  ] },
  { title: "Job Hunter", links: [
    { path: "/job-search", title: "AI job search", icon: "search", local: true },
    { path: "/rules", title: "Rules", icon: "rules" },
    { path: "/approval", title: "Approval", icon: "approval" },
    { path: "/portal", title: "Portal", icon: "portal" },
    { path: "/tracker", title: "Tracker", icon: "tracker" },
  ] },
  { title: "Opportunities", links: [
    { path: "/freelancer", title: "Freelancer Hunter", icon: "freelancer", local: true },
    { path: "/facebook", title: "Facebook Client Hunter", icon: "facebook", local: true },
  ] },
  { title: "Settings", links: [
    { path: "/sources", title: "Sources", icon: "sources", local: true },
    { path: "/automation", title: "Automation Center", icon: "automation", local: true },
    { path: "/settings/connections", title: "Gmail", icon: "mail" },
  ] },
];

function Brand() {
  return <Link to="/profile" className="workspace-brand" aria-label="OJT Job Hunter">
    <svg className="brand-mark" width="36" height="36" viewBox="0 0 36 36" aria-hidden="true">
      <rect width="36" height="36" rx="11" fill="currentColor" />
      <path d="M6 16.2 29 7l-7.7 22-5.6-8.9L6 16.2Z" fill="white" />
      <path d="M13.8 19.4 29 7 16.2 21.1l-2.4 5Z" fill="#99baff" />
    </svg>
    <span>OJT Job Hunter</span>
  </Link>;
}

const mobileLayout = window.matchMedia("(width < 60rem)");
const dateLabel = () => new Date().toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });

function WorkspaceBar({ local, children }: { local: boolean; children: ReactNode }) {
  const { pathname } = useLocation();
  const currentGroup = groups.find(group => group.links.some(link => link.path === pathname));
  const page = currentGroup?.links.find(link => link.path === pathname);
  const [mobile, setMobile] = useState(mobileLayout.matches);
  const [collapsed, setCollapsed] = useState(false);
  const drawer = useRef<HTMLDialogElement>(null);
  const [today, setToday] = useState(dateLabel);

  useEffect(() => {
    const resize = () => setMobile(mobileLayout.matches);
    mobileLayout.addEventListener("change", resize);
    resize();
    const timer = window.setInterval(() => setToday(dateLabel()), 60_000);
    return () => {
      mobileLayout.removeEventListener("change", resize);
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => { drawer.current?.close(); }, [pathname]);

  const navigation = <nav aria-label="Workspace" className="workspace-nav">
    {groups.map(group => {
      const links = group.links.filter(link => local || !link.local);
      return links.length > 0 && <div key={group.title} className="nav-group">
        <div className="nav-title">{group.title}</div>
        {links.map(link => <NavLink to={link.path} key={link.path} title={collapsed && !mobile ? link.title : undefined}
          onClick={() => drawer.current?.close()}>
          <Icon name={link.icon} /><span>{link.title}</span>
        </NavLink>)}
      </div>;
    })}
  </nav>;
  return <>
    {!mobile ? <aside className={collapsed ? "sidebar collapsed" : "sidebar"}>
      <Brand />
      {navigation}
      {local && <div className="device" title={window.location.host}>
        <Icon name="monitor" /><span>Local workspace<small>{window.location.host}</small></span>
      </div>}
    </aside> : <dialog className="navigation-drawer" ref={drawer} aria-label="Workspace navigation"
      onClick={event => { if (event.target === event.currentTarget) drawer.current?.close(); }}>
      <div>
        <div className="mobile-brand">
          <Brand />
          <button type="button" className="icon-button" aria-label="Close navigation" onClick={() => drawer.current?.close()}><Icon name="close" /></button>
        </div>
        {navigation}
      </div>
    </dialog>}
    <header className="workspace-header">
      {mobile
        ? <button type="button" className="icon-button" aria-label="Open navigation" aria-haspopup="dialog"
          onClick={() => drawer.current?.showModal()}><Icon name="menu" /></button>
        : <button type="button" className="icon-button" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={() => setCollapsed(value => !value)}><Icon name="sidebar" /></button>}
      <span className="breadcrumb">{currentGroup?.title}<Icon name="next" /></span>
      <strong>{page?.title}</strong>
      <span className="bar-date"><Icon name="calendar" />{today}</span>
      <Link to="/profile" className="profile-link" aria-label="Open candidate profile"><Icon name="user" /></Link>
      {children}
    </header>
  </>;
}

export function Workspace({ auth, base, owner }: { auth?: CandidateSession; base: string; owner?: string }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const [api] = useState(() => createCandidateApi(base, owner, auth));
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  useEffect(() => () => client.clear(), [client]);

  async function signOut() {
    if (!auth) return;
    setSigningOut(true);
    setError("");
    try {
      await auth.signOut();
      client.clear();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Sign-out could not be confirmed.");
      setSigningOut(false);
    }
  }

  return <QueryClientProvider client={client}>
    <div className="workspace">
      <WorkspaceBar local={!auth}>
        {auth && <button type="button" disabled={signingOut} onClick={() => void signOut()}>Sign out</button>}
      </WorkspaceBar>
      <div className="workspace-content">
        {error && <p className="workspace-error" role="alert">{error}</p>}
        {!signingOut && <Outlet context={api} />}
      </div>
    </div>
  </QueryClientProvider>;
}
