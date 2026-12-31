import { useEffect, useLayoutEffect, useState, useRef } from "react";

const CHECK_MS = 15 * 60_000;
const GUARD = "lc.autoUpdate.lastReload.v1";

// Compare Vite's emitted entry points, not the time at which the tab opened.
// The initial document may itself be stale. Ignore unrelated injected tags.
function release(doc) {
  if (!doc.getElementById("root")) return null;
  function entries(selector, attr, ext) {
    return Array.from(doc.querySelectorAll(selector), el =>
      new URL(el.getAttribute(attr), location.href)
    ).filter(url => url.origin === location.origin &&
      url.pathname.includes("/assets/") && url.pathname.endsWith(ext)
    ).map(url => url.pathname).sort();
  }
  const js = entries('script[type="module"][src]', "src", ".js");
  const css = entries('link[rel="stylesheet"][href]', "href", ".css");
  return js.length ? JSON.stringify([js, css]) : null;
}

function available() {
  return document.visibilityState === "visible" && navigator.onLine !== false;
}

function interacting() {
  return document.activeElement?.matches('input, textarea, select, [contenteditable="true"]') ||
    document.querySelector('dialog[open], [aria-modal="true"], [aria-busy="true"]') ||
    Array.from(document.querySelectorAll(".login-panel input")).some(el => el.value);
}

export default function useAppUpdate(signedIn, safe) {
  const [pending, setPending] = useState(false);
  const previous = useRef(signedIn);
  const run = useRef(null);

  useEffect(() => {
    if (!import.meta.env.PROD) return;
    const current = release(document);
    if (!current) return;
    let disposed = false, controller, lastCheck = 0, lastActivity = 0, navigating = false;
    const activity = () => { lastActivity = Date.now(); };

    async function check(apply = false, force = false) {
      if (disposed || navigating || !available()) return;
      if (!apply && !force && (controller || Date.now() - lastCheck < 3000)) return;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      lastCheck = Date.now();
      const timeout = setTimeout(() => request.abort(), 10000);
      try {
        const response = await fetch(location.pathname, {
          cache: "no-store", redirect: "error", signal: request.signal,
          headers: { Accept: "text/html" },
        });
        if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return;
        const html = await response.text();
        if (disposed || request.signal.aborted || !available()) return;
        const next = release(new DOMParser().parseFromString(html, "text/html"));
        if (!next) return;
        setPending(next !== current);
        if (!apply || next === current || interacting() || Date.now() - lastActivity < 2500) return;
        // If navigation serves stale HTML, never enter a reload loop.
        const last = Number(sessionStorage.getItem(GUARD));
        if (Date.now() - last < 60_000) return;
        sessionStorage.setItem(GUARD, String(Date.now()));
        navigating = true;
        window.location.reload();
      } catch {
        // Offline, timed out, or storage unavailable. Keep the running app.
      } finally {
        clearTimeout(timeout);
        if (controller === request) controller = null;
      }
    }

    run.current = { check, cancel: () => controller?.abort() };
    const resume = () => { if (available()) check(); else controller?.abort(); };
    const interval = setInterval(resume, CHECK_MS);
    const events = ["pointerdown", "keydown", "input", "scroll", "touchstart"];
    events.forEach(name => window.addEventListener(name, activity, {capture:true, passive:true}));
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);
    check();
    return () => {
      disposed = true;
      run.current = null;
      controller?.abort();
      clearInterval(interval);
      events.forEach(name => window.removeEventListener(name, activity, true));
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("online", resume);
    };
  }, []);

  useEffect(() => {
    if (previous.current && !signedIn) run.current?.check(false, true);
    previous.current = signedIn;
  }, [signedIn]);

  useLayoutEffect(() => {
    if (!pending || !safe || !run.current) return;
    // Revalidate immediately before navigation. Cancelling this effect must
    // also invalidate an in-flight check if an editor opens during the fetch.
    let timer;
    function schedule() {
      clearTimeout(timer);
      run.current?.cancel();
      if (available()) timer = setTimeout(() => {
        if (!interacting()) run.current?.check(true);
      }, 4000);
    }
    const events = ["pointerdown", "keydown", "input", "scroll", "touchstart", "focusout",
      "online", "pageshow", "visibilitychange"];
    events.forEach(name => window.addEventListener(name, schedule, {capture:true, passive:true}));
    schedule();
    return () => {
      clearTimeout(timer);
      run.current?.cancel();
      events.forEach(name => window.removeEventListener(name, schedule, true));
    };
  }, [pending, safe]);

  return pending;
}
