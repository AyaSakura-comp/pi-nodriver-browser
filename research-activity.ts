// What a running research job is doing, for display only: the worker's activity snapshot
// (every search and every page it opened, each with its state) in the three shapes its
// viewers read. Nothing here reaches the model.
//   details.research  the snapshot, hosts only (piweb draws the drifting site line from it)
//   details.message   one step-log line when new pages opened or the job ended (piscord)
//   siteLines()       the lines Pi's own terminal UI shows above the evidence

export type SearchState = "running" | "done" | "failed" | "dropped";
export type PageState = "loading" | "ok" | "failed" | "dropped";

/** The worker's frame: phase "activity" of a research request. */
export interface ResearchActivity {
  done: boolean;
  searches: { query: string; engine: string; state: SearchState; results: number }[];
  pages: { url: string; title: string; state: PageState }[];
}

/** What viewers get: counts and one host per page, in the order the pages were opened. */
export interface ResearchView {
  done: boolean;
  searches: { done: number; total: number };
  pages: { host: string; state: PageState }[];
}

const STATES = new Set(["loading", "ok", "failed", "dropped"]);

/** The site a page is on, as a reader names it: no scheme, no www., no path. */
export function siteHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

/** undefined for anything that is not an activity frame (an older worker sends none). */
export function activityView(frame: unknown): ResearchView | undefined {
  const a = frame as Partial<ResearchActivity> | undefined;
  if (!a || !Array.isArray(a.searches) || !Array.isArray(a.pages)) return undefined;
  return {
    done: a.done === true,
    searches: { done: a.searches.filter((s) => s?.state !== "running").length, total: a.searches.length },
    pages: a.pages.filter((p) => typeof p?.url === "string" && STATES.has(p.state))
      .map((p) => ({ host: siteHost(p.url), state: p.state })),
  };
}

export const pagesRead = (view: ResearchView) => view.pages.filter((p) => p.state === "ok").length;

/**
 * The step-log line for this snapshot, or undefined when there is nothing new to say:
 * the sites opened since the last line, and one closing line. `said` counts the pages
 * already named and is advanced here.
 */
export function activityMessage(view: ResearchView, said: { pages: number; done: boolean }, elapsedMs: number): string | undefined {
  const at = `${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`;
  if (view.done) {
    if (said.done) return undefined;
    said.done = true;
    said.pages = view.pages.length;
    return `${at} ✅ 讀完 ${pagesRead(view)}/${view.pages.length} 個網站（${view.searches.total} 個搜尋）`;
  }
  if (view.pages.length <= said.pages) return undefined;
  const hosts = [...new Set(view.pages.slice(said.pages).map((p) => p.host))];
  said.pages = view.pages.length;
  return `${at} 🌐 讀 ${hosts.join("、")}`;
}

const MARK: Record<PageState, string> = { loading: "…", ok: "✓", failed: "✗", dropped: "✗" };

/** For a terminal: a count line, then every site with its state. `paint` colours one site by its state. */
export function siteLines(view: ResearchView, paint: (state: PageState | "count", text: string) => string = (_s, t) => t): string[] {
  const count = view.done
    ? `🌐 讀了 ${pagesRead(view)}/${view.pages.length} 個網站 · ${view.searches.total} 個搜尋`
    : `🌐 讀網站 ${view.pages.filter((p) => p.state !== "loading").length}/${view.pages.length} · 搜尋 ${view.searches.done}/${view.searches.total}`;
  const sites = view.pages.map((p) => paint(p.state, `${MARK[p.state]} ${p.host}`)).join("  ");
  return sites ? [paint("count", count), sites] : [paint("count", count)];
}
