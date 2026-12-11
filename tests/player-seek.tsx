import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Feed } from "../src/features/feed";
import { AppProvider, useStore } from "../src/shared/model/store";
import { ToastHost } from "../src/shared/ui/ui";
import { api } from "../src/shared/api/api";
import "../src/index.css";
import { flushPlaybackLog, initPlaybackLog, playbackLogApi, setPlaybackLog } from "../src/shared/diagnostics/playbackDiagnostics";
import Settings from "../src/features/settings/Settings";
import Hls from "hls.js";
import Profile from "../src/features/account/Profile";
import LoginModal from "../src/features/account/LoginModal";
import { Player, VideoSurface } from "../src/features/playback";

// 仅将自定义媒体协议映射到本地测试服务器；播放器、HLS 和鼠标事件均使用真实实现。
const proxy = new URLSearchParams(location.search).get("proxy") || "http://127.0.0.1:17779";
const open = XMLHttpRequest.prototype.open;
const feedbackMode = new URLSearchParams(location.search).get("feedback");
const realPlay = api.play;
const pendingPlayback: ((value: unknown) => void)[] = [];
if (feedbackMode) Object.assign(window, { __TAURI_INTERNALS__: { async invoke(command: string) {
  if (command === "api_play") {
    if (feedbackMode === "hang") return new Promise(resolve => pendingPlayback.push(resolve));
    throw `HTTP ${feedbackMode === "auth" ? 401 : 403} fixture response`;
  }
  if (command === "debug_log" || command === "playback_log_write" || command === "set_text_interaction") return;
  throw new Error(`Unexpected fixture IPC: ${command}`);
} } });
XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, target: string | URL, async: boolean = true, user?: string | null, credential?: string | null) {
  const url = new URL(String(target), location.href);
  if (url.hostname === "hg.localhost" || (url.hostname === "localhost" && url.protocol === "hg:")) {
    target = `${proxy}${url.pathname}${url.search}`;
  }
  return open.call(this, method, target, async, user, credential);
};

