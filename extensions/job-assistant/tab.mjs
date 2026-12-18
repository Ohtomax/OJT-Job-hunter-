// Chrome serializes this function into the selected tab's isolated world.
// Never return raw markup, links with tracking parameters, or form values.
export function selectedTab(action, expected, letter) {
  const fail = error => ({ error });
  const loc = new URL(location.href);
  function identity(link) {
    const linkedin = ["www.linkedin.com", "ph.linkedin.com", "linkedin.com"].includes(link.hostname);
    if (link.protocol !== "https:" || link.port || link.username || link.password ||
        (!linkedin && link.hostname !== "ph.jobstreet.com")) return;
    const id = (linkedin ? /^\/jobs\/view\/(?:[\w-]{1,250}-)?([1-9]\d{0,18})\/?$/i :
      /^\/job\/([1-9]\d{0,18})\/?$/).exec(link.pathname)?.[1];
    if (!id || link.searchParams.getAll("currentJobId").some(value => value !== id)) return;
    return (linkedin ? "https://www.linkedin.com/jobs/view/" : "https://ph.jobstreet.com/job/") + id;
  }
  const url = identity(loc);
  if (!url) return fail("Open an individual LinkedIn or JobStreet PH posting instead of a list of results.");
  const linkedin = url.startsWith("https://www.linkedin.com/");
  if (expected && expected !== url) return fail("The selected job changed.");
  const canonical = document.querySelectorAll('link[rel="canonical"]');
  if (canonical.length > 1 || (canonical.length && (!canonical[0].href || identity(new URL(canonical[0].href)) !== url))) {
    return fail("The page identifies a different job.");
  }
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
  if (/security check|access denied|unusual activity|verify you are human|just a moment|captcha|^sign in|^log in|^join linkedin|^linkedin login/i.test(document.title) ||
      [...document.querySelectorAll('input[type="password"],.authwall,#authwall,#challenge-form,#captcha,[data-sitekey],iframe[src*="captcha"]')].some(visible)) {
    return fail("Sign-in or security check detected. Assistance stopped.");
  }
  if ([...document.querySelectorAll('.closed-job,.closed-job-banner,[data-automation="expiredJob"]')].some(visible)) {
    return fail("This posting is closed.");
  }
  if (action === "identify") return { url };
  if (action === "read" || action === "fill") {
    const ignored = "aside,nav,footer,[role='complementary'],[role='dialog'],[aria-hidden='true'],[inert]," +
      "[data-view-name*='recommend'],.jobs-similar-jobs,[data-automation='similarJobs']";
    const controls = "input,textarea,form,[contenteditable],select";
    const fields = linkedin ? {
      layout: '[data-view-name="job-details"],.jobs-details,.job-view-layout',
      header: ".job-details-jobs-unified-top-card,.jobs-unified-top-card,.top-card-layout",
      title: ".top-card-layout__title,.job-details-jobs-unified-top-card__job-title,.jobs-unified-top-card__job-title",
      employer: ".topcard__org-name-link,.job-details-jobs-unified-top-card__company-name,.jobs-unified-top-card__company-name",
      location: ".topcard__flavor--bullet,.jobs-unified-top-card__bullet",
      description: ".show-more-less-html__markup,#job-details",
    } : {
      layout: '[data-automation="job-detail"]',
      header: "header",
      title: '[data-automation="job-detail-title"]',
      employer: '[data-automation="advertiser-name"]',
      location: '[data-automation="job-detail-location"]',
      description: '[data-automation="jobAdDetails"]',
    };
    const excluded = ignored+","+controls;
    const candidates = (scope, selector) => [...scope.querySelectorAll(selector)]
      .filter(node => visible(node) && !node.closest(excluded));
    const layouts = candidates(document,fields.layout);
    const roots = layouts.filter(node => !layouts.some(other => other !== node && other.contains(node)));
    if (roots.length > 1) return fail("Multiple conflicting posting layouts were detected.");
    const root = roots[0];
    const scope = root ?? document;
    const titles = candidates(scope,fields.title);
    const employers = candidates(scope,fields.employer);
    const locations = candidates(scope,fields.location);
    const descriptions = candidates(scope,fields.description);
    const headingText = /^(?:about the job|job description|about the role)$/i;
    const isHeading = node => node.matches("h2,h3,[role='heading']") && headingText.test(node.innerText.trim());
    if (document.readyState === "loading" || candidates(scope,"main[aria-busy='true'],article[aria-busy='true']").length ||
        root?.getAttribute("aria-busy") === "true") {
      return fail("The job page is still loading. Wait and try again.");
    }
    if (root) {
      const headers = candidates(root,fields.header);
      if (headers.length === 1) {
        const header = headers[0];
        if (!titles.length) titles.push(...candidates(header,"h1,[role='heading'][aria-level='1']"));
        if (linkedin && !employers.length) {
          employers.push(...candidates(header,'a[href^="/company/"],a[href^="https://www.linkedin.com/company/"]'));
        }
      }
      if (!descriptions.length) {
        for (const heading of candidates(root,"section > h2,section > h3,section > [role='heading']")) {
          if (isHeading(heading)) descriptions.push(heading.parentElement);
        }
      }
    }
    if (!root && !titles.length && !employers.length && !descriptions.length) {
      return fail("Unsupported job page layout. Open a supported individual posting.");
    }

    const id = url.split("/").pop();
    const identityAttributes = ["data-job-id","data-job-posting-id"];
    const identityMarkers = "[data-job-id],[data-job-posting-id]";
    const matchesId = value => value === null || value === id || (linkedin && value === "urn:li:jobPosting:"+id);
    function matchesIdentity(node) {
      for (let marker = node.closest(identityMarkers); marker; marker = marker.parentElement?.closest(identityMarkers)) {
        if (identityAttributes.some(attribute => !matchesId(marker.getAttribute(attribute)))) return false;
      }
      return true;
    }
    for (const node of [root,...titles,...employers,...locations,...descriptions].filter(Boolean)) {
      if (!matchesIdentity(node)) return fail("The page identifies a different job.");
    }
    for (const title of titles) {
      const links = [...title.querySelectorAll("a[href]")];
      const wrapper = title.closest("a[href]");
      if (wrapper) links.push(wrapper);
      if (links.some(link => {
        if (!(link instanceof HTMLAnchorElement)) return false;
        const linkedJob = identity(new URL(link.href,loc));
        return linkedJob && linkedJob !== url;
      })) return fail("The page identifies a different job.");
    }
    const normalize = value => value.replace(/[ \t]+/g," ").replace(/\n{3,}/g,"\n\n").trim();
    const redact = value => value
      .replace(/(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\+?\d(?:[ ().-]*\d){6,}/gi,"[omitted]");
    const values = (nodes, extract) => {
      const distinct = new Map();
      for (const node of nodes) {
        if (node.querySelector(excluded)) continue;
        const value = normalize(extract(node));
        if (value) distinct.set(value.replace(/\s+/g," "),value);
      }
      return [...distinct.values()];
    };
    function descriptionText(node) {
      const text = node.innerText.trim();
      const first = node.firstElementChild;
      if (first && isHeading(first) && text.startsWith(first.innerText.trim()+"\n")) {
        return text.slice(first.innerText.trim().length);
      }
      return text;
    }
    const collapsed = candidates(scope,"button[aria-expanded='false'],.show-more-less-html__button--more").some(button =>
      descriptions.some(node => (node.id && button.getAttribute("aria-controls") === node.id) ||
        ((node.contains(button) || node.closest(".show-more-less-html")?.contains(button)) &&
          /^(?:see|show|read) more\b/i.test(button.innerText.trim()))));
    if (collapsed) return fail("Expand the full job description and try again.");
    function field(nodes,name,limit,minimum,extract = node => node.innerText) {
      const content = values(nodes,extract);
      if (extract === descriptionText && content.some(value =>
        /no longer accepting applications|this job has expired/i.test(value))) return fail("This posting is closed or expired.");
      if (content.length > 1) return fail("Multiple conflicting "+name+" values were detected.");
      if (content[0]?.length > limit) return fail("The "+name+" is too long for the workspace.");
      const value = redact(content[0] ?? "");
      if (value.length > limit) return fail("The "+name+" is too long for the workspace.");
      if (value.length < minimum) return fail("The "+name+" is unavailable on this page.");
      return { value };
    }
    const title = field(titles,"job title",255,1);
    const company = field(employers,"employer",255,1);
    const location = field(locations,"location",255,0);
    const description = field(descriptions,"job description",12000,30,descriptionText);
    for (const result of [title,company,location,description]) {
      if (result.error) return result;
    }
    if (action === "read") return { job: {
      url, board: linkedin ? "linkedin" : "jobstreet", title:title.value, company:company.value,
      location:location.value || null, description:description.value,
    } };
  }
  if (action !== "fill" || !expected || typeof letter !== "string" || !letter.trim() || letter.length > 12000) {
    return fail("Select a current approved letter.");
  }
  const unsupported = "No supported non-autosaving field. Copy the letter and paste it yourself.";
  const fields = [...document.querySelectorAll("form textarea")].filter(visible);
  const field = fields[0];
  const form = field?.form;
  if (fields.length !== 1 || !form || form.dataset.autosave !== "off" || form.hasAttribute("target") ||
      form.hasAttribute("action") || form.querySelector("iframe,script,[oninput],[onchange],[onsubmit]") ||
      form.elements.length !== 1 || field.matches(":disabled") || field.readOnly || field.value !== "" ||
      field.labels?.length !== 1 || !/^cover letter\s*\*?$/i.test(field.labels[0].innerText.trim()) ||
      (field.maxLength >= 0 && letter.length > field.maxLength)) return fail(unsupported);
  field.value = letter;
  // No input events, upload, button click or submission.
  return field.value === letter ? { filled: true } : fail(unsupported);
}

export async function workspaceTab(command, payload) {
  if (location.protocol !== "http:" || location.hostname !== "127.0.0.1" || location.pathname !== "/job-search") return;
  const root = document.getElementById("selected-job-assistant");
  if (!root) return;
  if (command === "link") return { ready: true };
  if (command === "send") {
    // Chrome's script argument serialization can omit null object properties.
    const job = { ...payload, location:payload.location ?? null };
    const accepted = !root.dispatchEvent(new CustomEvent("job-hunter-posting", {
      cancelable: true, detail: JSON.stringify(job),
    }));
    return { accepted };
  }
  const denied = { letter: null };
  const manual = root.querySelector("section[data-job]");
  const packet = manual ?? document.getElementById("prepared-job-assistant");
  const field = packet?.querySelector("textarea[data-approved-letter]");
  const until = Number(packet?.dataset.until);
  if (command !== "load" || !packet || packet.dataset.job !== payload || !field?.readOnly ||
      !Number.isFinite(until) || until <= Date.now()) return denied;
  if (manual) return { letter: field.value, until };
  // Read only the approved local match, on a popup action. Recheck again before copy or fill.
  const { match, revision } = packet.dataset;
  if (!/^[a-f0-9-]{36}$/.test(match ?? "") || !/^[0-9a-f]{64}$/.test(revision ?? "")) return denied;
  try {
    const response = await fetch("/api/v1/discovery/job-letters/"+match, {
      redirect:"error", credentials:"omit", cache:"no-store", signal:AbortSignal.timeout(3000),
    });
    if (!response.ok) return denied;
    const current = await response.json();
    const expires = Math.min(until,Date.parse(current.valid_until));
    if (!(expires > Date.now()) || !packet.isConnected || !field.hasAttribute("data-approved-letter")
        || root.querySelector("section[data-job]") || Number(packet.dataset.until) !== until
        || current.id !== match || current.url !== payload || current.revision !== revision
        || current.letter !== field.value || packet.dataset.job !== payload) return denied;
    return { letter: current.letter, until: expires };
  } catch { return denied; }
}
