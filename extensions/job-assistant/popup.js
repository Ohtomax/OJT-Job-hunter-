import { selectedTab, workspaceTab } from "./tab.mjs";

const el = id => document.getElementById(id);
const notice = message => { el("status").textContent = message; };
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const workspace = /^http:\/\/127\.0\.0\.1:\d+\/job-search(?:[?#]|$)/.test(tab?.url ?? "");
let link = (await chrome.storage.session.get("workspace")).workspace;
let selected, until = 0;
const valid = () => link && link.until > Date.now();
const expiredAtOpen = !!link && !valid();
const expiredMessage = "The workspace link expired. Relink the AI job search tab.";
const disconnectedMessage = "The workspace is not linked. Open AI job search at 127.0.0.1 and link it.";
class WorkspaceLinkError extends Error {}
if (expiredAtOpen) {
  await chrome.storage.session.remove("workspace");
  link = undefined;
}
function clearLetter() {
  el("letter").value = "";
  el("draft").hidden = true;
  until = 0;
}
async function run(target,func,args) {
  const [frame] = await chrome.scripting.executeScript({ target, func, args });
  if (frame?.frameId !== 0 || !frame.result) throw new Error();
  return frame;
}
async function local(action,payload) {
  async function verifyLink() {
    const current = (await chrome.storage.session.get("workspace")).workspace;
    if (!link || !current || current.tabId !== link.tabId || current.documentId !== link.documentId ||
        current.until !== link.until) throw new WorkspaceLinkError(disconnectedMessage);
    if (!valid()) throw new WorkspaceLinkError(expiredMessage);
  }
  await verifyLink();
  let result;
  try {
    ({ result } = await run({ tabId: link.tabId, documentIds: [link.documentId] },workspaceTab,[action,payload]));
  } catch {
    throw new WorkspaceLinkError("The linked workspace page is unavailable. Open AI job search and relink it.");
  }
  if (action === "load") await verifyLink();
  return result;
}
async function job(action,letter = "") {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (current?.id !== tab.id) throw new Error();
  const target = { tabId: tab.id, ...(selected && { documentIds: [selected.documentId] }) };
  const frame = await run(target, selectedTab, [action,selected?.result.url ?? "",letter]);
  if (frame.result.error) {
    notice(frame.result.error);
    return;
  }
  return frame;
}
function action(id,callback) {
  el(id).onclick = async () => {
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    try { await callback(); }
    catch (error) {
      clearLetter();
      notice(error instanceof WorkspaceLinkError ? error.message
        : "The selected tab or letter changed. Reopen the posting and check the letter approval.");
    } finally {
      for (const button of document.querySelectorAll("button")) button.disabled = false;
    }
  };
}
action("link",async () => {
  let frame;
  try {
    frame = await run({ tabId: tab.id },workspaceTab,["link"]);
    if (!frame.result.ready) throw new Error();
  } catch {
    throw new WorkspaceLinkError("AI job search is unavailable. Wait for the Chrome assistant panel and try again.");
  }
  link = { tabId: tab.id, documentId: frame.documentId, until: Date.now()+600000 };
  await chrome.storage.session.set({ workspace: link });
  el("unlink").hidden = false;
  notice("Linked for ten minutes. Keep this tab open and select the extension on an individual job.");
});
action("unlink",async () => {
  await chrome.storage.session.remove("workspace");
  link = undefined;
  clearLetter();
  el("unlink").hidden = el("send").hidden = el("load").hidden = true;
  notice("Disconnected. The workspace keeps its draft until you clear it or it expires.");
});
action("send",async () => {
  clearLetter();
  const frame = await job("read");
  if (!frame) return;
  const reply = await local("send",frame.result.job);
  notice(reply.accepted ? "Posting sent. Return to AI job search to select CV evidence and generate a letter."
    : "Clear the previous posting in AI job search before adding another.");
});
action("load",async () => {
  clearLetter();
  if (!await job("identify")) return;
  const result = await local("load",selected.result.url);
  if (!result.letter) { notice("Approve the letter for this exact job in AI job search first."); return; }
  until = Math.min(result.until,link.until);
  if (until <= Date.now()) throw new Error();
  el("letter").value = result.letter;
  el("draft").hidden = false;
  notice("Check your letter before filling. The site can read text once inserted. Submit the application yourself.");
});
action("fill",async () => {
  if ((await local("load",selected.result.url)).letter !== el("letter").value || until <= Date.now()) throw new Error();
  const result = await job("fill",el("letter").value);
  if (result?.result.filled) notice("Letter inserted. Check the field and finish the application yourself.");
});
action("copy",async () => {
  if (!await job("identify")) { clearLetter(); return; }
  if ((await local("load",selected.result.url)).letter !== el("letter").value || until <= Date.now()) throw new Error();
  try { await navigator.clipboard.writeText(el("letter").value); notice("Letter copied."); }
  catch { el("letter").select(); notice("Press Command+C to copy your letter."); }
});
setInterval(() => {
  if (until && until <= Date.now()) { clearLetter(); notice("Letter expired. Return to AI job search."); }
},1000);
el("unlink").hidden = !valid();
if (workspace) {
  el("link").hidden = false;
  notice("Link this AI job search tab to transfer a public posting and retrieve its approved letter.");
} else if (!valid()) {
  notice(expiredAtOpen ? expiredMessage : disconnectedMessage);
} else {
  try {
    selected = await job("identify");
    if (selected) {
      el("heading").textContent = selected.result.url.includes("linkedin.com") ? "LinkedIn job" : "JobStreet PH job";
      notice("Choose Get approved letter if discovery prepared one for this job. Otherwise transfer public details only if permitted.");
      el("send").hidden = el("load").hidden = false;
    }
  } catch { notice("Open a supported LinkedIn or JobStreet PH job tab."); }
}