const fixture = {
  rejectPlaybackApi: new URLSearchParams(location.search).has("api-failure"),
  seeks: [] as number[], errors: [] as string[],
  playCalls: [] as [number, number][],
  loadedItems: [] as [number, number][],
  setActive: (_active: boolean) => {},
  setMounted: (_mounted: boolean) => {},
  logs: [] as { event: string; data: Record<string, unknown> }[],
  setLogging: setPlaybackLog,
  flushLogs: flushPlaybackLog,
  rejectLoggingSave: false,
  pendingPlaybackCount: () => pendingPlayback.length,
  resolvePlayback: (index: number) => pendingPlayback[index]({ id: 991, ep_num: 1, video_url: "https://media.fixture.invalid/list.m3u8" }),
  pauseBuffering: () => testHls?.pauseBuffering(),
  resumeBuffering: () => testHls?.resumeBuffering(),
  suppressMediaRecovery: false,
  mediaRecoveryCalls: 0,
  stopForMediaFailure: () => { fixture.suppressMediaRecovery = true; testHls?.stopLoad(); },
  failMedia: () => testHls?.trigger(Hls.Events.ERROR, {
    type: Hls.ErrorTypes.MEDIA_ERROR,
    details: Hls.ErrorDetails.BUFFER_APPEND_ERROR,
    fatal: true,
    error: new Error("fixture media failure"),
  }),
  currentMedia: () => {
    const source = testHls?.url;
    const target = source && new URL(source).searchParams.get("u");
    return target ? Object.fromEntries(new URL(target).searchParams) : {};
  },
  engineState: () => ({ loading: testHls?.loadingEnabled, buffering: testHls?.bufferingEnabled, levels: testHls?.levels.length }),
};
let testHls: Hls | undefined;
const diagnosticTest = new URLSearchParams(location.search).has("diagnostics");
const legacyTest = new URLSearchParams(location.search).has("legacy");
const initiallyInactive = new URLSearchParams(location.search).has("inactive");
const delayedMount = new URLSearchParams(location.search).has("delayed-mount");
// issue #142 fit 回归：手机竖屏视口下按真实视口尺寸铺满播放面，
// 并跳过仅桌面端会成立的闲置进度条命中测试（移动端没有 .player-root.is-idle）。
const libraryTest = new URLSearchParams(location.search).has("library");
const portraitFitTest = new URLSearchParams(location.search).has("portrait-fit");
// 2.2.0 反馈回归：多集详情 + 下一集地址延迟解析，制造切集过渡期窗口。
// 延迟闸门由测试脚本在页面初始化时注入（window.__playGate）， harness 只消费。
const swipeEpTest = new URLSearchParams(location.search).has("swipe-ep");
const rotationKeepTest = new URLSearchParams(location.search).has("rotation-keep");
// Preview fixture: ambient glow is a player prop, so opt in without changing the store.
const ambientGlow = new URLSearchParams(location.search).get("ambient") === "on";
if (diagnosticTest) {
  // Test-only handle: exercise the real engine's public API without rewriting production modules.
  const attach = Hls.prototype.attachMedia;
  Hls.prototype.attachMedia = function (...args) { testHls = this; return attach.apply(this, args); };
  if (swipeEpTest || rotationKeepTest) {
    // Observe what enters the active player, not prefetch calls or private IDs in production logs.
    const loadSource = Hls.prototype.loadSource;
    Hls.prototype.loadSource = function (src) {
      const outer = new URL(src, location.href);
      const target = new URL(outer.searchParams.get("u") ?? outer.href, outer.href);
      if (target.searchParams.has("fixtureItem")) {
        fixture.loadedItems.push([Number(target.searchParams.get("fixtureItem")), Number(target.searchParams.get("ep"))]);
      }
      return loadSource.call(this, src);
    };
  }
  // Simulate a persistent decoder failure without detaching MSE or allowing
  // fresh buffers to reset the application's bounded recovery budget.
  const recoverMediaError = Hls.prototype.recoverMediaError;
  Hls.prototype.recoverMediaError = function () {
    fixture.mediaRecoveryCalls += 1;
    if (!fixture.suppressMediaRecovery) recoverMediaError.call(this);
  };
  const startLoad = Hls.prototype.startLoad;
  Hls.prototype.startLoad = function (...args) {
    if (!fixture.suppressMediaRecovery) startLoad.apply(this, args);
  };
  let enabled = false;
  playbackLogApi.status = async () => ({ enabled, path: "playback.log", error: null });
  playbackLogApi.set = async (on) => {
    if (fixture.rejectLoggingSave) throw new Error("fixture: disk unavailable");
    return { enabled: enabled = on, path: "playback.log", error: null };
  };
  playbackLogApi.write = async entries => {
    if (!enabled) return;
    fixture.logs.push(...entries);
    const collect = (window as typeof window & { collectPlaybackLogs?: (entries: typeof fixture.logs) => Promise<void> }).collectPlaybackLogs;
    await collect?.(entries);
  };
  playbackLogApi.exportFull = async () => {
    const content = fixture.logs.map(e => JSON.stringify(e)).join("\n");
    return { filename: "hghubx-logs-fixture.jsonl.txt", path: null, content, bytes: new TextEncoder().encode(content).length, lineCount: fixture.logs.length, truncated: false, nativeOpened: false };
  };
  api.lineState = async () => ({ base: "https://fixture.invalid", default: "https://fixture.invalid", fixed: [] });
  void initPlaybackLog();
}
Object.assign(window, { playerSeekFixture: fixture });
document.addEventListener("seeking", (e) => {
  if (e.target instanceof HTMLVideoElement) fixture.seeks.push(e.target.currentTime);
}, true);
window.addEventListener("error", (e) => fixture.errors.push(e.message));
api.boot = async () => ({ user: null, logged_in: false, base: "https://fixture.invalid", strict_security: true });
const titleFor = (id: number) => rotationKeepTest
  ? (id === 992 ? "Rotation target" : id === 993 ? "Third fixture" : "Seek fixture")
  : (id === 991 ? "Seek fixture" : "Other fixture");
