import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Rail } from "./components/index.jsx";
import { getAppSettings, updateAppSettings } from "./services/appSettings.js";
import {
  browserHasLocalSongRecords, forgetProject, getSongRecord, hasUnexportedWork, recordToImported,
} from "./services/songLibrary.js";
import { queueSongRunning, subscribeGenerationEvents } from "./services/generation.js";
import { startBulkImport } from "./services/bulkImport.js";
import { getQueue, subscribeQueue } from "./services/generationQueue.js";
import { importSongFolder, saveImportedSong } from "./services/songImport.js";
import { importRbSongEntry } from "./services/rbImport.js";
import Generate from "./pages/generate/GeneratePage.jsx";
import Library from "./pages/Library.jsx";
import Start from "./pages/Start.jsx";
import Setup from "./pages/Setup.jsx";
import Settings from "./pages/Settings.jsx";
import useResolvedTheme from "./hooks/useResolvedTheme.js";
import { electronWindow, isWebApp } from "./services/runtimeBridge.js";
import { flushPendingSaves } from "./services/pendingSaves.js";
import { ConfirmHost, askConfirm } from "./components/ConfirmDialog.jsx";
import UpdateSheet from "./components/UpdateSheet.jsx";
import WhatsNewSheet from "./components/WhatsNewSheet.jsx";
import UsageNoticeSheet from "./components/UsageNoticeSheet.jsx";
import FeedbackSheet from "./components/FeedbackSheet.jsx";
import FeedbackNudge from "./components/FeedbackNudge.jsx";
import TipNudge from "./components/TipNudge.jsx";
import {
  dismissUpdate, getUpdateState, markUpdateAnnounced, markWhatsNewSeen, onUpdateState, updatesAvailable,
} from "./services/appUpdates.js";
import { whatsNewBetween, WHATS_NEW } from "./data/whatsNew.js";
import { subscribeFeedbackAsk, maybeShowAsk, maybeShowTip, markFeedbackSent, markNeverAskAgain } from "./services/feedbackAsk.js";
import { setLanguagePreference, t, useLanguage } from "./i18n/index.js";

