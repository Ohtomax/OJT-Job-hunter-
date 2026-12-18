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
  if (canonical.length > 1 || (canonical.length && identity(new URL(canonical[0].href)) !== url)) {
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
    const text = selector => {
      const elements = [...document.querySelectorAll(selector)].filter(visible);
      if (elements.length !== 1 || elements[0].querySelector("input,textarea,form,[contenteditable]")) return "";
      const content = elements[0].innerText.trim();
      if (content.length > 12000) return "";
      return content.replace(/[ \t]+/g," ").replace(/\n{3,}/g,"\n\n")
        .replace(/(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\+?\d(?:[ ().-]*\d){6,}/gi,"[omitted]");
    };
    const title = text(linkedin ? ".top-card-layout__title,.job-details-jobs-unified-top-card__job-title" : '[data-automation="job-detail-title"]');
    const company = text(linkedin ? ".topcard__org-name-link,.job-details-jobs-unified-top-card__company-name" : '[data-automation="advertiser-name"]');
    const location = text(linkedin ? ".topcard__flavor--bullet" : '[data-automation="job-detail-location"]');
    const description = text(linkedin ? ".show-more-less-html__markup,#job-details" : '[data-automation="jobAdDetails"]');
    if (!title || !company || Math.max(title.length,company.length,location.length)>255 || description.length<30 ||
        description.length>12000 || /no longer accepting applications|this job has expired/i.test(description)) {
      return fail("Could not verify a single open job description on this page.");
    }
    if (action === "read") return { job: { url, board: linkedin ? "linkedin" : "jobstreet", title, company, location: location || null, description } };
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
    const accepted = !root.dispatchEvent(new CustomEvent("job-hunter-posting", {
      cancelable: true, detail: JSON.stringify(payload),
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
