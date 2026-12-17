// 影像创作工作台：门户首页（创作助手对话 + 四入口）/ 无限画布（五类节点、连线引用）/
// 3D 导演台 / 技能库 / 数据统计 / 外部模型 / 备份与回收站。
// 功能结构参照用户提供的「造梦影像实验室」资源包说明（作者：造梦先生）自研实现。
import {
createContext, useContext, useEffect, useMemo, useRef, useState,
type ChangeEvent, type PointerEvent as ReactPointerEvent
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 as sdkFileToBase64, bytesToBase64 } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { DirectorDesk } from "./Director";

const FIELDS = actionFields<typeof Actions>();

type Project = ApiResponse<typeof api, "listProjects">["projects"][number];
type NodeT = ApiResponse<typeof api, "getProject">["nodes"][number];
type EdgeT = ApiResponse<typeof api, "getProject">["edges"][number];
type SkillT = ApiResponse<typeof api, "listSkills">["skills"][number];
type MessageT = ApiResponse<typeof api, "chatList">["messages"][number];
type ChannelSettings = ApiResponse<typeof api, "getApiSettings">["chat"];
type NodeKind = NodeT["kind"];

const KIND_LABEL: Record<NodeKind, string> = {
  text: "文本", image: "图片", video: "视频", audio: "音频", director: "导演台",
};
const STATUS_LABEL: Record<NodeT["status"], string> = {
  idle: "待生成", pending: "生成中", done: "已完成", failed: "失败",
};

const NotifyCtx = createContext<(msg: string) => void>(() => undefined);
const useNotify = () => useContext(NotifyCtx);

function fmtTime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" }) +
      " " + d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function parseSettings(node: NodeT): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(node.settingsJson || "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
}
function settingStr(s: Record<string, unknown>, key: string, fallback = ""): string {
  const v = s[key];
  return typeof v === "string" && v ? v : fallback;
}

async function fileToBase64(file: File): Promise<string> {
  return (await sdkFileToBase64(file)).dataBase64;
}
/** 把图片文件/地址转成 JPEG base64（限边长），供提示词反推与对话附件。 */
async function imageToJpegBase64(source: File | string, maxSide = 1280): Promise<string> {
  const url = typeof source === "string" ? source : URL.createObjectURL(source);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片读取失败。"));
      el.src = url;
    });
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = canvas.getContext("2d");
    if (!g) throw new Error("无法处理图片。");
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.86).split(",")[1] ?? "";
  } finally {
    if (typeof source !== "string") URL.revokeObjectURL(url);
  }
}

// ---------- 导出备份（含媒体本体） ----------
// 每个环节都有超时：项目/导演台读取超时就跳过，媒体连续无字节或总时长超限就放弃该文件，
// 失败项逐条记录并继续打包其余内容，绝不无限卡在某一个文件上；全程回报进度，可取消。
interface SkippedMedia { project: string; title: string; kind: string; reason: string }
interface ExportState {
  phase: "loading" | "media" | "packing" | "done" | "failed" | "cancelled";
  message: string;
  done: number; total: number; mediaOk: number;
  skipped: SkippedMedia[];
  downloadUrl?: string; filename?: string; sizeBytes?: number;
}
const EXPORT_PROJECT_TIMEOUT_MS = 20_000;
const EXPORT_DIRECTOR_TIMEOUT_MS = 15_000;
const EXPORT_MEDIA_STALL_MS = 20_000; // 连续这么久没收到字节，判定该媒体取不到
const EXPORT_MEDIA_TOTAL_MS = 180_000; // 单个媒体最长等待
const EXPORT_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const EXPORT_CONCURRENCY = 3;

class ExportTimeoutError extends Error {}
class ExportCancelledError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new ExportTimeoutError(label)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e: unknown) => { window.clearTimeout(t); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}
function throwIfExportCancelled(signal: AbortSignal) {
  if (signal.aborted) throw new ExportCancelledError("已取消导出。");
}
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function exportErrorReason(e: unknown): string {
  if (e instanceof ExportTimeoutError) return `${e.message}，已跳过`;
  if (e instanceof Error && e.message) return `${e.message}，已跳过`;
  return "读取失败，已跳过";
}

/** 取单个媒体并转 base64：流式读取，卡住（无字节）或总时长超限即放弃；网络错误自动重试一次。 */
async function fetchMediaBase64(
  url: string, signal: AbortSignal, onBytes: (delta: number) => void,
): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfExportCancelled(signal);
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    signal.addEventListener("abort", onOuterAbort, { once: true });
    let timeoutReason = "";
    let stallTimer = 0;
    const armStallTimer = () => {
      window.clearTimeout(stallTimer);
      stallTimer = window.setTimeout(() => {
        timeoutReason = `读取超时（${EXPORT_MEDIA_STALL_MS / 1000} 秒没收到数据）`;
        controller.abort();
      }, EXPORT_MEDIA_STALL_MS);
    };
    const totalTimer = window.setTimeout(() => {
      timeoutReason = `读取超时（单个文件超过 ${EXPORT_MEDIA_TOTAL_MS / 1000} 秒）`;
      controller.abort();
    }, EXPORT_MEDIA_TOTAL_MS);
    armStallTimer();
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        const err = new Error(`读取失败（HTTP ${res.status}）`) as Error & { retryable?: boolean };
        err.retryable = res.status >= 500;
        throw err;
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > EXPORT_MEDIA_MAX_BYTES) {
        throw new Error(`文件过大（${fmtBytes(declared)}），超过单文件 ${fmtBytes(EXPORT_MEDIA_MAX_BYTES)} 上限`);
      }
      const chunks: Uint8Array[] = [];
      let received = 0;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          armStallTimer();
          received += value.length;
          if (received > EXPORT_MEDIA_MAX_BYTES) {
            controller.abort();
            throw new Error(`文件过大（超过 ${fmtBytes(EXPORT_MEDIA_MAX_BYTES)}），超过单文件上限`);
          }
          chunks.push(value);
          onBytes(value.length);
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        received = buf.length;
        if (received > EXPORT_MEDIA_MAX_BYTES) {
          throw new Error(`文件过大（${fmtBytes(received)}），超过单文件 ${fmtBytes(EXPORT_MEDIA_MAX_BYTES)} 上限`);
        }
        chunks.push(buf);
        onBytes(received);
      }
      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) { bytes.set(c, offset); offset += c.length; }
      return bytesToBase64(bytes);
    } catch (e) {
      if (signal.aborted) throw new ExportCancelledError("已取消导出。");
      if (timeoutReason) throw new ExportTimeoutError(timeoutReason);
      const retryable = e instanceof TypeError || (e as { retryable?: boolean }).retryable === true;
      if (attempt === 0 && retryable) {
        await new Promise((r) => window.setTimeout(r, 800));
        continue;
      }
      throw e instanceof Error ? e : new Error("读取失败");
    } finally {
      window.clearTimeout(stallTimer);
      window.clearTimeout(totalTimer);
      signal.removeEventListener("abort", onOuterAbort);
    }
  }
  throw new Error("读取失败");
}