export default function App() {
  // Redraws everything below when the language changes. Memoized parts and
  // canvases call useLanguage() themselves.
  useLanguage();
  const [themePreference, setThemePreference] = useState("system");
  const theme = useResolvedTheme(themePreference);
  // The browser version has no library: it opens on Start, where a project begins.
  const [page, setPage] = useState(isWebApp() ? "start" : "library");
  // Stable workspace keys keep in-flight jobs attached to their project even
  // when a new project's saved song id arrives, or another song is opened.
  const [workspace, setWorkspace] = useState({
    projects: [{ key: "initial", songId: null, importedSong: null }],
    activeProject: "initial",
  });
  const { projects, activeProject } = workspace;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const [libraryRefresh, setLibraryRefresh] = useState(0);
  // Library filter lives here so the nav rail can show it as a real
  // sidebar section with counts, the way desktop library apps do.
  const [libFilter, setLibFilter] = useState("all");
  const [libCounts, setLibCounts] = useState({ all: 0, favorites: 0 });
  const [railCollapsed, setRailCollapsed] = useState(false);
  const mainRef = useRef(null);
  // Desktop only: the update notice in the rail, and the sheets it opens.
  const [updateState, setUpdateState] = useState(null);
  const [sheet, setSheet] = useState(null);
  const [videoRequest, setVideoRequest] = useState(null);
  const queueRunning = useSyncExternalStore(subscribeQueue, getQueue).running;
  const autoOpened = useRef(false);

  useEffect(() => {
    if (!updatesAvailable()) return undefined;
    let active = true;
    getUpdateState().then((state) => active && state && setUpdateState(state)).catch(() => {});
    const stop = onUpdateState((state) => setUpdateState(state));
    return () => {
      active = false;
      stop();
    };
  }, []);

  // After an update, What's new opens once. An important update opens its
  // sheet once; after that both live behind the rail's version label.
  useEffect(() => {
    if (!updateState || page === "setup" || sheet) return;
    if (updateState.whatsNewSince) {
      if (autoOpened.current) return;
      autoOpened.current = true;
      if (whatsNewBetween(updateState.whatsNewSince, updateState.currentVersion).length) {
        setSheet({ kind: "whatsNew", since: updateState.whatsNewSince });
      } else {
        markWhatsNewSeen().catch(() => {});
      }
      return;
    }
    if (updateState.announce) {
      setSheet({ kind: "update" });
      markUpdateAnnounced().catch(() => {});
    }
  }, [updateState, page, sheet]);

  const closeSheet = () => {
    if (sheet?.kind === "whatsNew" && updateState?.whatsNewSince) markWhatsNewSeen().catch(() => {});
    if (sheet?.kind === "update" && updateState?.update && !updateState.dismissed) dismissUpdate().catch(() => {});
    setSheet(null);
  };

  // Desktop: the one-time usage counts notice, after setup is done and never
  // on top of another sheet. It waits until the launch's update sheets are
  // decided, and the render only shows it while no other sheet is open.
  // Answered (or closed), it sets usageNoticeSeen and never opens again; the
  // choice itself is never counted.
  const [usageNoticeOpen, setUsageNoticeOpen] = useState(false);
  // The feedback ask in the corner: shown at most twice in total, only after a
  // good number of exports, and never while something else needs attention.
  // The rules are pure and live in shared/feedbackAsk.js; the state is kept in
  // settings (desktop) or localStorage (web) through services/feedbackAsk.js.
  // In dev builds the card can also be opened by hand.
  const [nudge, setNudge] = useState(null);
  // The tip card: once ever, after a few more exports than the ask, in the same corner and behind
  // the same rules — but never beside or right after the ask.
  const [tipNudge, setTipNudge] = useState(null);
  const nudgeShownSessionRef = useRef(false);
  // What's new, the update sheet or the usage notice was shown this session:
  // the ask waits for the next one.
  const sessionNoticeRef = useRef(false);
  useEffect(() => {
    if (sheet?.kind === "whatsNew" || sheet?.kind === "update") sessionNoticeRef.current = true;
  }, [sheet]);
  useEffect(() => {
    if (usageNoticeOpen) sessionNoticeRef.current = true;
  }, [usageNoticeOpen]);
  const runningVersion = updateState?.currentVersion
    || (typeof __AUTOCHART_VERSION__ === "string" ? __AUTOCHART_VERSION__ : "");
  // The context the ask rules need, read fresh each time they run.
  const askContextRef = useRef({});
  const anyBusy = queueRunning || projects.some((project) => project.busy);
  askContextRef.current = {
    busy: anyBusy,
    sheetOpen: Boolean(sheet) || usageNoticeOpen,
    setup: page === "setup",
    sessionBlocked: sessionNoticeRef.current,
    shownThisSession: nudgeShownSessionRef.current,
    release: (() => {
      const entry = WHATS_NEW.find((item) => item.version === runningVersion);
      return entry ? { version: entry.version, asksFeedback: entry.asksFeedback === true } : null;
    })(),
  };
  // It's only asked right after an export, so never at launch, before
  // What's new, the update sheet or the usage notice had their turn. The ask
  // goes first; the tip is checked only when it didn't show. The export that
  // counted is itself busy until it returns, so the check waits for the app
  // to settle. Either card showing ends this session's cards.
  const [askPending, setAskPending] = useState(0);
  useEffect(() => subscribeFeedbackAsk(() => setAskPending((n) => n + 1)), []);
  useEffect(() => {
    if (!askPending || anyBusy) return;
    setAskPending(0);
    (async () => {
      const show = await maybeShowAsk(() => askContextRef.current).catch(() => false);
      if (show) {
        nudgeShownSessionRef.current = true;
        setNudge({});
        setTipNudge(null);
        return;
      }
      const tip = await maybeShowTip(() => askContextRef.current).catch(() => false);
      if (tip) {
        nudgeShownSessionRef.current = true;
        setTipNudge({});
      }
    })();
  }, [askPending, anyBusy]);
  // A sheet or the usage notice opening closes them, as "not now" (the tip is
  // over for good either way — it showed once already).
  useEffect(() => {
    if (sheet || usageNoticeOpen) { setNudge(null); setTipNudge(null); }
  }, [sheet, usageNoticeOpen]);
  // Ignored: a card is open and the person changes page or opens a song
  // without touching it — it closes and counts as "not now".
  const lastNavRef = useRef({ page, activeProject });
  useEffect(() => {
    const last = lastNavRef.current;
    lastNavRef.current = { page, activeProject };
    if (last.page !== page || last.activeProject !== activeProject) {
      setNudge((current) => (current ? null : current));
      setTipNudge((current) => (current ? null : current));
    }
  }, [page, activeProject]);
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    window.__feedbackNudge = () => setNudge({});
    window.__tipNudge = () => setTipNudge({});
    return () => { delete window.__feedbackNudge; delete window.__tipNudge; };
  }, []);
  const usageNoticeAnsweredRef = useRef(false);
  useEffect(() => {
    if (isWebApp() || sheet || page === "setup") return undefined;
    if (usageNoticeAnsweredRef.current) return undefined;
    // An update is on its way (What's new / update sheet may still open).
    if (updatesAvailable() && !updateState) return undefined;
    let active = true;
    getAppSettings().then((settings) => {
      if (active && settings?.setupComplete && settings.usageNoticeSeen !== true) setUsageNoticeOpen(true);
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, [sheet, page, updateState]);

  const answerUsageNotice = (share) => {
    usageNoticeAnsweredRef.current = true;
    setUsageNoticeOpen(false);
    updateAppSettings(share === null
      ? { usageNoticeSeen: true }
      : { usageNoticeSeen: true, shareUsageCounts: share === true }).catch(() => {});
  };


  useEffect(() => {
    let active = true;
    getAppSettings()
      .then(async (settings) => {
        if (!active || !settings) return;
        if (["system", "light", "dark"].includes(settings.theme)) setThemePreference(settings.theme);
        if (settings.language) setLanguagePreference(settings.language, { fromSettings: true });
        if (settings.railCollapsed) setRailCollapsed(true);
        if (!settings.setupComplete && !isWebApp()) {
          const hasLocalLibrary = await browserHasLocalSongRecords();
          if (!active) return;
          if (!hasLocalLibrary) setPage("setup");
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    mainRef.current?.focus({ preventScroll: true });
  }, [page]);

  // Nothing is kept on the web: closing the tab with an unexported chart, or
  // while one is generating, asks first.
  const hasWorkToLose = () => hasUnexportedWork() || workspaceRef.current.projects.some((project) => project.busy);
  useEffect(() => {
    if (!isWebApp()) return undefined;
    const onBeforeUnload = (event) => {
      if (!hasWorkToLose()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // Closing the desktop app saves edits still waiting on their autosave.
  useEffect(() => {
    const appWindow = electronWindow();
    if (!appWindow?.onCloseRequest) return undefined;
    return appWindow.onCloseRequest(flushPendingSaves);
  }, []);

  // The web works on one song at a time, so opening another closes this one.
  const confirmCloseSong = async () => !hasWorkToLose()
    || askConfirm({
      title: t("Close this song?"),
      body: t("Anything you haven't exported will be lost."),
      confirmLabel: "Close song",
      danger: true,
    });

  // Web: the projects a new song replaces (running ones keep going), and the
  // memory they held.
  const closeIdleProjects = (projects) => {
    const closed = projects.filter((project) => !project.busy);
    closed.forEach((project) => project.songId && forgetProject(project.songId));
    return projects.filter((project) => project.busy);
  };

  useEffect(() => subscribeGenerationEvents(async (event) => {
    if (event?.type !== "project_saved") return;
    setLibraryRefresh((n) => n + 1);
    const project = workspaceRef.current.projects.find(item => item.songId === event.projectId);
    // A mounted run consumes its own result. After a renderer reload, recover
    // the saved take into an idle workspace that has no completion promise. A
    // take from the queue joins the open project on its own (useGenerateProject).
    if (!project || project.busy || queueSongRunning()) return;
    try {
      const record = await getSongRecord(event.projectId);
      if (!record) return;
      const payload = await recordToImported(record, { audioBuffer: project.importedSong?.audioBuffer });
      setWorkspace(current => ({ ...current, projects: current.projects.map(item =>
        item.key === project.key && item.songId === event.projectId && !item.busy
          ? { ...item, importedSong: payload } : item
      ) }));
    } catch (error) {
      console.warn("[generation] Could not refresh saved project:", error);
    }
  }), []);

  // Persist theme so it survives relaunches; ignore failures (browser preview).
  const handleSetTheme = (next) => {
    setThemePreference(next);
    updateAppSettings({ theme: next }).catch(() => {});
  };

  // Persist the rail's collapsed state so the desktop layout stays put.
  const handleToggleRail = () => {
    setRailCollapsed((prev) => {
      const next = !prev;
      updateAppSettings({ railCollapsed: next }).catch(() => {});
      return next;
    });
  };

  const handleImport = (data) => {
    const key = crypto.randomUUID();
    // Library loading is asynchronous: resolve against the current workspace,
    // not the project list captured before its media finished loading.
    setWorkspace((current) => {
      if (isWebApp()) {
        return { activeProject: key, projects: [...closeIdleProjects(current.projects), { key, songId: data.id, importedSong: data }] };
      }
      const existing = current.projects.find((project) => project.songId === data.id);
      return {
        activeProject: existing?.key || key,
        projects: existing
          ? current.projects
          : [...current.projects, { key, songId: data.id, importedSong: data }],
      };
    });
    setPage("generate");
  };

  // A new project, optionally started from a song dropped on the Library.
  const handleCreateSong = (file = null) => {
    const key = crypto.randomUUID();
    setWorkspace((current) => ({ projects: [...current.projects, { key, songId: null, importedSong: null, pendingFile: file }], activeProject: key }));
    setPage("generate");
  };

  // Song folders (or several song files) brought into an empty project. One
  // folder opens in that project's place; several songs import into the
  // Library, where the import can be undone, and the empty project stays as
  // it was.
  const handleOpenSongFolders = async (key, folders) => {
    if (folders.length > 1) {
      if (isWebApp()) throw new Error(t("That's more than one song. Open one at a time here."));
      setPage("library");
      startBulkImport(folders).catch((error) => console.warn("[import] Folder import failed:", error));
      return;
    }
    const folder = folders[0];
    const saved = await saveImportedSong(
      folder?.rbSource ? await importRbSongEntry(folder.rbSource) : await importSongFolder(folder.files)
    );
    const data = await recordToImported((await getSongRecord(saved.id)) || saved);
    // The web holds one song at a time: it opens the way Start opens one.
    if (isWebApp()) {
      handleImport(data);
      return;
    }
    setWorkspace((current) => {
      const rest = current.projects.filter((project) => project.key !== key);
      const existing = rest.find((project) => project.songId === data.id);
      if (existing) return { projects: rest, activeProject: existing.key };
      const next = crypto.randomUUID();
      return { projects: [...rest, { key: next, songId: data.id, importedSong: data }], activeProject: next };
    });
    setPage("generate");
  };

  // Start hands over the picked file; the new project reads it as if it had
  // been dropped on its stage.
  const handleStartSong = (file) => {
    const key = crypto.randomUUID();
    setWorkspace((current) => ({
      projects: [...closeIdleProjects(current.projects), { key, songId: null, importedSong: null, pendingFile: file }],
      activeProject: key,
    }));
    setPage("generate");
  };

  const handleSongTitle = useCallback((key, title) => {
    setWorkspace((current) => current.projects.some((project) => project.key === key && project.title !== title)
      ? { ...current, projects: current.projects.map((project) => project.key === key ? { ...project, title } : project) }
      : current);
  }, []);

  const handleProjectIdentified = (key, songId) => {
    setWorkspace((current) => ({ ...current, projects: current.projects.map((project) =>
      project.key === key ? { ...project, songId } : project
    ) }));
  };

  const handleGeneratedSong = (key, data) => {
    setWorkspace((current) => ({ ...current, projects: current.projects.map((project) =>
      // Saved now: its starting file is done with.
      project.key === key ? { ...project, songId: data.id, importedSong: data, pendingFile: null } : project
    ) }));
  };

  // A project deleted from the Library closes, and an empty one takes the
  // song's place in the rail.
  const handleProjectDeleted = (songId) => {
    setWorkspace((current) => {
      const rest = current.projects.filter((project) => project.songId !== songId);
      if (rest.length === current.projects.length) return current;
      if (rest.some((project) => project.key === current.activeProject)) return { ...current, projects: rest };
      const key = crypto.randomUUID();
      return { projects: [...rest, { key, songId: null, importedSong: null }], activeProject: key };
    });
  };

  const handleProjectBusyChange = useCallback((key, busy) => {
    setWorkspace((current) => {
      const next = current.projects.map((project) =>
        project.key === key && Boolean(project.busy) !== busy ? { ...project, busy } : project
      ).filter((project) => project.key === current.activeProject || project.busy);
      // Only the current workspace and background work need to hold audio and
      // chart data in memory. Completed background projects reopen from disk.
      return next.length === current.projects.length && next.every((project, i) => project === current.projects[i])
        ? current
        : { ...current, projects: next };
    });
  }, []);

  const handleLibrarySaved = () => {
    setLibraryRefresh((n) => n + 1);
  };

  // Library's Export > Video opens the song on the project page and asks the
  // project to open its video sheet.
  const handleLibraryVideoExport = async (songId) => {
    try {
      const rec = await getSongRecord(songId);
      if (!rec) return;
      const data = await recordToImported(rec);
      handleImport(data);
      setVideoRequest({ songId, seq: Date.now() });
    } catch (error) {
      console.warn("[video] Could not open the project:", error);
    }
  };

  const handleSetupDone = () => {
    setPage("generate");
  };

  return (
    <div className="ac-stage">
      <div
        className="ac-app"
        data-theme={theme}
        style={{ colorScheme: theme }}
        data-screen-label={"Autochart - " + page}
      >
        {page !== "setup" && <Rail
          theme={themePreference}
          setTheme={handleSetTheme}
          page={page}
          onNav={setPage}
          libFilter={libFilter}
          onLibFilter={(id) => {
            setLibFilter(id);
            setPage("library");
          }}
          libCounts={libCounts}
          collapsed={railCollapsed}
          onToggleCollapse={handleToggleRail}
          update={updateState}
          onUpdates={() => setSheet({ kind: "update" })}
          onFeedback={() => setSheet({ kind: "feedback" })}
          songTitle={projects.find((project) => project.key === activeProject)?.title || ""}
        />}
        <div className="ac-main" ref={mainRef} tabIndex="-1" aria-label={`${page} page`}>
          {page === "start" && <Start onSong={handleStartSong} onOpenChart={handleImport} onOpenSettings={() => setPage("settings")} confirmCloseSong={confirmCloseSong} />}
          {page === "library" && !isWebApp() && (
            <Library
              setPage={setPage}
              onImport={handleImport}
              onCreate={handleCreateSong}
              openProjectIds={projects.map((project) => project.songId).filter(Boolean)}
              busyProjectIds={projects.filter((project) => project.busy).map((project) => project.songId).filter(Boolean)}
              onProjectDeleted={handleProjectDeleted}
              refreshToken={libraryRefresh}
              theme={theme}
              filter={libFilter}
              onCounts={setLibCounts}
              onVideoExport={handleLibraryVideoExport}
            />
          )}
          {projects.map((project) => (
            <Generate
              key={project.key}
              workspaceKey={project.key}
              theme={theme}
              onBusyChange={handleProjectBusyChange}
              active={page === "generate" && activeProject === project.key}
              importedSong={project.importedSong}
              initialFile={project.pendingFile}
              onOpenSongFolders={(folders) => handleOpenSongFolders(project.key, folders)}
              onSongTitle={handleSongTitle}
              onSaved={handleLibrarySaved}
              onGeneratedSong={(data) => handleGeneratedSong(project.key, data)}
              onProjectIdentified={(songId) => handleProjectIdentified(project.key, songId)}
              onSetup={() => setPage("setup")}
              onOpenSettings={() => setPage("settings")}
              videoRequest={videoRequest && videoRequest.songId === project.songId ? videoRequest : null}
              onVideoRequestHandled={() => setVideoRequest(null)}
            />
          ))}
          {page === "settings" && <Settings setPage={setPage} />}
          {page === "setup" && <Setup onDone={handleSetupDone} />}
        </div>
        <ConfirmHost />
        {sheet?.kind === "update" && (
          <UpdateSheet
            state={updateState}
            busy={queueRunning || projects.some((project) => project.busy)}
            onClose={closeSheet}
            onWhatsNew={() => {
              if (updateState?.update && !updateState.dismissed) dismissUpdate().catch(() => {});
              setSheet({ kind: "whatsNew", since: "" });
            }}
          />
        )}
        {sheet?.kind === "whatsNew" && (
          <WhatsNewSheet
            entries={sheet.since
              ? whatsNewBetween(sheet.since, updateState?.currentVersion)
              : whatsNewBetween("0.0.0", updateState?.currentVersion).slice(0, 1)}
            onClose={closeSheet}
          />
        )}
        {sheet?.kind === "feedback" && (
          <FeedbackSheet
            version={updateState?.currentVersion}
            initialText={sheet.text || ""}
            onClose={closeSheet}
            onSent={() => { markFeedbackSent().catch(() => {}); }}
          />
        )}
        {nudge && !sheet && !usageNoticeOpen && (
          <FeedbackNudge
            onMore={(text) => {
              setNudge(null);
              setSheet({ kind: "feedback", text });
            }}
            onLater={() => setNudge(null)}
            onNever={() => {
              setNudge(null);
              markNeverAskAgain().catch(() => {});
            }}
            onSent={() => { markFeedbackSent().catch(() => {}); }}
          />
        )}
        {tipNudge && !nudge && !sheet && !usageNoticeOpen && (
          <TipNudge onClose={() => setTipNudge(null)} />
        )}
        {usageNoticeOpen && !sheet && page !== "setup" && (
          <UsageNoticeSheet onAnswer={answerUsageNotice} />
        )}
      </div>
    </div>
  );
}