api.play = async (id = 991, ep = 1) => {
  if (feedbackMode) return realPlay(id, ep);
  if (fixture.rejectPlaybackApi) throw new Error("fixture playback API unavailable");
  if (swipeEpTest || rotationKeepTest) {
    fixture.playCalls.push([id, ep]);
    const w = window as typeof window & { __playGate?: Promise<void>; __playGates?: Record<number, Promise<void>> };
    const gate = w.__playGates?.[ep] ?? (ep > 1 ? w.__playGate : undefined);
    if (gate) await gate;
  }
  const url = new URL("https://media.fixture.invalid/list.m3u8");
  if (libraryTest) {
    url.searchParams.set("video", String(id));
    url.searchParams.set("episode", String(ep));
  } else if (swipeEpTest || rotationKeepTest) {
    url.searchParams.set("fixtureItem", String(id));
    url.searchParams.set("ep", String(ep));
  }
  return { id, ep_num: ep, title: rotationKeepTest ? titleFor(id) : "Seek fixture", duration: 90, video_url: url.href };
};
api.video = async (id = 991) => ({
  id, title: libraryTest ? `Library ${id}` : titleFor(id), description: "", cover: "", tags: [], score: 0,
  episode_count: libraryTest || (swipeEpTest && id === 991) ? 3 : 1, total_episodes: libraryTest || (swipeEpTest && id === 991) ? 3 : 1,
  episodes: (libraryTest || (swipeEpTest && id === 991) ? [1, 2, 3] : [1]).map(ep_num => ({ ep_num, title: `ep${ep_num}`, duration: 90, status: 1 })),
  counts: { like: 0, collect: 0, comment: 0, hot: 0 },
  author: { id: 1, name: "Fixture" }, is_finished: true, is_original: 0,
});
function LibraryFixture() {
  const store = useStore();
  useEffect(() => { Object.assign(window, { libraryStore: store }); }, [store]);
  return <div className="plat-ios" style={{ position: "absolute", inset: 0 }}>
    {!store.stack.length && <Profile wide={false} />}
    {store.stack.map((page, index) => page.kind === "feed" && <Feed key={page.key}
      videoIds={page.videoIds} startIndex={page.index} startEp={page.startEp} startTime={page.startTime}
      title={page.title} mode="context" active={index === store.stack.length - 1}
      bottomInset={0} onBack={store.pop} />)}
  </div>;
}
function Fixture() {
  const [active, setActive] = useState(!initiallyInactive);
  const [mounted, setMounted] = useState(!delayedMount);
  const [settings, setSettings] = useState(false);
  fixture.setActive = setActive;
  fixture.setMounted = setMounted;
  return <AppProvider>
    <div data-player-fixture data-active={active} style={portraitFitTest
      ? { position: "relative", width: "100vw", height: "100vh" }
      : { position: "relative", width: 900, height: 540 }}>
      {mounted && (legacyTest
        ? <Player src="https://media.fixture.invalid/list.m3u8" autoPlay active={active} ambientGlow={ambientGlow} className="w-full h-full" diagnosticContext={{ video_id: 991, active }} />
        : delayedMount
          ? <VideoSurface src="https://media.fixture.invalid/list.m3u8" autoPlay active={active} ambientGlow={ambientGlow} className="w-full h-full" diagnosticContext={{ video_id: 991, active }} />
          : <Feed videoIds={rotationKeepTest ? [991, 992, 993] : swipeEpTest ? [991, 992] : [991]} startIndex={rotationKeepTest ? 1 : 0} mode="home" active={active} bottomInset={0} />)}
    </div>
    <button onClick={() => setActive((v) => !v)}>切换播放页激活状态</button>
    {diagnosticTest && <button onClick={() => setSettings(v => !v)}>诊断设置</button>}
    {settings && <div style={{ position: "relative", width: 900, height: 700 }}><Settings onBack={() => setSettings(false)} wide /></div>}
    {feedbackMode && <LoginModal />}
    <ToastHost />
  </AppProvider>;
}
createRoot(document.querySelector("#root")!).render(libraryTest ? <AppProvider><LibraryFixture /></AppProvider> : <Fixture />);

// 自动检查真正的浏览器命中测试，而非仅匹配 CSS 字符串。
async function checkIdleSeekTarget() {
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    const video = document.querySelector("video");
    const input = document.querySelector<HTMLInputElement>('input[aria-label="播放进度"]');
    if (video && input && video.currentTime > 0 && document.querySelector(".player-root.is-idle")) {
      const rect = input.getBoundingClientRect();
      if (document.elementFromPoint(rect.x + rect.width * .8, rect.y + rect.height / 2) !== input) {
        throw new Error("闲置进度条点击穿透到视频");
      }
      document.querySelector("#results")!.textContent = JSON.stringify({ passed: 1, failed: 0 });
      return;
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  throw new Error("等待播放或控制条隐藏超时");
}
if (!legacyTest && !initiallyInactive && !delayedMount && !portraitFitTest && !libraryTest && !feedbackMode) void checkIdleSeekTarget().catch((error) => {
  fixture.errors.push(String(error));
  document.querySelector("#results")!.textContent = JSON.stringify({ passed: 0, failed: 1, error: String(error) });
});