async function exportBackup(
  projects: Project[],
  report: (s: ExportState) => void,
  signal: AbortSignal,
): Promise<ExportState> {
  const skipped: SkippedMedia[] = [];
  let done = 0;
  let total = 0;
  let mediaOk = 0;
  let bytesRead = 0;
  let lastEmit = 0;
  const emit = (phase: ExportState["phase"], message: string, force = false, extra?: Partial<ExportState>): ExportState => {
    const state: ExportState = {
      phase, message, done, total, mediaOk, skipped: [...skipped], ...extra,
    };
    const t = Date.now();
    if (force || t - lastEmit >= 300) { lastEmit = t; report(state); }
    return state;
  };

  try {
    emit("loading", `正在读取项目（共 ${projects.length} 个）…`, true);
    const loaded: { project: Project; detail: ApiResponse<typeof api, "getProject"> }[] = [];
    for (let i = 0; i < projects.length; i++) {
      throwIfExportCancelled(signal);
      const p = projects[i]!;
      emit("loading", `正在读取项目 ${i + 1}/${projects.length}「${p.name}」…`, true);
      try {
        const detail = await withTimeout(
          api.getProject({ id: p.id }), EXPORT_PROJECT_TIMEOUT_MS,
          `项目读取超时（${EXPORT_PROJECT_TIMEOUT_MS / 1000} 秒没响应）`,
        );
        loaded.push({ project: p, detail });
      } catch (e) {
        if (e instanceof ExportCancelledError || signal.aborted) throw new ExportCancelledError("已取消导出。");
        skipped.push({ project: p.name, title: "（整个项目）", kind: "项目", reason: exportErrorReason(e) });
      }
    }
    if (loaded.length === 0) {
      throw new Error("项目读取失败，没有可导出的内容。检查网络后重试。");
    }

    interface OutNode {
      key: string; kind: NodeKind; x: number; y: number; w: number; h: number; z: number;
      title: string; prompt: string; content: string;
      settingsJson: string; mimeType: string | null;
      mediaBase64: string | null; directorDocJson: string | null;
    }
    const outProjects = loaded.map(({ project, detail }) => ({
      name: project.name,
      nodes: detail.nodes.map((n): OutNode => ({
        key: `n${n.id}`, kind: n.kind, x: n.x, y: n.y, w: n.w, h: n.h, z: n.z,
        title: n.title, prompt: n.prompt, content: n.content,
        settingsJson: n.settingsJson, mimeType: n.mimeType,
        mediaBase64: null, directorDocJson: null,
      })),
      edges: detail.edges.map((e) => ({ fromKey: `n${e.fromNodeId}`, toKey: `n${e.toNodeId}` })),
    }));

    interface Task { project: string; title: string; kind: string; run: () => Promise<void> }
    const tasks: Task[] = [];
    const mediaCache = new Map<string, Promise<string>>();
    loaded.forEach(({ project, detail }, pi) => {
      detail.nodes.forEach((n, ni) => {
        const out = outProjects[pi]!.nodes[ni]!;
        const title = n.title || KIND_LABEL[n.kind];
        if (n.mediaUrl) {
          const url = n.mediaUrl;
          tasks.push({
            project: project.name, title, kind: KIND_LABEL[n.kind],
            run: async () => {
              let pending = mediaCache.get(url);
              if (!pending) {
                pending = fetchMediaBase64(url, signal, (delta) => {
                  bytesRead += delta;
                  emit("media", `正在打包媒体 ${done}/${total} · 累计已读 ${fmtBytes(bytesRead)}`);
                });
                mediaCache.set(url, pending);
              }
              out.mediaBase64 = await pending;
              mediaOk++;
            },
          });
        } else if (n.blobKey) {
          total++;
          done++;
          skipped.push({
            project: project.name, title, kind: KIND_LABEL[n.kind],
            reason: "媒体地址取不到，已跳过（节点文案保留）",
          });
        }
        if (n.kind === "director") {
          tasks.push({
            project: project.name, title, kind: KIND_LABEL[n.kind],
            run: async () => {
              const scene = await withTimeout(
                api.getDirectorScene({ nodeId: n.id }), EXPORT_DIRECTOR_TIMEOUT_MS,
                `导演台场景读取超时（${EXPORT_DIRECTOR_TIMEOUT_MS / 1000} 秒没响应）`,
              );
              if (scene.docJson !== "{}") out.directorDocJson = scene.docJson;
            },
          });
        }
      });
    });
    total += tasks.length;
    emit("media",
      total > 0 ? `正在打包媒体 ${done}/${total}…` : "没有媒体文件，直接打包文案…", true);

    let nextTask = 0;
    const worker = async () => {
      for (;;) {
        throwIfExportCancelled(signal);
        const task = tasks[nextTask++];
        if (!task) return;
        try {
          await task.run();
        } catch (e) {
          if (e instanceof ExportCancelledError || signal.aborted) {
            throw new ExportCancelledError("已取消导出。");
          }
          skipped.push({
            project: task.project, title: task.title, kind: task.kind,
            reason: exportErrorReason(e),
          });
        } finally {
          done++;
          emit("media", `正在打包媒体 ${done}/${total} · 累计已读 ${fmtBytes(bytesRead)}`, true);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(EXPORT_CONCURRENCY, tasks.length) }, () => worker()),
    );
    throwIfExportCancelled(signal);

    emit("packing", "媒体打包完成，正在生成备份文件…", true);
    // 分片拼装，避免把整个备份（含大视频 base64）拼成一个巨型字符串
    const parts: string[] = [
      `{"format":${JSON.stringify("影像创作工作台备份 v1")},"exportedAt":${JSON.stringify(new Date().toISOString())},` +
      `"skippedMedia":${JSON.stringify(skipped)},"projects":[`,
    ];
    outProjects.forEach((p, pi) => {
      if (pi > 0) parts.push(",");
      parts.push(`{"name":${JSON.stringify(p.name)},"nodes":[`);
      p.nodes.forEach((n, ni) => {
        if (ni > 0) parts.push(",");
        parts.push(JSON.stringify(n));
      });
      parts.push(`],"edges":${JSON.stringify(p.edges)}}`);
    });
    parts.push("]}");
    const blob = new Blob(parts, { type: "application/json;charset=utf-8" });
    const downloadUrl = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const safeName = (s: string) => s.replace(/[\\/:*?"<>|]/g, "-").slice(0, 80) || "项目";
    const filename = projects.length === 1
      ? `备份-${safeName(projects[0]!.name)}-${stamp}.json`
      : `影像创作工作台备份-${stamp}.json`;
    // 先尝试自动下载；浏览器若拦下，面板里的下载按钮可手动点（不依赖这次自动触发）
    try {
      const a = document.createElement("a");
      a.href = downloadUrl; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
    } catch { /* 面板按钮兜底 */ }
    const summary = skipped.length === 0
      ? `备份已生成（${loaded.length} 个项目，${mediaOk} 个媒体全部打包），已开始下载。`
      : `备份已生成（${loaded.length} 个项目，${mediaOk} 个媒体打包成功，${skipped.length} 项取不到已跳过，文案和连线都在），已开始下载。`;
    return emit("done", summary, true, { downloadUrl, filename, sizeBytes: blob.size });
  } catch (e) {
    if (e instanceof ExportCancelledError || signal.aborted) {
      return emit("cancelled", "已取消导出，没有生成备份文件。", true);
    }
    return emit("failed", e instanceof Error ? e.message : "导出失败，请重试。", true);
  }
}

type View =
  | { name: "home" }
  | { name: "projects" }
  | { name: "canvas"; projectId: number }
  | { name: "skills" }
  | { name: "stats" }
  | { name: "settings" };

export function App() {
  const [view, setView] = useState<View>({ name: "home" });
  const [directorNode, setDirectorNode] = useState<{ id: number; title: string; projectId: number } | null>(null);
  const [toast, setToast] = useState("");
  const toastTimer = useRef<number | undefined>(undefined);
  const notify = (msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 4200);
  };

  const tabs: { key: View["name"]; label: string }[] = [
    { key: "home", label: "首页" },
    { key: "projects", label: "画布项目" },
    { key: "skills", label: "技能库" },
    { key: "stats", label: "数据" },
    { key: "settings", label: "外部模型" },
  ];

  return (
    <NotifyCtx.Provider value={notify}>
      <div className="flex h-dvh flex-col" style={{ background: "var(--bg)", color: "var(--text)" }}>
        <SafeAreaTopScrim backgroundColor="var(--bg)" />
        <header className="flex items-center gap-1.5 overflow-x-auto border-b px-3 py-2"
          style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
          <span className="mono mr-1 hidden flex-none text-xs font-bold tracking-widest sm:block"
            style={{ color: "var(--accent)" }}>
            STUDIO
          </span>
          {tabs.map((t) => (
            <button key={t.key} type="button"
              className={`nav-tab ${(view.name === t.key || (t.key === "projects" && view.name === "canvas")) ? "on" : ""}`}
              onClick={() => { setDirectorNode(null); setView({ name: t.key } as View); }}>
              {t.label}
            </button>
          ))}
          {view.name === "canvas" && (
            <span className="mono ml-auto hidden flex-none text-xs sm:block" style={{ color: "var(--dim)" }}>CANVAS</span>
          )}
        </header>

        <main className="min-h-0 flex-1">
          {directorNode ? (
            <DirectorDesk
              nodeId={directorNode.id}
              nodeTitle={directorNode.title}
              onClose={() => setDirectorNode(null)}
              onExportText={async (title, text) => {
                try {
                  const { node } = await api.createNode({
                    projectId: directorNode.projectId, kind: "text",
                    x: 120, y: 120, title, content: text, prompt: "",
                  });
                  await api.createEdge({
                    projectId: directorNode.projectId,
                    fromNodeId: directorNode.id, toNodeId: node.id,
                  }).catch(() => undefined);
                  notify(`已导出「${title}」到画布文本节点，并与导演台连线。`);
                  setDirectorNode(null);
                } catch (e) {
                  notify(e instanceof Error ? e.message : "导出失败。");
                }
              }}
            />
          ) : view.name === "home" ? (
            <HomeView go={setView} />
          ) : view.name === "projects" ? (
            <ProjectsView openProject={(id) => setView({ name: "canvas", projectId: id })} />
          ) : view.name === "canvas" ? (
            <CanvasView
              projectId={view.projectId}
              back={() => setView({ name: "projects" })}
              openDirector={(id, title) => setDirectorNode({ id, title, projectId: view.projectId })}
            />
          ) : view.name === "skills" ? (
            <SkillsView />
          ) : view.name === "stats" ? (
            <StatsView openProject={(id) => setView({ name: "canvas", projectId: id })} />
          ) : (
            <SettingsView />
          )}
        </main>

        {toast && (
          <div role="status" className="fixed bottom-safe-offset-4 left-1/2 z-50 max-w-[92vw] -translate-x-1/2 rounded-xl px-4 py-2.5 text-sm shadow-lg"
            style={{ background: "var(--text)", color: "var(--bg)" }}>
            {toast}
          </div>
        )}
      </div>
    </NotifyCtx.Provider>
  );
}

// ---------------- 门户首页 ----------------
function HomeView({ go }: { go: (v: View) => void }) {
  const notify = useNotify();
  const queryClient = useQueryClient();
  const projects = useQuery({ queryKey: ["projects"], queryFn: () => api.listProjects({}) });
  const active = (projects.data?.projects ?? []).filter((p) => !p.deletedAt);
  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState("");
  const create = useMutation({
    mutationFn: (name: string) => api.createProject({ name }),
    onSuccess: ({ project }) => {
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
      go({ name: "canvas", projectId: project.id });
    },
    onError: (e) => notify(e instanceof Error ? e.message : "创建失败。"),
  });

  const entries: { title: string; desc: string; mark: string; action: () => void }[] = [
    { title: "创作画布", desc: "无限画布 · 五类节点 · 连线引用 · 导演台", mark: "画布", action: () => go({ name: "projects" }) },
    { title: "技能库", desc: "把分镜/提示词指令存成技能，对话时勾选生效", mark: "技能", action: () => go({ name: "skills" }) },
    { title: "创作数据", desc: "项目、节点、连线与生成的真实计数", mark: "数据", action: () => go({ name: "stats" }) },
    { title: "外部模型", desc: "对话/生图/生视频/配音四条自备接口通道", mark: "模型", action: () => go({ name: "settings" }) },
  ];

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 pb-10 pt-6">
        <h1 className="text-2xl font-bold leading-tight sm:text-3xl">
          把剧本、分镜、画面和机位，<br className="sm:hidden" />摆在同一张画布上。
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          先和创作助手聊出想法，再进画布把文本、图片、视频、音频、导演台节点连起来生成；
          导演台里摆人物与机位、排分镜时间轴，一键导出分镜表。
        </p>

        <div className="card mt-5 flex h-[540px] flex-col overflow-hidden sm:h-[450px]">
          <div className="flex items-center gap-2 border-b px-4 py-2.5" style={{ borderColor: "var(--border)" }}>
            <span className="status-dot" style={{ background: "var(--accent)" }} />
            <strong className="text-sm">创作助手</strong>
            <span className="mono text-xs" style={{ color: "var(--dim)" }}>AGENT</span>
          </div>
          <ChatPanel scope="portal" compact={false} />
        </div>

        <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {entries.map((e) => (
            <button key={e.title} type="button" onClick={e.action}
              className="card p-4 text-left transition-transform hover:-translate-y-0.5"
              aria-label={`打开${e.title}`}>
              <span className="mono text-xs font-bold tracking-widest" style={{ color: "var(--accent)" }}>{e.mark}</span>
              <div className="mt-1.5 font-semibold">{e.title}</div>
              <div className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{e.desc}</div>
            </button>
          ))}
        </div>

        <div className="mt-7 flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold">最近项目</h2>
          <form className="ml-auto flex gap-2" onSubmit={(ev) => {
            ev.preventDefault();
            if (!newName.trim()) { setNameError("先给新项目起个名字。"); return; }
            setNameError("");
            create.mutate(newName.trim());
          }}>
            <input {...FIELDS.createProject.name} aria-label="新项目名称" className="input" style={{ width: 190 }}
              placeholder="新项目名称，如：戈壁矿镇" value={newName}
              onChange={(e) => setNewName(e.target.value)} />
            <button type="submit" className="btn btn-primary" disabled={create.isPending}>新建并打开</button>
          </form>
          {nameError && <span role="alert" className="text-sm" style={{ color: "var(--danger)" }}>{nameError}</span>}
        </div>
        {projects.isPending ? (
          <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>正在加载项目…</p>
        ) : active.length === 0 ? (
          <div className="card mt-3 p-6 text-center text-sm" style={{ color: "var(--dim)" }}>
            还没有项目。起个名字新建第一个，进画布摆下第一个节点。
          </div>
        ) : (
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {active.slice(0, 6).map((p) => (
              <button key={p.id} type="button" className="card p-4 text-left"
                onClick={() => go({ name: "canvas", projectId: p.id })}
                aria-label={`打开项目 ${p.name}`}>
                <div className="truncate font-semibold">{p.name}</div>
                <div className="mono mt-1.5 text-xs" style={{ color: "var(--dim)" }}>
                  {p.nodeCount} 节点 · {p.edgeCount} 连线 · {fmtTime(p.lastOpenedAt)}
                </div>
              </button>
            ))}
          </div>
        )}

        <p className="mt-10 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          本工作台的功能结构参照「造梦影像实验室」资源包（作者：造梦先生）自研实现；
          项目、素材、技能与外部模型设置都由你自己创建与填写，部署后为空。
        </p>
      </div>
    </div>
  );
}

