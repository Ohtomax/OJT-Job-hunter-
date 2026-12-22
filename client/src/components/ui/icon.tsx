const paths = {
  dashboard: "M3 4h7v8H3z M14 4h7v4h-7z M3 16h7v4H3z M14 12h7v8h-7z",
  user: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4.5 21v-1a6 6 0 0 1 6-5h3a6 6 0 0 1 6 5v1",
  book: "M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14",
  documents: "M2 7a2 2 0 0 1 2-2h5l2.5 2.5H20a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z M2 11h20",
  mail: "M4.5 5h15A2.5 2.5 0 0 1 22 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 16.5v-9A2.5 2.5 0 0 1 4.5 5ZM3 7l8 6a2 2 0 0 0 2 0l8-6",
  rules: "M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0",
  approval: "M8 5H5.5A1.5 1.5 0 0 0 4 6.5v14A1.5 1.5 0 0 0 5.5 22h13a1.5 1.5 0 0 0 1.5-1.5v-14A1.5 1.5 0 0 0 18.5 5H16M9 3h6v4H9zM8 14l3 3 5-6",
  portal: "M14 3h7v7m0-7L10 14m0-10H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-5",
  tracker: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 10h18M9 10v10m6-10v10",
  sources: "M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  automation: "M13 2 4 14h7l-1 8 10-13h-8z",
  freelancer: "M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M4 7h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM2 12q10 5 20 0m-10 1v3",
  facebook: "M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20a6 5 0 0 1 6-5h2a6 5 0 0 1 6 5M17 4a4 4 0 0 1 0 8m1 3a5 5 0 0 1 4 5",
  monitor: "M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm8 13v4m-4 0h8",
  sidebar: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16",
  menu: "M3 6h18M3 12h18M3 18h18",
  close: "M6 6l12 12M6 18 18 6",
  next: "M9 6l6 6-6 6",
  calendar: "M7 3v4m10-4v4M3 10h18M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20m-10-10c6 4 6 16 0 20-6-4-6-16 0-20Z",
  file: "M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM13 2v6h6m-11 5h7m-7 4h5",
  check: "M4 12l5 5L20 6",
  upload: "M12 16V3m-5 5 5-5 5 5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4",
  refresh: "M20 10a8.5 8.5 0 0 0-15-3L3 10m0-6v6h6M4 14a8.5 8.5 0 0 0 15 3l2-3m0 6v-6h-6",
  download: "M12 3v12m-5-5 5 5 5-5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4",
  inbox: "M2 13l4-9h12l4 9v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1ZM2 13h6l1.5 3h5l1.5-3h6",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM16 16l5 5",
};

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
  return <svg className="icon" aria-hidden="true" viewBox="0 0 24 24" width="20" height="20"
    fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}
