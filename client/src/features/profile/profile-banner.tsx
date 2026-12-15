export function ProfileBanner() {
  return <div className="profile-banner">
    <div>
      <h1>Candidate profile</h1>
      <p>Manage your personal details, email limits, and CV.</p>
    </div>
    <svg viewBox="0 0 540 158" aria-hidden="true" className="flight-art" fill="none">
      <defs>
        <linearGradient id="horizon" x1="0" x2="1">
          <stop stopColor="#c8deff" stopOpacity="0" />
          <stop offset="1" stopColor="#9cbdff" />
        </linearGradient>
        <linearGradient id="wing" x2="0.9" y2="0.5">
          <stop stopColor="#8bbbff" /><stop offset="1" stopColor="#3165ef" />
        </linearGradient>
        <linearGradient id="fold" x1="0" y1="1" x2="1" y2="0">
          <stop stopColor="#183bb8" /><stop offset="1" stopColor="#488dff" />
        </linearGradient>
      </defs>
      <circle cx="383" cy="143" r="126" fill="#fff" opacity=".35" />
      <path fill="white" opacity=".8" d="M101 52q1-10 15-10a18 18 0 0 1 34 0q13-1 15 10Z
        M444 67q3-12 18-12a21 21 0 0 1 40-4q18 0 20 16ZM232 22q2-5 8-5a9 9 0 0 1 17 0q6 0 7 5Z" />
      <path fill="url(#horizon)" opacity=".5" d="M0 158q67-35 130-29t127-7q75-22 138-8t145-34v78Z" />
      <path fill="#b9d3ff" d="M284 158v-16h25v-18h12v-12h15v23h14v-15h21v-18h20v32h10V92h16v-6h6v6h9v25h16V78h20v24h10V89h25v29h16V65h21v93Z" />
      <path fill="url(#horizon)" d="M82 158q122-24 229-22t168-18q39-16 61-17v57Z" />
      <path fill="#84adf8" d="M401 158v-20h17v-13h21v9h22v-18h15V79l22-9v57h9v-20h14V96h19v62Z" />
      <path stroke="#e7f1ff" strokeWidth="3" strokeDasharray="4 5" d="M482 86v38m9-38v38m38-21v36m-102-35v17m-6-17v17" />
      <path stroke="#5984ef" strokeLinecap="round" strokeDasharray="5 6" strokeWidth="1.7"
        d="M20 130c58 22 155-4 165-39 9-32-39-34-29-1 15 49 112 38 169-13" />
      <g transform="rotate(-8 360 70)">
        <path fill="#2347b4" d="m328 70 2 41 80-86Z" />
        <path fill="#709ffa" d="m330 111 17-36 25 14Z" />
        <path fill="url(#wing)" d="m287 51 124-26-83 46Z" />
        <path fill="url(#fold)" d="m342 78 69-53-35 92Z" />
        <path stroke="white" opacity=".8" d="m342 78 69-53-83 46" />
      </g>
      <path stroke="#739df8" strokeWidth="1.8" strokeLinecap="round" d="M227 61h9m-4.5-4.5v9M444 28h8m-4-4v8" />
    </svg>
  </div>;
}