// ---------------- 项目列表 / 回收站 / 备份 ----------------
function ProjectsView({ openProject }: { openProject: (id: number) => void }) {
  const notify = useNotify();
  const queryClient = useQueryClient();
  const projects = useQuery({ queryKey: ["projects"], queryFn: () => api.listProjects({}) });
  const all = projects.data?.projects ?? [];
  const active = all.filter((p) => !p.deletedAt);
  const trashed = all.filter((p) => p.deletedAt);
  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState("");
  const [renameError, setRenameError] = useState("");
  const [editing, setEditing] = useState<{ id: number; name: string } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const importRef = useRef<HTMLInputElement | null>(null);
  const [exportState, setExportState] = useState<ExportState | null>(null);
  const [exportElapsed, setExportElapsed] = useState(0);
  const exportAbortRef = useRef<AbortController | null>(null);
  const exportStartedRef = useRef(0);
  const lastExportRef = useRef<Project[]>([]);
  const exportUrlRef = useRef<string | undefined>(undefined);
  const exporting = exportState !== null &&
    (exportState.phase === "loading" || exportState.phase === "media" || exportState.phase === "packing");

  useEffect(() => {
    if (!exporting) return;
    const t = window.setInterval(
      () => setExportElapsed(Math.floor((Date.now() - exportStartedRef.current) / 1000)), 500);
    return () => window.clearInterval(t);
  }, [exporting]);
  useEffect(() => () => {
    exportAbortRef.current?.abort();
    if (exportUrlRef.current) URL.revokeObjectURL(exportUrlRef.current);
  }, []);

  function startExport(list: Project[]) {
    if (exporting || list.length === 0) return;
    if (exportUrlRef.current) { URL.revokeObjectURL(exportUrlRef.current); exportUrlRef.current = undefined; }
    const controller = new AbortController();
    exportAbortRef.current = controller;
    exportStartedRef.current = Date.now();
    lastExportRef.current = list;
    setExportElapsed(0);
    void exportBackup(list, (s) => {
      if (s.downloadUrl) exportUrlRef.current = s.downloadUrl;
      setExportState(s);
    }, controller.signal).then((final) => {
      if (final.phase === "done" || final.phase === "failed") notify(final.message);
    });
  }
  function dismissExport() {
    if (exportUrlRef.current) { URL.revokeObjectURL(exportUrlRef.current); exportUrlRef.current = undefined; }
    setExportState(null);
  }

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["projects"] });
  const create = useMutation({
    mutationFn: (name: string) => api.createProject({ name }),
    onSuccess: ({ project }) => { invalidate(); openProject(project.id); },
    onError: (e) => notify(e instanceof Error ? e.message : "创建失败。"),
  });
  const rename = useMutation({
    mutationFn: (a: { id: number; name: string }) => api.renameProject(a),
    onSuccess: () => { invalidate(); setEditing(null); notify("已重命名。"); },
    onError: (e) => notify(e instanceof Error ? e.message : "重命名失败。"),
  });
  const trash = useMutation({
    mutationFn: (id: number) => api.deleteProject({ id }),
    onSuccess: () => { invalidate(); notify("已移入回收站，可随时恢复。"); },
    onError: (e) => notify(e instanceof Error ? e.message : "删除失败。"),
  });
  const restore = useMutation({
    mutationFn: (id: number) => api.restoreProject({ id }),
    onSuccess: () => { invalidate(); notify("项目已恢复。"); },
    onError: (e) => notify(e instanceof Error ? e.message : "恢复失败。"),
  });
  const purge = useMutation({
    mutationFn: (id: number) => api.permanentlyDeleteProject({ id }),
    onSuccess: () => { invalidate(); setConfirmPurge(null); notify("项目已彻底删除。"); },
    onError: (e) => notify(e instanceof Error ? e.message : "彻底删除失败。"),
  });

  async function onImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      const text = await file.text();
      const result = await api.importBackup({ dataJson: text });
      notify(result.note);
      invalidate();
    } catch (err) {
      notify(err instanceof Error ? err.message : "导入失败，确认选的是工作台导出的备份文件。");
    } finally { setBusy(false); }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 pb-10 pt-6">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-bold">画布项目</h1>
          <span className="mono text-xs" style={{ color: "var(--dim)" }}>{active.length} 个项目</span>
          <div className="ml-auto flex flex-wrap gap-2">
            <button type="button" className="btn" disabled={busy || exporting || active.length === 0}
              onClick={() => startExport(active)}>
              {exporting ? "导出中…" : "导出全部备份（含媒体）"}
            </button>
            <button type="button" className="btn" disabled={busy || exporting} onClick={() => importRef.current?.click()}>
              导入备份
            </button>
            <input ref={importRef} type="file" accept=".json,application/json" className="hidden"
              aria-label="选择备份文件导入" onChange={onImportFile} />
          </div>
        </div>

        {exportState && (
          <section className="card mt-4 p-4" aria-label="导出备份进度">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">导出备份</h2>
              <span className="mono text-xs" style={{ color: "var(--dim)" }}>
                {exportState.total > 0
                  ? `进度 ${exportState.done}/${exportState.total} · 媒体成功 ${exportState.mediaOk} · 跳过 ${exportState.skipped.length}`
                  : `跳过 ${exportState.skipped.length}`}
                {exporting ? ` · 已用时 ${exportElapsed} 秒` : ""}
              </span>
              <div className="ml-auto flex flex-wrap gap-2">
                {exporting && (
                  <button type="button" className="btn btn-sm"
                    onClick={() => exportAbortRef.current?.abort()}>
                    取消导出
                  </button>
                )}
                {(exportState.phase === "failed" || exportState.phase === "cancelled") && (
                  <button type="button" className="btn btn-sm btn-primary"
                    onClick={() => startExport(lastExportRef.current)}>
                    重试导出
                  </button>
                )}
                {!exporting && (
                  <button type="button" className="btn btn-sm" onClick={dismissExport}>关闭</button>
                )}
              </div>
            </div>
            <div className="mt-3 h-2 overflow-hidden rounded-full" style={{ background: "var(--surface-2)" }}
              role="progressbar" aria-label="导出进度" aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={exportState.phase === "done" ? 100
                : exportState.total > 0 ? Math.round((exportState.done / exportState.total) * 100)
                : exportState.phase === "packing" ? 95 : 5}>
              <div className="h-full rounded-full transition-all" style={{
                background: exportState.phase === "failed" ? "var(--danger)" : "var(--accent)",
                width: `${exportState.phase === "done" ? 100
                  : exportState.total > 0 ? Math.max(3, (exportState.done / exportState.total) * 100)
                  : exportState.phase === "packing" ? 95 : 5}%`,
              }} />
            </div>
            <p className="mt-2 text-sm" aria-live="polite">{exportState.message}</p>
            {exportState.phase === "done" && exportState.downloadUrl && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <a className="btn btn-primary" href={exportState.downloadUrl}
                  download={exportState.filename ?? "影像创作工作台备份.json"}>
                  下载备份文件{exportState.sizeBytes ? `（${fmtBytes(exportState.sizeBytes)}）` : ""}
                </a>
                <span className="text-xs" style={{ color: "var(--dim)" }}>
                  已尝试自动下载；没看到下载的话，点这个按钮。文件落在设备的下载文件夹里。
                  {exportState.sizeBytes && exportState.sizeBytes > 85 * 1024 * 1024
                    ? " 文件较大，之后导入时可能超过导入上限。" : ""}
                </span>
              </div>
            )}
            {exportState.skipped.length > 0 && (
              <div className="mt-3">
                <p className="text-xs font-semibold" style={{ color: "var(--dim)" }}>
                  取不到、已跳过的（{exportState.skipped.length} 项，节点文案和连线仍在备份里）：
                </p>
                <ul className="mt-1 max-h-36 overflow-y-auto text-xs" style={{ color: "var(--dim)" }}>
                  {exportState.skipped.map((s, i) => (
                    <li key={i} className="py-0.5">
                      「{s.title}」（{s.kind} · {s.project}）：{s.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {exporting && (
              <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>
                取不到的媒体会自动跳过，不会卡住整个导出；大视频打包需要一些时间，进度会一直更新。
              </p>
            )}
          </section>
        )}

        <form className="card mt-4 flex flex-wrap gap-2 p-3" onSubmit={(ev) => {
          ev.preventDefault();
          if (!newName.trim()) { setNameError("先给新项目起个名字。"); return; }
          setNameError("");
          create.mutate(newName.trim()); setNewName("");
        }}>
          <input {...FIELDS.createProject.name} aria-label="新项目名称" className="input" style={{ flex: "1 1 220px" }}
            placeholder="新项目名称，如：第七条命 · 第一集" value={newName}
            onChange={(e) => setNewName(e.target.value)} />
          <button type="submit" className="btn btn-primary" disabled={create.isPending}>新建项目</button>
          {nameError && <span role="alert" className="w-full text-sm" style={{ color: "var(--danger)" }}>{nameError}</span>}
        </form>

        {projects.isPending ? (
          <p className="mt-6 text-sm" style={{ color: "var(--dim)" }}>正在加载…</p>
        ) : active.length === 0 ? (
          <div className="card mt-4 p-8 text-center text-sm" style={{ color: "var(--dim)" }}>
            还没有项目。新建一个，进画布开始摆节点；也可以导入之前导出的备份。
          </div>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {active.map((p) => (
              <div key={p.id} className="card flex flex-col p-4">
                {editing?.id === p.id ? (
                  <form className="flex gap-1.5" onSubmit={(ev) => {
                    ev.preventDefault();
                    if (!editing.name.trim()) { setRenameError("名字不能为空。"); return; }
                    setRenameError("");
                    rename.mutate({ id: p.id, name: editing.name.trim() });
                  }}>
                    <input {...FIELDS.renameProject.name} aria-label="项目新名称" className="input" autoFocus value={editing.name}
                      onChange={(e) => setEditing({ id: p.id, name: e.target.value })} />
                    <button type="submit" className="btn btn-sm btn-primary">存</button>
                    <button type="button" className="btn btn-sm" onClick={() => setEditing(null)}>取消</button>
                    {renameError && <span role="alert" className="w-full text-sm" style={{ color: "var(--danger)" }}>{renameError}</span>}
                  </form>
                ) : (
                  <button type="button" className="text-left" onClick={() => openProject(p.id)}
                    aria-label={`打开项目 ${p.name}`}>
                    <div className="truncate text-base font-semibold">{p.name}</div>
                    <div className="mono mt-1.5 text-xs" style={{ color: "var(--dim)" }}>
                      {p.nodeCount} 节点 · {p.edgeCount} 连线
                    </div>
                    <div className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                      最近打开 {fmtTime(p.lastOpenedAt)}
                    </div>
                  </button>
                )}
                <div className="mt-3 flex gap-1.5 pt-1">
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => openProject(p.id)}>打开画布</button>
                  <button type="button" className="btn btn-sm" onClick={() => setEditing({ id: p.id, name: p.name })}>改名</button>
                  <button type="button" className="btn btn-sm" disabled={busy || exporting}
                    aria-label={`导出项目 ${p.name} 的备份`}
                    onClick={() => startExport([p])}>
                    {exporting ? "导出中…" : "导出"}
                  </button>
                  <button type="button" className="btn btn-sm btn-danger ml-auto" onClick={() => trash.mutate(p.id)}>
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {trashed.length > 0 && (
          <section className="mt-9">
            <h2 className="text-base font-semibold">回收站</h2>
            <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
              删除的项目先到这里，恢复后节点与连线原样回来；彻底删除才会真正清掉媒体文件。
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {trashed.map((p) => (
                <div key={p.id} className="card p-4" style={{ opacity: 0.85 }}>
                  <div className="truncate font-semibold">{p.name}</div>
                  <div className="mono mt-1 text-xs" style={{ color: "var(--dim)" }}>
                    {p.nodeCount} 节点 · 删除于 {fmtTime(p.deletedAt ?? 0)}
                  </div>
                  <div className="mt-3 flex gap-1.5">
                    <button type="button" className="btn btn-sm" onClick={() => restore.mutate(p.id)}>恢复</button>
                    {confirmPurge === p.id ? (
                      <>
                        <button type="button" className="btn btn-sm" style={{ background: "var(--danger)", color: "#fff", borderColor: "var(--danger)" }}
                          onClick={() => purge.mutate(p.id)}>确认彻底删除</button>
                        <button type="button" className="btn btn-sm" onClick={() => setConfirmPurge(null)}>算了</button>
                      </>
                    ) : (
                      <button type="button" className="btn btn-sm btn-danger ml-auto"
                        onClick={() => setConfirmPurge(p.id)}>彻底删除</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

// ---------------- 无限画布 ----------------
interface Viewport { x: number; y: number; scale: number }

function CanvasView({ projectId, back, openDirector }: {
  projectId: number;
  back: () => void;
  openDirector: (nodeId: number, title: string) => void;
}) {
  const notify = useNotify();
  const queryClient = useQueryClient();
  const projectQuery = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api.getProject({ id: projectId }),
    refetchInterval: (q) => {
      const nodes = q.state.data?.nodes ?? [];
      return nodes.some((n) => n.status === "pending") ? 6000 : false;
    },
  });
  const settingsQuery = useQuery({ queryKey: ["api-settings"], queryFn: () => api.getApiSettings({}) });
  const nodes = useMemo(() => projectQuery.data?.nodes ?? [], [projectQuery.data]);
  const edges = useMemo(() => projectQuery.data?.edges ?? [], [projectQuery.data]);

  const [vp, setVp] = useState<Viewport>({ x: 60, y: 40, scale: 0.9 });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<number | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [generating, setGenerating] = useState<Set<number>>(new Set());
  const [dragOffset, setDragOffset] = useState<{ id: number; dx: number; dy: number; w?: number; h?: number } | null>(null);
  const [connecting, setConnecting] = useState<{ fromId: number; x: number; y: number } | null>(null);
  const [armedFrom, setArmedFrom] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = useRef<{
    mode: "pan" | "node" | "resize" | "connect" | "pinch";
    nodeId?: number; startX: number; startY: number;
    origX: number; origY: number; origW: number; origH: number;
    vpStart: Viewport; pinchDist?: number; moved: boolean;
  } | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const replaceRef = useRef<HTMLInputElement | null>(null);
  const fittedRef = useRef(false);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["project", projectId] });
    void queryClient.invalidateQueries({ queryKey: ["projects"] });
  };
  const selected = nodes.find((n) => n.id === selectedId) ?? null;

  // 首次打开自动适配视图
  useEffect(() => {
    if (fittedRef.current || !projectQuery.data) return;
    fittedRef.current = true;
    if (nodes.length) fitView(nodes);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectQuery.data]);

  function fitView(list: NodeT[]) {
    const el = viewportRef.current;
    if (!el || list.length === 0) { setVp({ x: 60, y: 40, scale: 0.9 }); return; }
    const minX = Math.min(...list.map((n) => n.x));
    const minY = Math.min(...list.map((n) => n.y));
    const maxX = Math.max(...list.map((n) => n.x + n.w));
    const maxY = Math.max(...list.map((n) => n.y + n.h));
    const scale = Math.min(1.1, Math.max(0.18,
      Math.min(el.clientWidth / (maxX - minX + 160), el.clientHeight / (maxY - minY + 160))));
    setVp({
      scale,
      x: (el.clientWidth - (maxX - minX) * scale) / 2 - minX * scale,
      y: (el.clientHeight - (maxY - minY) * scale) / 2 - minY * scale,
    });
  }

  function centerWorld(): { x: number; y: number } {
    const el = viewportRef.current;
    const w = el?.clientWidth ?? 800;
    const h = el?.clientHeight ?? 600;
    return { x: (w / 2 - vp.x) / vp.scale, y: (h / 2 - vp.y) / vp.scale };
  }

  const createNodeMut = useMutation({
    mutationFn: (a: { kind: NodeKind }) => {
      const c = centerWorld();
      const cascade = (nodes.length % 6) * 42;
      return api.createNode({
        projectId, kind: a.kind,
        x: Math.round(c.x - 150 + cascade), y: Math.round(c.y - 120 + cascade),
      });
    },
    onSuccess: ({ node }) => { invalidate(); setSelectedId(node.id); },
    onError: (e) => notify(e instanceof Error ? e.message : "新建节点失败。"),
  });

  async function runGenerate(node: NodeT) {
    if (generating.has(node.id)) return;
    setGenerating((s) => new Set(s).add(node.id));
    try {
      let result: { ok: boolean; note: string };
      if (node.kind === "text") result = await api.generateText({ nodeId: node.id });
      else if (node.kind === "image") result = await api.generateImage({ nodeId: node.id });
      else if (node.kind === "video") result = await api.generateVideo({ nodeId: node.id });
      else if (node.kind === "audio") result = await api.generateAudio({ nodeId: node.id });
      else return;
      notify(result.ok ? (result.note || `「${node.title}」生成完成。`) : result.note);
    } catch (e) {
      notify(e instanceof Error ? e.message : "生成失败。");
    } finally {
      setGenerating((s) => { const next = new Set(s); next.delete(node.id); return next; });
      invalidate();
    }
  }

  async function handleUpload(file: File, replaceNodeId?: number) {
    const kind: NodeKind | null = file.type.startsWith("image/") ? "image"
      : file.type.startsWith("video/") ? "video"
      : file.type.startsWith("audio/") ? "audio" : null;
    if (!kind) { notify("只支持上传图片、视频或音频文件。"); return; }
    if (file.size > 30 * 1024 * 1024) { notify("文件超过 30MB，先压缩一下再传。"); return; }
    notify(`正在上传「${file.name}」…`);
    try {
      const dataBase64 = await fileToBase64(file);
      const c = centerWorld();
      const { node } = await api.uploadMedia({
        projectId, kind: kind as "image" | "video" | "audio",
        title: file.name.replace(/\.[^.]+$/, "").slice(0, 80),
        mimeType: file.type, dataBase64,
        x: Math.round(c.x - 160), y: Math.round(c.y - 140),
        nodeId: replaceNodeId,
      });
      invalidate();
      setSelectedId(node.id);
      notify(replaceNodeId ? "媒体已替换。" : `已上传为${KIND_LABEL[kind]}节点。`);
    } catch (e) {
      notify(e instanceof Error ? e.message : "上传失败。");
    }
  }

  // ----- 指针手势 -----
  function screenPos(e: ReactPointerEvent): { x: number; y: number } {
    const rect = viewportRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  }
  function onPointerDown(e: ReactPointerEvent) {
    const target = e.target as HTMLElement;
    if (target.closest("button, input, textarea, select, a, video, audio")) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      gestureRef.current = {
        mode: "pinch", startX: e.clientX, startY: e.clientY, origX: 0, origY: 0, origW: 0, origH: 0,
        vpStart: vp, moved: true,
        pinchDist: Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y),
      };
      setConnecting(null);
      return;
    }
    const portOut = target.closest<HTMLElement>("[data-port-out]");
    const resize = target.closest<HTMLElement>("[data-resize]");
    const nodeCard = target.closest<HTMLElement>("[data-node-id]");
    const pos = screenPos(e);
    if (portOut) {
      const fromId = Number(portOut.dataset.portOut);
      gestureRef.current = {
        mode: "connect", nodeId: fromId, startX: e.clientX, startY: e.clientY,
        origX: 0, origY: 0, origW: 0, origH: 0, vpStart: vp, moved: false,
      };
      setConnecting({ fromId, x: pos.x, y: pos.y });
      setSelectedId(fromId);
      return;
    }
    if (nodeCard) {
      const id = Number(nodeCard.dataset.nodeId);
      const node = nodes.find((n) => n.id === id);
      if (!node) return;
      // 已武装连线时，点目标节点完成连线
      if (armedFrom !== null && armedFrom !== id) {
        void connectNodes(armedFrom, id);
        setArmedFrom(null);
        return;
      }
      setSelectedId(id);
      setSelectedEdgeId(null);
      gestureRef.current = {
        mode: resize ? "resize" : "node", nodeId: id,
        startX: e.clientX, startY: e.clientY,
        origX: node.x, origY: node.y, origW: node.w, origH: node.h,
        vpStart: vp, moved: false,
      };
      return;
    }
    setSelectedId(null);
    setSelectedEdgeId(null);
    setArmedFrom(null);
    gestureRef.current = {
      mode: "pan", startX: e.clientX, startY: e.clientY, origX: 0, origY: 0, origW: 0, origH: 0,
      vpStart: vp, moved: false,
    };
  }
  function onPointerMove(e: ReactPointerEvent) {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gestureRef.current;
    if (!g) return;
    if (g.mode === "pinch" && pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const dist = Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
      if (g.pinchDist) {
        const scale = Math.min(2.4, Math.max(0.15, g.vpStart.scale * (dist / g.pinchDist)));
        setVp({ ...g.vpStart, scale });
      }
      return;
    }
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
    if (g.mode === "pan") {
      setVp({ ...g.vpStart, x: g.vpStart.x + dx, y: g.vpStart.y + dy });
    } else if (g.mode === "node" && g.nodeId) {
      setDragOffset({ id: g.nodeId, dx: dx / vp.scale, dy: dy / vp.scale });
    } else if (g.mode === "resize" && g.nodeId) {
      setDragOffset({
        id: g.nodeId, dx: 0, dy: 0,
        w: Math.max(190, g.origW + dx / vp.scale),
        h: Math.max(140, g.origH + dy / vp.scale),
      });
    } else if (g.mode === "connect") {
      const pos = screenPos(e);
      setConnecting((c) => (c ? { ...c, x: pos.x, y: pos.y } : c));
    }
  }
  async function onPointerUp(e: ReactPointerEvent) {
    pointersRef.current.delete(e.pointerId);
    const g = gestureRef.current;
    if (pointersRef.current.size > 0) return;
    gestureRef.current = null;
    if (!g) return;
    if (g.mode === "node" && g.nodeId && g.moved) {
      const dx = (e.clientX - g.startX) / vp.scale;
      const dy = (e.clientY - g.startY) / vp.scale;
      setDragOffset(null);
      await api.updateNode({ id: g.nodeId, x: Math.round(g.origX + dx), y: Math.round(g.origY + dy), z: Date.now() % 100000 })
        .catch(() => notify("位置保存失败。"));
      invalidate();
    } else if (g.mode === "resize" && g.nodeId && g.moved) {
      const w = Math.round(Math.max(190, g.origW + (e.clientX - g.startX) / vp.scale));
      const h = Math.round(Math.max(140, g.origH + (e.clientY - g.startY) / vp.scale));
      setDragOffset(null);
      await api.updateNode({ id: g.nodeId, w, h }).catch(() => notify("大小保存失败。"));
      invalidate();
    } else if (g.mode === "connect" && g.nodeId) {
      const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-node-id]");
      const targetId = el ? Number(el.dataset.nodeId) : null;
      setConnecting(null);
      if (targetId && targetId !== g.nodeId) {
        await connectNodes(g.nodeId, targetId);
        setArmedFrom(null);
      } else if (!g.moved) {
        setArmedFrom(g.nodeId);
        notify("连线已就绪：再点一下要参考它的目标节点。");
      }
    }
    setDragOffset(null);
  }

  async function connectNodes(fromId: number, toId: number) {
    try {
      const { note } = await api.createEdge({ projectId, fromNodeId: fromId, toNodeId: toId });
      const from = nodes.find((n) => n.id === fromId);
      const to = nodes.find((n) => n.id === toId);
      notify(note || `已连线：「${from?.title}」→「${to?.title}」，生成时将参考前者。`);
      invalidate();
    } catch (err) {
      notify(err instanceof Error ? err.message : "连线失败。");
    }
  }

  function effectiveNode(n: NodeT): NodeT {
    if (dragOffset && dragOffset.id === n.id) {
      return { ...n, x: n.x + dragOffset.dx, y: n.y + dragOffset.dy, w: dragOffset.w ?? n.w, h: dragOffset.h ?? n.h };
    }
    return n;
  }
  const effNodes = nodes.map(effectiveNode);
  const nodeById = new Map(effNodes.map((n) => [n.id, n]));
  const toScreen = (x: number, y: number) => ({ x: x * vp.scale + vp.x, y: y * vp.scale + vp.y });

  if (projectQuery.isPending) {
    return <div className="flex h-full items-center justify-center text-sm" style={{ color: "var(--dim)" }}>正在打开画布…</div>;
  }
  if (projectQuery.isError || !projectQuery.data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <p className="text-sm" style={{ color: "var(--dim)" }}>项目打开失败，可能已被删除。</p>
        <button type="button" className="btn" onClick={back}>返回项目列表</button>
      </div>
    );
  }
  const project = projectQuery.data.project;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 画布顶栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2"
        style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
        <button type="button" className="btn btn-sm" onClick={back} aria-label="返回项目列表">← 项目</button>
        <strong className="max-w-[40vw] truncate">{project.name}</strong>
        <span className="mono text-xs" style={{ color: "var(--dim)" }}>
          {nodes.length} 节点 · {edges.length} 连线
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" className="btn btn-sm" aria-label="缩小画布"
            onClick={() => setVp((v) => ({ ...v, scale: Math.max(0.15, v.scale * 0.85) }))}>－</button>
          <span className="mono w-12 text-center text-xs">{Math.round(vp.scale * 100)}%</span>
          <button type="button" className="btn btn-sm" aria-label="放大画布"
            onClick={() => setVp((v) => ({ ...v, scale: Math.min(2.4, v.scale * 1.18) }))}>＋</button>
          <button type="button" className="btn btn-sm" onClick={() => fitView(nodes)}>适配</button>
          <button type="button" className={`btn btn-sm ${chatOpen ? "btn-primary" : ""}`}
            onClick={() => setChatOpen((v) => !v)} aria-label="开关画布对话面板">
            对话
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1">
        {/* 节点工具条 */}
        <div className="absolute bottom-3 left-1/2 z-30 flex max-w-[97vw] -translate-x-1/2 flex-wrap justify-center gap-1.5 rounded-2xl border p-1.5 shadow-lg sm:bottom-auto sm:left-3 sm:top-3 sm:max-w-none sm:translate-x-0 sm:flex-col sm:flex-nowrap"
          style={{ background: "var(--surface)", borderColor: "var(--border)" }}>
          {(["text", "image", "video", "audio", "director"] as NodeKind[]).map((kind) => (
            <button key={kind} type="button" className="btn btn-sm"
              onClick={() => createNodeMut.mutate({ kind })}
              aria-label={`新建${KIND_LABEL[kind]}节点`}>
              ＋{KIND_LABEL[kind]}
            </button>
          ))}
          <button type="button" className="btn btn-sm" onClick={() => uploadRef.current?.click()}
            aria-label="上传图片视频或音频为节点">
            上传素材
          </button>
          <input ref={uploadRef} type="file" accept="image/*,video/*,audio/*" className="hidden"
            aria-label="选择要上传的素材文件"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void handleUpload(f); }} />
        </div>

        {/* 视口 */}
        <div
          ref={viewportRef}
          className="canvas-viewport min-w-0 flex-1"
          style={{ backgroundSize: `${26 * vp.scale}px ${26 * vp.scale}px`, backgroundPosition: `${vp.x}px ${vp.y}px` }}
          role="application"
          aria-label="无限画布：拖动空白平移，滚轮缩放，拖动节点移动，从节点右侧圆点拖到另一节点连线"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => void onPointerUp(e)}
          onPointerCancel={(e) => void onPointerUp(e)}
          onWheel={(e) => {
            const pos = screenPos(e as unknown as ReactPointerEvent);
            setVp((v) => {
              const scale = Math.min(2.4, Math.max(0.15, v.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
              const wx = (pos.x - v.x) / v.scale;
              const wy = (pos.y - v.y) / v.scale;
              return { scale, x: pos.x - wx * scale, y: pos.y - wy * scale };
            });
          }}
          onDoubleClick={(e) => {
            const target = e.target as HTMLElement;
            if (target.closest("[data-node-id]")) return;
            const pos = screenPos(e as unknown as ReactPointerEvent);
            const wx = (pos.x - vp.x) / vp.scale;
            const wy = (pos.y - vp.y) / vp.scale;
            void api.createNode({ projectId, kind: "text", x: Math.round(wx - 150), y: Math.round(wy - 60) })
              .then(({ node }) => { invalidate(); setSelectedId(node.id); })
              .catch(() => notify("新建节点失败。"));
          }}
        >
          {/* 连线层 */}
          <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
            {edges.map((edge) => {
              const from = nodeById.get(edge.fromNodeId);
              const to = nodeById.get(edge.toNodeId);
              if (!from || !to) return null;
              const a = toScreen(from.x + from.w, from.y + from.h / 2);
              const b = toScreen(to.x, to.y + to.h / 2);
              const bend = Math.max(40, Math.abs(b.x - a.x) * 0.45);
              const d = `M ${a.x} ${a.y} C ${a.x + bend} ${a.y}, ${b.x - bend} ${b.y}, ${b.x} ${b.y}`;
              const isSel = edge.id === selectedEdgeId;
              return (
                <g key={edge.id}>
                  <path d={d} fill="none" stroke="transparent" strokeWidth={18}
                    style={{ pointerEvents: "stroke", cursor: "pointer" }}
                    onPointerDown={(ev) => { ev.stopPropagation(); setSelectedEdgeId(edge.id); setSelectedId(null); }} />
                  <path d={d} fill="none"
                    stroke={isSel ? "var(--danger)" : "var(--accent)"}
                    strokeWidth={isSel ? 3.2 : 2.2} opacity={0.9} />
                  <circle cx={b.x} cy={b.y} r={4} fill={isSel ? "var(--danger)" : "var(--accent)"} />
                </g>
              );
            })}
            {connecting && (() => {
              const from = nodeById.get(connecting.fromId);
              if (!from) return null;
              const a = toScreen(from.x + from.w, from.y + from.h / 2);
              const bend = Math.max(40, Math.abs(connecting.x - a.x) * 0.45);
              return (
                <path d={`M ${a.x} ${a.y} C ${a.x + bend} ${a.y}, ${connecting.x - bend} ${connecting.y}, ${connecting.x} ${connecting.y}`}
                  fill="none" stroke="var(--teal)" strokeWidth={2.4} strokeDasharray="7 6" />
              );
            })()}
          </svg>

          {/* 节点层 */}
          <div className="absolute left-0 top-0" style={{
            transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.scale})`,
            transformOrigin: "0 0",
          }}>
            {effNodes.map((node) => (
              <NodeCard
                key={node.id}
                node={node}
                selected={node.id === selectedId}
                armed={armedFrom === node.id}
                generating={generating.has(node.id) || node.status === "pending"}
                onGenerate={() => void runGenerate(node)}
                onOpenDirector={() => openDirector(node.id, node.title)}
                onZoomImage={(url) => setLightbox(url)}
              />
            ))}
          </div>

          {nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-8">
              <div className="max-w-sm text-center">
                <div className="text-lg font-semibold">空画布</div>
                <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
                  用工具条新建文本、图片、视频、音频或导演台节点，或双击空白处建文本节点；
                  从节点右侧的圆点拖到另一个节点，就能连线引用。
                </p>
              </div>
            </div>
          )}

          {selectedEdgeId !== null && (
            <div className="absolute bottom-16 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-xl border px-3 py-2 shadow-lg sm:bottom-4"
              style={{ background: "var(--surface)", borderColor: "var(--border)" }}>
              <span className="text-sm">已选中连线</span>
              <button type="button" className="btn btn-sm btn-danger" onClick={() => {
                void api.deleteEdge({ id: selectedEdgeId })
                  .then(() => { setSelectedEdgeId(null); invalidate(); notify("连线已删除。"); })
                  .catch(() => notify("删除连线失败。"));
              }}>删除连线</button>
              <button type="button" className="btn btn-sm" onClick={() => setSelectedEdgeId(null)}>取消</button>
            </div>
          )}
          {armedFrom !== null && (
            <div className="absolute left-1/2 top-3 z-30 -translate-x-1/2 rounded-xl px-3 py-2 text-sm shadow-lg"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}>
              点一下目标节点完成连线，点空白取消
            </div>
          )}
        </div>

        {/* 检查器 */}
        {selected && (
          <NodeInspector
            key={selected.id}
            node={selected}
            nodes={nodes}
            edges={edges}
            settings={settingsQuery.data}
            generating={generating.has(selected.id)}
            onClose={() => setSelectedId(null)}
            onChanged={invalidate}
            onGenerate={(n) => void runGenerate(n)}
            onOpenDirector={() => openDirector(selected.id, selected.title)}
            onReplaceMedia={() => replaceRef.current?.click()}
            onSelectNode={setSelectedId}
          />
        )}
        <input ref={replaceRef} type="file" accept="image/*,video/*,audio/*" className="hidden"
          aria-label="选择替换媒体文件"
          onChange={(e) => {
            const f = e.target.files?.[0]; e.target.value = "";
            if (f && selected) void handleUpload(f, selected.id);
          }} />

        {/* 画布对话抽屉 */}
        {chatOpen && (
          <div className="absolute inset-x-0 bottom-0 z-40 flex h-[62%] flex-col border-t shadow-2xl sm:inset-x-auto sm:bottom-0 sm:right-0 sm:top-0 sm:h-auto sm:w-[380px] sm:border-l sm:border-t-0"
            style={{ background: "var(--surface)", borderColor: "var(--border)" }}>
            <div className="flex items-center gap-2 border-b px-4 py-2.5" style={{ borderColor: "var(--border)" }}>
              <strong className="text-sm">画布对话</strong>
              <span className="text-xs" style={{ color: "var(--dim)" }}>助手能看到当前画布节点</span>
              <button type="button" className="icon-btn ml-auto" aria-label="关闭画布对话" onClick={() => setChatOpen(false)}>✕</button>
            </div>
            <ChatPanel scope="canvas" projectId={projectId} compact />
          </div>
        )}
      </div>

      {lightbox && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,.86)" }}
          role="dialog" aria-label="图片大图查看" onClick={() => setLightbox(null)}>
          <img src={lightbox} alt="节点图片大图" className="max-h-full max-w-full rounded-xl object-contain" />
          <button type="button" className="btn absolute right-4 top-4" onClick={() => setLightbox(null)}>关闭</button>
        </div>
      )}
    </div>
  );
}

function NodeCard({ node, selected, armed, generating, onGenerate, onOpenDirector, onZoomImage }: {
  node: NodeT; selected: boolean; armed: boolean; generating: boolean;
  onGenerate: () => void; onOpenDirector: () => void; onZoomImage: (url: string) => void;
}) {
  const statusColor = node.status === "done" ? "#3d9970"
    : node.status === "pending" ? "var(--teal)"
    : node.status === "failed" ? "var(--danger)" : "var(--dim)";
  return (
    <div
      data-node-id={node.id}
      className={`node-card ${selected ? "selected" : ""} ${node.status === "pending" ? "pending" : ""}`}
      style={{ left: node.x, top: node.y, width: node.w, height: node.h, zIndex: selected ? 20 : 10 }}
      aria-label={`${KIND_LABEL[node.kind]}节点 ${node.title}`}
    >
      <div className="port port-in" aria-hidden="true" />
      <div className={`port port-out ${armed ? "armed" : ""}`} data-port-out={node.id}
        role="button" aria-label={`从「${node.title}」拖出连线`} title="拖到另一个节点连线引用" />
      <div className="node-head">
        <span className={`node-kind ${node.kind === "director" ? "director" : ""}`}>{KIND_LABEL[node.kind]}</span>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{node.title || "未命名"}</span>
        <span className={`status-dot ${node.status === "pending" ? "pulse-soft" : ""}`} style={{ background: statusColor }}
          title={STATUS_LABEL[node.status]} />
      </div>
      <div className="node-body">
        {node.kind === "text" && (
          node.content || node.prompt
            ? <div className="node-text">{node.content || node.prompt}</div>
            : <div className="node-empty">空文本节点<br />点选后在面板里写提示词或正文</div>
        )}
        {node.kind === "image" && (
          node.mediaUrl
            ? <img src={node.mediaUrl} alt={node.title || "图片节点"} draggable={false}
                onDoubleClick={() => onZoomImage(node.mediaUrl!)} />
            : <div className="node-empty">{generating ? "图片生成中…" : "还没有图片"}<br />{node.prompt ? node.prompt.slice(0, 60) : "写提示词后点生成，或上传素材"}</div>
        )}
        {node.kind === "video" && (
          node.mediaUrl
            ? <video src={node.mediaUrl} controls playsInline preload="metadata" aria-label={node.title || "视频节点"} />
            : <div className="node-empty">{generating ? "视频生成中，完成后自动落到这里…" : "还没有视频"}<br />{node.prompt ? node.prompt.slice(0, 60) : "写提示词后点生成，或上传素材"}</div>
        )}
        {node.kind === "audio" && (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-4">
            <div className="mono text-2xl" style={{ color: "var(--accent)" }}>♪</div>
            {node.mediaUrl
              ? <audio src={node.mediaUrl} controls className="w-full" aria-label={node.title || "音频节点"} />
              : <div className="text-center text-sm" style={{ color: "var(--dim)" }}>
                  {generating ? "配音生成中…" : "上传音频作参考，或写文本生成配音"}
                </div>}
          </div>
        )}
        {node.kind === "director" && (
          <div className="flex h-full flex-col p-3.5">
            <div className="node-text" style={{ padding: 0, flex: 1 }}>
              {node.content || "3D 导演台：摆舞台、加人物道具、设机位运镜、排分镜时间轴。"}
            </div>
            <button type="button" className="btn btn-sm btn-primary mt-2 w-full" onClick={onOpenDirector}>
              打开导演台
            </button>
          </div>
        )}
      </div>
      <div className="node-foot">
        <span className="min-w-0 flex-1 truncate">
          {node.statusNote || STATUS_LABEL[node.status]}
          {node.genSeconds ? ` · ${node.genSeconds.toFixed(1)}s` : ""}
        </span>
        {node.kind !== "director" && (
          <button type="button" className="btn btn-sm" disabled={generating} onClick={onGenerate}
            aria-label={`生成「${node.title}」`}>
            {generating ? "生成中" : node.kind === "audio" ? "配音" : "生成"}
          </button>
        )}
      </div>
      <div className="resize-handle" data-resize="1" aria-hidden="true"
        style={{ background: "linear-gradient(135deg, transparent 55%, var(--dim) 55%, var(--dim) 65%, transparent 65%, transparent 78%, var(--dim) 78%, var(--dim) 88%, transparent 88%)" }} />
    </div>
  );
}

// ---------------- 节点检查器 ----------------
function NodeInspector({ node, nodes, edges, settings, generating, onClose, onChanged, onGenerate, onOpenDirector, onReplaceMedia, onSelectNode }: {
  node: NodeT;
  nodes: NodeT[];
  edges: EdgeT[];
  settings: ApiResponse<typeof api, "getApiSettings"> | undefined;
  generating: boolean;
  onClose: () => void;
  onChanged: () => void;
  onGenerate: (node: NodeT) => void;
  onOpenDirector: () => void;
  onReplaceMedia: () => void;
  onSelectNode: (id: number | null) => void;
}) {
  const notify = useNotify();
  const [title, setTitle] = useState(node.title);
  const [prompt, setPrompt] = useState(node.prompt);
  const [content, setContent] = useState(node.content);
  const [nodeSettings, setNodeSettings] = useState<Record<string, unknown>>(() => parseSettings(node));
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [toolBusy, setToolBusy] = useState("");

  const incoming = edges.filter((e) => e.toNodeId === node.id);
  const outgoing = edges.filter((e) => e.fromNodeId === node.id);
  const titleOf = (id: number) => nodes.find((n) => n.id === id)?.title || `#${id}`;

  const channel: ChannelSettings | undefined = !settings ? undefined
    : node.kind === "image" ? settings.image
    : node.kind === "video" ? settings.video
    : node.kind === "audio" ? settings.voice
    : settings.chat;
  const extModels = channel?.models ?? [];

  async function save(): Promise<NodeT> {
    setSaving(true);
    try {
      const { node: saved } = await api.updateNode({
        id: node.id, title, prompt, content,
        settingsJson: JSON.stringify(nodeSettings),
      });
      onChanged();
      return saved;
    } finally { setSaving(false); }
  }
  async function saveAndGenerate() {
    const saved = await save().catch((e: unknown) => {
      notify(e instanceof Error ? e.message : "保存失败。");
      return null;
    });
    if (saved) onGenerate(saved);
  }
  function patchSetting(key: string, value: unknown) {
    setNodeSettings((s) => ({ ...s, [key]: value }));
  }

  async function describeFromMedia() {
    if (!node.mediaUrl) { notify("这个节点还没有图片可反推。"); return; }
    setToolBusy("describe");
    try {
      const dataBase64 = await imageToJpegBase64(node.mediaUrl);
      const result = await api.describeImage({ nodeId: node.id, dataBase64, mimeType: "image/jpeg" });
      notify(result.ok ? "反推提示词已落到右侧新文本节点。" : result.note);
      onChanged();
      if (result.node) onSelectNode(result.node.id);
    } catch (e) {
      notify(e instanceof Error ? e.message : "提示词反推失败。");
    } finally { setToolBusy(""); }
  }
  async function describeVideoFrame() {
    if (!node.mediaUrl) { notify("这个节点还没有视频。"); return; }
    setToolBusy("describe");
    try {
      const video = document.createElement("video");
      video.src = node.mediaUrl;
      video.muted = true; video.playsInline = true; video.crossOrigin = "anonymous";
      await new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error("视频读取失败。"));
      });
      video.currentTime = Math.min(0.6, (video.duration || 1) / 3);
      await new Promise<void>((resolve) => { video.onseeked = () => resolve(); });
      const canvas = document.createElement("canvas");
      canvas.width = Math.min(1280, video.videoWidth || 640);
      canvas.height = Math.round(canvas.width * ((video.videoHeight || 360) / (video.videoWidth || 640)));
      canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataBase64 = canvas.toDataURL("image/jpeg", 0.86).split(",")[1] ?? "";
      const result = await api.describeImage({ nodeId: node.id, dataBase64, mimeType: "image/jpeg" });
      notify(result.ok ? "已抽帧反推提示词，落到右侧新文本节点。" : result.note);
      onChanged();
      if (result.node) onSelectNode(result.node.id);
    } catch (e) {
      notify(e instanceof Error ? e.message : "抽帧反推失败。");
    } finally { setToolBusy(""); }
  }
  async function runImageTool(tool: "variation" | "upscale" | "outpaint" | "cutout") {
    await save().catch(() => undefined);
    setToolBusy(tool);
    try {
      const result = await api.imageTool({ nodeId: node.id, tool });
      notify(result.ok ? "加工结果已生成到右侧新节点，原图不动。" : result.note);
      onChanged();
      if (result.node) onSelectNode(result.node.id);
    } catch (e) {
      notify(e instanceof Error ? e.message : "图片加工失败。");
    } finally { setToolBusy(""); }
  }
  async function gridSplit(n: number) {
    if (!node.mediaUrl) return;
    setToolBusy("grid");
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("图片读取失败。"));
        el.src = node.mediaUrl!;
      });
      const cw = img.naturalWidth / n;
      const ch = img.naturalHeight / n;
      let made = 0;
      for (let row = 0; row < n; row++) {
        for (let col = 0; col < n; col++) {
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(cw); canvas.height = Math.round(ch);
          canvas.getContext("2d")?.drawImage(img, col * cw, row * ch, cw, ch, 0, 0, canvas.width, canvas.height);
          const dataBase64 = canvas.toDataURL("image/jpeg", 0.9).split(",")[1] ?? "";
          await api.uploadMedia({
            projectId: node.projectId, kind: "image",
            title: `${node.title || "图片"} 切片 ${row * n + col + 1}`,
            mimeType: "image/jpeg", dataBase64,
            x: Math.round(node.x + node.w + 60 + col * 300),
            y: Math.round(node.y + row * 300),
          });
          made++;
        }
      }
      notify(`宫格切图完成：${made} 张切片已摆到原图右侧。`);
      onChanged();
    } catch (e) {
      notify(e instanceof Error ? e.message : "宫格切图失败。");
    } finally { setToolBusy(""); }
  }

  return (
    <aside className="absolute inset-x-0 bottom-0 z-40 flex max-h-[72%] flex-col border-t shadow-2xl sm:inset-x-auto sm:bottom-0 sm:right-0 sm:top-0 sm:max-h-none sm:w-[360px] sm:border-l sm:border-t-0"
      style={{ background: "var(--surface)", borderColor: "var(--border)" }}
      aria-label={`节点面板 ${node.title}`}>
      <div className="flex items-center gap-2 border-b px-3.5 py-2.5" style={{ borderColor: "var(--border)" }}>
        <span className={`node-kind ${node.kind === "director" ? "director" : ""}`}>{KIND_LABEL[node.kind]}节点</span>
        <span className="mono text-xs" style={{ color: "var(--dim)" }}>
          {STATUS_LABEL[node.status]}{node.genSeconds ? ` · ${node.genSeconds.toFixed(1)}s` : ""}
        </span>
        <button type="button" className="icon-btn ml-auto" aria-label="关闭节点面板" onClick={onClose}>✕</button>
      </div>

      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-3.5">
        <div>
          <label className="label" htmlFor={`node-title-${node.id}`}>标题</label>
          <input {...FIELDS.updateNode.title} id={`node-title-${node.id}`} className="input" value={title}
            onChange={(e) => setTitle(e.target.value)} />
        </div>

        {node.kind === "director" ? (
          <>
            <div className="card p-3 text-sm leading-relaxed" style={{ whiteSpace: "pre-wrap" }}>
              {node.content || "打开导演台摆舞台、设机位、排分镜；保存后摘要会显示在这里。"}
            </div>
            <button type="button" className="btn btn-primary w-full" onClick={onOpenDirector}>
              打开 3D 导演台
            </button>
          </>
        ) : (
          <>
            <div>
              <label className="label" htmlFor={`node-prompt-${node.id}`}>
                {node.kind === "audio" ? "要念的文本（留空则念连进来的文本节点）" : "提示词"}
              </label>
              <textarea {...FIELDS.updateNode.prompt} id={`node-prompt-${node.id}`} className="textarea" rows={5}
                placeholder={node.kind === "text"
                  ? "如：把参考剧本拆成 8 个分镜，每镜写景别、画面、运镜、台词、时长"
                  : node.kind === "image"
                    ? "如：西北戈壁矿镇黄昏，锈红色矿井架，35mm 胶片颗粒，低饱和"
                    : node.kind === "video"
                      ? "如：镜头缓推，女孩推开老屋木门，门锁轻响，尘埃在斜光里浮动"
                      : "如：每年开学前一天，我都想先看看它们。"}
                value={prompt} onChange={(e) => setPrompt(e.target.value)} />
              {incoming.length > 0 && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <span className="text-xs" style={{ color: "var(--dim)" }}>引用：</span>
                  {incoming.map((e) => (
                    <button key={e.id} type="button" className="chip"
                      aria-label={`在提示词里引用 ${titleOf(e.fromNodeId)}`}
                      onClick={() => setPrompt((p) => `${p}${p && !p.endsWith(" ") ? " " : ""}@${titleOf(e.fromNodeId)} `)}>
                      @{titleOf(e.fromNodeId)}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {node.kind === "text" && (
              <div>
                <label className="label" htmlFor={`node-content-${node.id}`}>正文（生成结果落在这里，也可手写）</label>
                <textarea {...FIELDS.updateNode.content} id={`node-content-${node.id}`} className="textarea" rows={9}
                  value={content} onChange={(e) => setContent(e.target.value)}
                  placeholder="剧本、分镜、台词写在这里；连到图片/视频节点后会作为生成参考。" />
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5">
              {(node.kind === "image" || node.kind === "video") && (
                <div>
                  <label className="label" htmlFor={`node-aspect-${node.id}`}>画幅</label>
                  <select id={`node-aspect-${node.id}`} className="select"
                    value={settingStr(nodeSettings, "aspect", "16:9")}
                    onChange={(e) => patchSetting("aspect", e.target.value)}>
                    <option value="16:9">16:9 横屏</option>
                    <option value="9:16">9:16 竖屏</option>
                    <option value="1:1">1:1 方图</option>
                    <option value="4:3">4:3</option>
                  </select>
                </div>
              )}
              {node.kind === "image" && (
                <div>
                  <label className="label" htmlFor={`node-quality-${node.id}`}>画质</label>
                  <select id={`node-quality-${node.id}`} className="select"
                    value={settingStr(nodeSettings, "quality", "standard")}
                    onChange={(e) => patchSetting("quality", e.target.value)}>
                    <option value="standard">标准</option>
                    <option value="hd">高清</option>
                  </select>
                </div>
              )}
              {node.kind === "video" && (
                <div>
                  <label className="label" htmlFor={`node-duration-${node.id}`}>时长（秒）</label>
                  <input id={`node-duration-${node.id}`} type="number" min={3} max={30} className="input"
                    value={typeof nodeSettings.duration === "number" ? nodeSettings.duration : 5}
                    onChange={(e) => patchSetting("duration", Math.max(3, Math.min(30, Number(e.target.value) || 5)))} />
                </div>
              )}
              {node.kind === "audio" && (
                <div>
                  <label className="label" htmlFor={`node-voice-${node.id}`}>音色 voice</label>
                  <input id={`node-voice-${node.id}`} className="input" placeholder="alloy"
                    value={settingStr(nodeSettings, "voice")}
                    onChange={(e) => patchSetting("voice", e.target.value)} />
                </div>
              )}
              <div>
                <label className="label" htmlFor={`node-model-${node.id}`}>生成通道</label>
                <select id={`node-model-${node.id}`} className="select"
                  value={settingStr(nodeSettings, "model", "builtin")}
                  onChange={(e) => patchSetting("model", e.target.value)}>
                  <option value="builtin">内置通道（免配 Key）</option>
                  <option value="external">外部模型</option>
                </select>
              </div>
              {settingStr(nodeSettings, "model") === "external" && (
                <div>
                  <label className="label" htmlFor={`node-extmodel-${node.id}`}>外部模型名</label>
                  {extModels.length > 0 ? (
                    <select id={`node-extmodel-${node.id}`} className="select"
                      value={settingStr(nodeSettings, "extModel", channel?.model ?? "")}
                      onChange={(e) => patchSetting("extModel", e.target.value)}>
                      {extModels.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  ) : (
                    <input id={`node-extmodel-${node.id}`} className="input"
                      placeholder={channel?.model || "先到外部模型里填写"}
                      value={settingStr(nodeSettings, "extModel")}
                      onChange={(e) => patchSetting("extModel", e.target.value)} />
                  )}
                </div>
              )}
            </div>
            {settingStr(nodeSettings, "model") === "external" && channel && !channel.baseUrl && (
              <p className="text-xs" style={{ color: "var(--danger)" }}>
                外部通道还没填接口地址，先到顶部「外部模型」里设置。
              </p>
            )}
            {node.kind === "audio" && (
              <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                配音走外部配音通道；上传的音频则作为参考素材节点使用。
              </p>
            )}

            <div className="flex gap-2">
              <button type="button" className="btn flex-1" disabled={saving}
                onClick={() => void save().then(() => notify("节点已保存。")).catch((e: unknown) => notify(e instanceof Error ? e.message : "保存失败。"))}>
                {saving ? "保存中…" : "保存"}
              </button>
              <button type="button" className="btn btn-primary flex-1" disabled={generating}
                onClick={() => void saveAndGenerate()}>
                {generating ? "生成中…" : node.kind === "audio" ? "生成配音" : `生成${KIND_LABEL[node.kind]}`}
              </button>
            </div>

            {(node.kind === "image" || node.kind === "video" || node.kind === "audio") && (
              <div className="flex flex-wrap gap-1.5">
                <button type="button" className="btn btn-sm" onClick={onReplaceMedia}>
                  {node.mediaUrl ? "替换媒体" : "上传媒体"}
                </button>
                {node.mediaUrl && (
                  <a className="btn btn-sm" href={node.mediaUrl} download={`${node.title || "media"}`}
                    aria-label={`下载「${node.title}」媒体文件`}>
                    下载文件
                  </a>
                )}
                {node.kind === "video" && settingStr(nodeSettings, "extTaskId") && (
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""}
                    onClick={() => {
                      setToolBusy("poll");
                      void api.pollExternalVideo({ nodeId: node.id })
                        .then((r) => { notify(r.note); onChanged(); })
                        .catch((e: unknown) => notify(e instanceof Error ? e.message : "查询失败。"))
                        .finally(() => setToolBusy(""));
                    }}>
                    查询外部进度
                  </button>
                )}
              </div>
            )}

            {node.kind === "image" && node.mediaUrl && (
              <div>
                <div className="label">图片加工（结果落到右侧新节点，原图不动）</div>
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void describeFromMedia()}>
                    {toolBusy === "describe" ? "反推中…" : "提示词反推"}
                  </button>
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void runImageTool("variation")}>变体</button>
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void runImageTool("upscale")}>高清重绘</button>
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void runImageTool("outpaint")}>扩图</button>
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void runImageTool("cutout")}>抠图</button>
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void gridSplit(2)}>宫格切图 2×2</button>
                  <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void gridSplit(3)}>3×3</button>
                </div>
              </div>
            )}
            {node.kind === "video" && node.mediaUrl && (
              <div>
                <div className="label">视频工具</div>
                <button type="button" className="btn btn-sm" disabled={toolBusy !== ""} onClick={() => void describeVideoFrame()}>
                  {toolBusy === "describe" ? "抽帧反推中…" : "抽帧提示词反推"}
                </button>
              </div>
            )}
          </>
        )}

        {(incoming.length > 0 || outgoing.length > 0) && (
          <div>
            <div className="label">连线引用</div>
            <div className="space-y-1.5">
              {incoming.map((e) => (
                <div key={e.id} className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">← 参考「{titleOf(e.fromNodeId)}」</span>
                  <button type="button" className="btn btn-sm" onClick={() => onSelectNode(e.fromNodeId)}>定位</button>
                  <button type="button" className="btn btn-sm btn-danger" aria-label={`删除与 ${titleOf(e.fromNodeId)} 的连线`}
                    onClick={() => void api.deleteEdge({ id: e.id }).then(onChanged).catch(() => notify("删除连线失败。"))}>
                    断开
                  </button>
                </div>
              ))}
              {outgoing.map((e) => (
                <div key={e.id} className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">→ 被「{titleOf(e.toNodeId)}」参考</span>
                  <button type="button" className="btn btn-sm" onClick={() => onSelectNode(e.toNodeId)}>定位</button>
                  <button type="button" className="btn btn-sm btn-danger" aria-label={`删除与 ${titleOf(e.toNodeId)} 的连线`}
                    onClick={() => void api.deleteEdge({ id: e.id }).then(onChanged).catch(() => notify("删除连线失败。"))}>
                    断开
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {node.statusNote && (
          <p className="text-xs leading-relaxed" style={{ color: node.status === "failed" ? "var(--danger)" : "var(--dim)" }}>
            {node.statusNote}
          </p>
        )}

        <div className="flex gap-2 border-t pt-3" style={{ borderColor: "var(--border)" }}>
          <button type="button" className="btn btn-sm" onClick={() => {
            void api.duplicateNode({ id: node.id })
              .then(({ node: copy }) => { onChanged(); onSelectNode(copy.id); notify("节点已复制。"); })
              .catch(() => notify("复制失败。"));
          }}>复制节点</button>
          {confirmDelete ? (
            <>
              <button type="button" className="btn btn-sm ml-auto"
                style={{ background: "var(--danger)", color: "#fff", borderColor: "var(--danger)" }}
                onClick={() => {
                  void api.deleteNode({ id: node.id })
                    .then(() => { onChanged(); onSelectNode(null); notify("节点已删除。"); })
                    .catch(() => notify("删除失败。"));
                }}>确认删除</button>
              <button type="button" className="btn btn-sm" onClick={() => setConfirmDelete(false)}>算了</button>
            </>
          ) : (
            <button type="button" className="btn btn-sm btn-danger ml-auto" onClick={() => setConfirmDelete(true)}>
              删除节点
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

// ---------------- 对话面板 ----------------
function ChatPanel({ scope, projectId, compact }: {
  scope: "portal" | "canvas";
  projectId?: number;
  compact: boolean;
}) {
  const notify = useNotify();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [skillIds, setSkillIds] = useState<number[]>([]);
  const [model, setModel] = useState<"builtin" | "external">("builtin");
  const [extModel, setExtModel] = useState("");
  const [attachment, setAttachment] = useState<{ dataBase64: string; preview: string } | null>(null);
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const messagesQuery = useQuery({
    queryKey: ["chat", scope, projectId ?? 0],
    queryFn: () => api.chatList({ scope, projectId, limit: 100 }),
  });
  const skillsQuery = useQuery({ queryKey: ["skills"], queryFn: () => api.listSkills({}) });
  const settingsQuery = useQuery({ queryKey: ["api-settings"], queryFn: () => api.getApiSettings({}) });
  const messages = messagesQuery.data?.messages ?? [];
  const enabledSkills = (skillsQuery.data?.skills ?? []).filter((s) => s.enabled);
  const extModels = settingsQuery.data?.chat.models ?? [];

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, sending]);

  async function send() {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    setText("");
    const att = attachment;
    setAttachment(null);
    try {
      const result = await api.chatSend({
        scope, projectId, text: value, skillIds, model, extModel,
        imageBase64: att?.dataBase64, imageMimeType: "image/jpeg",
      });
      if (!result.ok) notify(result.note);
      else if (result.usedSkills.length) notify(`本轮技能已生效：${result.usedSkills.join("、")}`);
    } catch (e) {
      notify(e instanceof Error ? e.message : "发送失败。");
      setText(value);
    } finally {
      setSending(false);
      void queryClient.invalidateQueries({ queryKey: ["chat", scope, projectId ?? 0] });
    }
  }

  const suggestions = scope === "portal"
    ? ["帮我把一个悬疑短片想法拆成 8 集大纲，每集结尾留钩子",
       "写一段文生视频提示词：戈壁矿镇黄昏，女孩推开老屋木门",
       "给我一份 30 秒竖屏短片的分镜模板"]
    : ["根据当前画布节点，帮我补全缺失的分镜",
       "把画布上的剧本拆成逐镜分镜表",
       "为每个图片节点写对应的文生视频提示词"];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="chat-scroll min-h-0 flex-1 space-y-3 px-4 py-3.5">
        {messagesQuery.isPending ? (
          <p className="text-sm" style={{ color: "var(--dim)" }}>正在加载对话…</p>
        ) : messages.length === 0 ? (
          <div>
            <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {scope === "portal"
                ? "聊创意、拆分镜、写提示词都可以。技能库里启用的技能，勾选或在输入框里 @技能名，本轮就会按它的指令回复。"
                : "助手能看到当前画布的节点与连线。让它拆分镜、补提示词，或点评现有节点。"}
            </p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {suggestions.map((s) => (
                <button key={s} type="button" className="chip" style={{ whiteSpace: "normal", textAlign: "left" }}
                  onClick={() => setText(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : messages.map((m: MessageT) => (
          <div key={m.id} className={`msg ${m.role === "user" ? "msg-user" : "msg-assistant"}`}>
            {m.attachments.map((a, i) => a.url && (
              <img key={i} src={a.url} alt="对话附图" className="mb-2 max-h-44 rounded-lg object-cover" />
            ))}
            {m.text}
            <div className="mono mt-1 text-right text-[11px] opacity-60">{fmtTime(m.createdAt)}</div>
          </div>
        ))}
        {sending && (
          <div className="msg msg-assistant pulse-soft">正在思考…</div>
        )}
      </div>

      <div className="border-t px-3.5 py-3" style={{ borderColor: "var(--border)" }}>
        {enabledSkills.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span className="text-xs" style={{ color: "var(--dim)" }}>本轮技能：</span>
            {enabledSkills.map((s) => (
              <button key={s.id} type="button" className={`chip ${skillIds.includes(s.id) ? "on" : ""}`}
                aria-label={`本轮${skillIds.includes(s.id) ? "取消" : "启用"}技能 ${s.name}`}
                onClick={() => setSkillIds((ids) => ids.includes(s.id) ? ids.filter((x) => x !== s.id) : [...ids, s.id])}>
                {s.name}
              </button>
            ))}
          </div>
        )}
        {attachment && (
          <div className="mb-2 flex items-center gap-2">
            <img src={attachment.preview} alt="待发送图片" className="h-12 w-12 rounded-lg object-cover" />
            <button type="button" className="btn btn-sm" onClick={() => setAttachment(null)}>移除图片</button>
          </div>
        )}
        <div className="flex items-end gap-2">
          <button type="button" className="icon-btn" aria-label="附一张图片" title="附一张图片"
            onClick={() => fileRef.current?.click()}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.6" />
              <path d="m5 17 4.5-4 3 2.5L16 12l3 3" />
            </svg>
          </button>
          <input ref={fileRef} type="file" accept="image/*" className="hidden" aria-label="选择对话附图"
            onChange={(e) => {
              const f = e.target.files?.[0]; e.target.value = "";
              if (!f) return;
              void imageToJpegBase64(f).then((dataBase64) => {
                setAttachment({ dataBase64, preview: `data:image/jpeg;base64,${dataBase64}` });
              }).catch(() => notify("图片读取失败。"));
            }} />
          <textarea
            {...FIELDS.chatSend.text}
            aria-label={scope === "portal" ? "给创作助手发消息" : "给画布助手发消息"}
            className="textarea" rows={compact ? 2 : 3} style={{ flex: 1 }}
            placeholder="说说你的想法…（@技能名 可调用技能）"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button type="button" className="btn btn-primary" disabled={sending || !text.trim()} onClick={() => void send()}>
            发送
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select aria-label="对话模型通道" className="select" style={{ width: 170, padding: "5px 9px", fontSize: 13 }}
            value={model} onChange={(e) => setModel(e.target.value as "builtin" | "external")}>
            <option value="builtin">内置模型</option>
            <option value="external">外部模型</option>
          </select>
          {model === "external" && (extModels.length > 0 ? (
            <select aria-label="外部对话模型" className="select" style={{ width: 190, padding: "5px 9px", fontSize: 13 }}
              value={extModel || settingsQuery.data?.chat.model || ""}
              onChange={(e) => setExtModel(e.target.value)}>
              {extModels.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          ) : (
            <span className="text-xs" style={{ color: "var(--dim)" }}>
              {settingsQuery.data?.chat.baseUrl ? `将用 ${settingsQuery.data.chat.model || "未填模型名"}` : "先到「外部模型」填对话通道"}
            </span>
          ))}
          {messages.length > 0 && (
            <button type="button" className="btn btn-sm btn-ghost ml-auto" onClick={() => {
              void api.clearChat({ scope, projectId })
                .then(() => queryClient.invalidateQueries({ queryKey: ["chat", scope, projectId ?? 0] }))
                .catch(() => notify("清空失败。"));
            }}>
              清空对话
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------- 技能库 ----------------
function SkillsView() {
  const notify = useNotify();
  const queryClient = useQueryClient();
  const skillsQuery = useQuery({ queryKey: ["skills"], queryFn: () => api.listSkills({}) });
  const skills = skillsQuery.data?.skills ?? [];
  const [editing, setEditing] = useState<SkillT | null>(null);
  const [form, setForm] = useState({ name: "", category: "", summary: "", body: "" });
  const [search, setSearch] = useState("");
  const [nameError, setNameError] = useState("");
  const mdRef = useRef<HTMLInputElement | null>(null);
  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["skills"] });

  const filtered = skills.filter((s) =>
    !search.trim() || `${s.name} ${s.category} ${s.summary}`.includes(search.trim()));

  async function saveSkill() {
    if (!form.name.trim()) { setNameError("技能要有名字，对话里靠它 @ 调用。"); return; }
    setNameError("");
    try {
      if (editing) {
        await api.updateSkill({ id: editing.id, ...form, name: form.name.trim() });
        notify("技能已更新。");
      } else {
        await api.createSkill({ ...form, name: form.name.trim() });
        notify("技能已存入技能库，对话时勾选或 @ 它即可生效。");
      }
      setEditing(null);
      setForm({ name: "", category: "", summary: "", body: "" });
      invalidate();
    } catch (e) {
      notify(e instanceof Error ? e.message : "保存技能失败。");
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 pb-10 pt-6">
        <h1 className="text-xl font-bold">技能库</h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          把影像制作的指令存成技能（名称、分类、简介、正文），带启用开关。
          对话时在「本轮技能」里勾上、或在输入框里 @技能名，那条技能的正文就作为本轮指令生效。
          也可以上传 .md 文件自动回填。
        </p>

        <div className="mt-5 grid gap-4 lg:grid-cols-[1fr_380px]">
          <section>
            <input aria-label="搜索技能" className="input" placeholder="搜索技能名称/分类/简介"
              value={search} onChange={(e) => setSearch(e.target.value)} />
            {skillsQuery.isPending ? (
              <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>正在加载…</p>
            ) : filtered.length === 0 ? (
              <div className="card mt-3 p-6 text-center text-sm" style={{ color: "var(--dim)" }}>
                {skills.length === 0
                  ? "技能库还是空的。在右侧写第一条，比如「分镜拆解」：正文写清拆镜的格式与要求。"
                  : "没有匹配的技能。"}
              </div>
            ) : (
              <div className="mt-3 space-y-2.5">
                {filtered.map((s) => (
                  <div key={s.id} className="card p-3.5" style={{ opacity: s.enabled ? 1 : 0.62 }}>
                    <div className="flex flex-wrap items-center gap-2">
                      <strong>{s.name}</strong>
                      {s.category && <span className="node-kind">{s.category}</span>}
                      <label className="ml-auto flex items-center gap-1.5 text-sm">
                        <input type="checkbox" checked={s.enabled}
                          aria-label={`${s.enabled ? "停用" : "启用"}技能 ${s.name}`}
                          onChange={(e) => {
                            void api.updateSkill({ id: s.id, enabled: e.target.checked })
                              .then(invalidate).catch(() => notify("开关保存失败。"));
                          }} />
                        启用
                      </label>
                    </div>
                    {s.summary && <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>{s.summary}</p>}
                    <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                      {s.body.slice(0, 220)}
                    </p>
                    <div className="mt-2.5 flex gap-1.5">
                      <button type="button" className="btn btn-sm" onClick={() => {
                        setEditing(s);
                        setForm({ name: s.name, category: s.category, summary: s.summary, body: s.body });
                      }}>编辑</button>
                      <button type="button" className="btn btn-sm btn-danger ml-auto" onClick={() => {
                        void api.deleteSkill({ id: s.id })
                          .then(() => { invalidate(); notify("技能已删除。"); })
                          .catch(() => notify("删除失败。"));
                      }}>删除</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="card h-fit p-4">
            <div className="flex items-center gap-2">
              <strong className="text-sm">{editing ? `编辑技能「${editing.name}」` : "新建技能"}</strong>
              <button type="button" className="btn btn-sm ml-auto" onClick={() => mdRef.current?.click()}>
                上传 .md 回填
              </button>
              <input ref={mdRef} type="file" accept=".md,.markdown,.txt,text/markdown" className="hidden"
                aria-label="上传 Markdown 技能文件"
                onChange={(e) => {
                  const f = e.target.files?.[0]; e.target.value = "";
                  if (!f) return;
                  void f.text().then((text) => {
                    const titleMatch = text.match(/^#\s+(.+)$/m);
                    const name = titleMatch?.[1]?.trim() || f.name.replace(/\.[^.]+$/, "");
                    const firstPara = text.replace(/^#.*$/m, "").trim().split(/\n\s*\n/)[0]?.slice(0, 160) ?? "";
                    setEditing(null);
                    setForm({ name, category: "", summary: firstPara.replace(/\n/g, " "), body: text });
                    notify("已从文件回填，检查后点保存。");
                  }).catch(() => notify("文件读取失败。"));
                }} />
            </div>
            <div className="mt-3 space-y-3">
              <div>
                <label className="label" htmlFor="skill-name">名称（对话里 @ 这个名字）</label>
                <input {...FIELDS.createSkill.name} id="skill-name" className="input" placeholder="如：分镜拆解"
                  value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                {nameError && <p role="alert" className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{nameError}</p>}
              </div>
              <div>
                <label className="label" htmlFor="skill-category">分类</label>
                <input {...FIELDS.createSkill.category} id="skill-category" className="input" placeholder="如：编剧 / 生图 / 生视频"
                  value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} />
              </div>
              <div>
                <label className="label" htmlFor="skill-summary">简介</label>
                <input {...FIELDS.createSkill.summary} id="skill-summary" className="input" placeholder="一句话说明这条技能干什么"
                  value={form.summary} onChange={(e) => setForm({ ...form, summary: e.target.value })} />
              </div>
              <div>
                <label className="label" htmlFor="skill-body">正文（作为指令注入对话）</label>
                <textarea {...FIELDS.createSkill.body} id="skill-body" className="textarea" rows={10}
                  placeholder={"如：把用户给的剧本拆成分镜表，每镜包含：镜号、景别、画面内容、运镜、台词/旁白、时长（秒）。总时长控制在 60 秒内，结尾留钩子。"}
                  value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
              </div>
              <div className="flex gap-2">
                <button type="button" className="btn btn-primary flex-1" onClick={() => void saveSkill()}>
                  {editing ? "保存修改" : "存入技能库"}
                </button>
                {editing && (
                  <button type="button" className="btn" onClick={() => {
                    setEditing(null);
                    setForm({ name: "", category: "", summary: "", body: "" });
                  }}>取消编辑</button>
                )}
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

// ---------------- 数据统计 ----------------
function StatsView({ openProject }: { openProject: (id: number) => void }) {
  const statsQuery = useQuery({ queryKey: ["stats"], queryFn: () => api.stats({}) });
  const s = statsQuery.data;
  const maxKind = Math.max(1, ...(s?.byKind.map((k) => k.count) ?? [1]));
  const cards = s ? [
    { label: "项目", value: s.projectCount, sub: s.trashedCount ? `回收站 ${s.trashedCount} 个` : "回收站为空" },
    { label: "节点", value: s.nodeCount, sub: `${s.edgeCount} 根连线` },
    { label: "技能", value: s.skillCount, sub: `${s.enabledSkillCount} 条启用中` },
    { label: "已完成生成", value: s.generatedCount, sub: `累计耗时 ${s.totalGenSeconds.toFixed(0)} 秒` },
    { label: "对话消息", value: s.chatCount, sub: "门户与画布合计" },
  ] : [];
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 pb-10 pt-6">
        <h1 className="text-xl font-bold">创作数据</h1>
        {statsQuery.isPending || !s ? (
          <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>正在统计…</p>
        ) : (
          <>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              {cards.map((c) => (
                <div key={c.label} className="card p-4">
                  <div className="mono text-3xl font-bold" style={{ color: "var(--accent)" }}>{c.value}</div>
                  <div className="mt-1 text-sm font-semibold">{c.label}</div>
                  <div className="text-xs" style={{ color: "var(--dim)" }}>{c.sub}</div>
                </div>
              ))}
            </div>

            <section className="card mt-4 p-4">
              <h2 className="text-sm font-semibold">节点类型分布</h2>
              <div className="mt-3 space-y-2.5">
                {s.byKind.map((k) => (
                  <div key={k.kind} className="flex items-center gap-3 text-sm">
                    <span className="w-14 flex-none">{KIND_LABEL[k.kind]}</span>
                    <div className="h-3.5 flex-1 overflow-hidden rounded-full" style={{ background: "var(--surface-2)" }}>
                      <div className="h-full rounded-full" style={{
                        width: `${(k.count / maxKind) * 100}%`,
                        background: k.kind === "director" ? "var(--teal)" : "var(--accent)",
                      }} />
                    </div>
                    <span className="mono w-10 text-right text-xs">{k.count}</span>
                  </div>
                ))}
              </div>
              {s.nodeCount === 0 && (
                <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
                  还没有任何节点。建一个项目进画布，数据会从这里长出来。
                </p>
              )}
            </section>

            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <section className="card p-4">
                <h2 className="text-sm font-semibold">最近项目</h2>
                {s.recentProjects.length === 0
                  ? <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>暂无项目。</p>
                  : <div className="mt-2 space-y-1">
                      {s.recentProjects.map((p) => (
                        <button key={p.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-[var(--surface-2)]"
                          onClick={() => openProject(p.id)} aria-label={`打开项目 ${p.name}`}>
                          <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                          <span className="mono text-xs" style={{ color: "var(--dim)" }}>
                            {p.nodeCount} 节点 · {fmtTime(p.lastOpenedAt)}
                          </span>
                        </button>
                      ))}
                    </div>}
              </section>
              <section className="card p-4">
                <h2 className="text-sm font-semibold">最近节点动态</h2>
                {s.recentNodes.length === 0
                  ? <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>暂无节点。</p>
                  : <div className="mt-2 space-y-1">
                      {s.recentNodes.map((n) => (
                        <button key={n.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-[var(--surface-2)]"
                          onClick={() => openProject(n.projectId)}
                          aria-label={`打开「${n.title}」所在项目 ${n.projectName}`}>
                          <span className="node-kind">{KIND_LABEL[n.kind]}</span>
                          <span className="min-w-0 flex-1 truncate">{n.title || "未命名"}</span>
                          <span className="mono text-xs" style={{ color: "var(--dim)" }}>
                            {n.projectName} · {fmtTime(n.updatedAt)}
                          </span>
                        </button>
                      ))}
                    </div>}
              </section>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------- 外部模型设置 ----------------
type ChannelKey = "chat" | "image" | "video" | "voice";
const CHANNELS: { key: ChannelKey; title: string; desc: string }[] = [
  { key: "chat", title: "对话通道", desc: "OpenAI 兼容 /chat/completions，用于助手对话与文本生成" },
  { key: "image", title: "生图通道", desc: "OpenAI 兼容 /images/generations" },
  { key: "video", title: "生视频通道", desc: "POST /videos/generations 提交，任务完成后查询落片" },
  { key: "voice", title: "配音通道", desc: "OpenAI 兼容 /audio/speech，音频节点生成配音" },
];

interface ChannelForm {
  baseUrl: string; apiKey: string; model: string; models: string[];
  hasKey: boolean; keyTail: string; clearKey: boolean;
  loadedModels: string[]; note: string; busy: boolean;
}

function SettingsView() {
  const notify = useNotify();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: ["api-settings"], queryFn: () => api.getApiSettings({}) });
  const [forms, setForms] = useState<Record<ChannelKey, ChannelForm> | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!settingsQuery.data || forms) return;
    const make = (c: ChannelSettings): ChannelForm => ({
      baseUrl: c.baseUrl, apiKey: "", model: c.model, models: c.models,
      hasKey: c.hasKey, keyTail: c.keyTail, clearKey: false,
      loadedModels: [], note: "", busy: false,
    });
    setForms({
      chat: make(settingsQuery.data.chat), image: make(settingsQuery.data.image),
      video: make(settingsQuery.data.video), voice: make(settingsQuery.data.voice),
    });
  }, [settingsQuery.data, forms]);

  function patch(key: ChannelKey, p: Partial<ChannelForm>) {
    setForms((f) => (f ? { ...f, [key]: { ...f[key], ...p } } : f));
  }

  async function saveAll() {
    if (!forms) return;
    setSaving(true);
    try {
      const payload = (f: ChannelForm) => ({
        baseUrl: f.baseUrl, apiKey: f.apiKey, model: f.model,
        models: f.models, clearKey: f.clearKey,
      });
      await api.saveApiSettings({
        chat: payload(forms.chat), image: payload(forms.image),
        video: payload(forms.video), voice: payload(forms.voice),
      });
      notify("外部模型设置已保存。Key 只存服务端，页面只显示末 4 位。");
      setForms(null);
      void queryClient.invalidateQueries({ queryKey: ["api-settings"] });
    } catch (e) {
      notify(e instanceof Error ? e.message : "保存失败。");
    } finally { setSaving(false); }
  }

  async function testChannel(key: ChannelKey) {
    if (!forms) return;
    patch(key, { busy: true, note: "测试连接中…" });
    try {
      const r = await api.testApiConnection({
        channel: key, baseUrl: forms[key].baseUrl, apiKey: forms[key].apiKey,
      });
      patch(key, { busy: false, note: r.note });
    } catch (e) {
      patch(key, { busy: false, note: e instanceof Error ? e.message : "连接失败。" });
    }
  }
  async function loadModels(key: ChannelKey) {
    if (!forms) return;
    patch(key, { busy: true, note: "加载模型列表中…" });
    try {
      const r = await api.listApiModels({
        channel: key, baseUrl: forms[key].baseUrl, apiKey: forms[key].apiKey,
      });
      patch(key, { busy: false, note: r.note, loadedModels: r.models });
    } catch (e) {
      patch(key, { busy: false, note: e instanceof Error ? e.message : "加载失败。" });
    }
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl px-4 pb-10 pt-6">
        <h1 className="text-xl font-bold">外部模型</h1>
        <p className="mt-1.5 max-w-2xl text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          内置通道免配 Key 即可生成；想用自己的 OpenAI 兼容接口，在这里填四条通道各自的
          接口地址、API Key、模型名。填好后「加载模型」拉回列表多选勾选，勾中的模型会逐个出现在
          对话与节点下拉里随时切换。用谁的接口填谁的，Key 只存空间服务端。
        </p>

        {!forms ? (
          <p className="mt-5 text-sm" style={{ color: "var(--dim)" }}>正在加载设置…</p>
        ) : (
          <>
            <div className="mt-5 grid gap-4 lg:grid-cols-2">
              {CHANNELS.map(({ key, title, desc }) => {
                const f = forms[key];
                return (
                  <section key={key} className="card p-4">
                    <div className="flex items-baseline gap-2">
                      <h2 className="font-semibold">{title}</h2>
                      <span className="mono text-xs" style={{ color: f.baseUrl ? "var(--teal)" : "var(--dim)" }}>
                        {f.baseUrl ? "已填地址" : "未设置"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{desc}</p>
                    <div className="mt-3 space-y-3">
                      <div>
                        <label className="label" htmlFor={`ext-${key}-url`}>接口地址 base_url</label>
                        <input id={`ext-${key}-url`} className="input" placeholder="https://api.example.com/v1"
                          value={f.baseUrl} onChange={(e) => patch(key, { baseUrl: e.target.value })} />
                      </div>
                      <div>
                        <label className="label" htmlFor={`ext-${key}-key`}>
                          API Key{f.hasKey && !f.clearKey ? `（已填 ····${f.keyTail}，留空不改）` : ""}
                        </label>
                        <input id={`ext-${key}-key`} type="password" className="input" autoComplete="off"
                          placeholder={f.hasKey ? "留空保持不变" : "sk-…"}
                          value={f.apiKey} onChange={(e) => patch(key, { apiKey: e.target.value, clearKey: false })} />
                        {f.hasKey && (
                          <label className="mt-1.5 flex items-center gap-1.5 text-xs" style={{ color: "var(--dim)" }}>
                            <input type="checkbox" checked={f.clearKey}
                              aria-label={`清除${title}已保存的 Key`}
                              onChange={(e) => patch(key, { clearKey: e.target.checked })} />
                            保存时清除已存的 Key
                          </label>
                        )}
                      </div>
                      <div>
                        <label className="label" htmlFor={`ext-${key}-model`}>默认模型名</label>
                        <input id={`ext-${key}-model`} className="input" placeholder="如 gpt-4o / dall-e-3 / tts-1"
                          value={f.model} onChange={(e) => patch(key, { model: e.target.value })} />
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className="btn btn-sm" disabled={f.busy || !f.baseUrl}
                          onClick={() => void testChannel(key)}>
                          测试连接
                        </button>
                        <button type="button" className="btn btn-sm" disabled={f.busy || !f.baseUrl}
                          onClick={() => void loadModels(key)}>
                          加载模型
                        </button>
                        {f.models.length > 0 && (
                          <span className="text-xs self-center" style={{ color: "var(--dim)" }}>
                            已勾选 {f.models.length} 个模型
                          </span>
                        )}
                      </div>
                      {f.note && <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{f.note}</p>}
                      {(f.loadedModels.length > 0 || f.models.length > 0) && (
                        <div className="max-h-44 space-y-1 overflow-y-auto rounded-xl border p-2.5"
                          style={{ borderColor: "var(--border)" }}>
                          {[...new Set([...f.loadedModels, ...f.models])].map((m) => (
                            <label key={m} className="flex items-center gap-2 text-sm">
                              <input type="checkbox" checked={f.models.includes(m)}
                                aria-label={`勾选模型 ${m}`}
                                onChange={(e) => patch(key, {
                                  models: e.target.checked
                                    ? [...f.models, m]
                                    : f.models.filter((x) => x !== m),
                                })} />
                              <span className="mono text-xs">{m}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
            <div className="sticky bottom-3 mt-5 flex justify-end">
              <button type="button" className="btn btn-primary px-6 shadow-lg" disabled={saving}
                onClick={() => void saveAll()}>
                {saving ? "保存中…" : "保存全部通道设置"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
