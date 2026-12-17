// 影像创作工作台服务端动作。
// 功能结构参照用户提供的「造梦影像实验室」资源包说明（作者：造梦先生）自研实现：
// 门户对话 / 无限画布五类节点与连线 / 3D 导演台 / 技能库 / 数据统计 /
// 外部模型四通道 / 备份导入导出 / 回收站。未运行或复制包内代码。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import * as schema from "./schema";

const now = () => Date.now();
type NodeRow = typeof schema.nodes.$inferSelect;
type ProjectRow = typeof schema.projects.$inferSelect;

const kindEnum = z.enum(["text", "image", "video", "audio", "director"]);
const statusEnum = z.enum(["idle", "pending", "done", "failed"]);

const nodeSchema = z.object({
  id: z.number(), projectId: z.number(), kind: kindEnum,
  x: z.number(), y: z.number(), w: z.number(), h: z.number(), z: z.number(),
  title: z.string(), prompt: z.string(), content: z.string(),
  blobKey: z.string().nullable(), mimeType: z.string().nullable(),
  mediaUrl: z.string().nullable(),
  status: statusEnum, statusNote: z.string(), settingsJson: z.string(),
  genSeconds: z.number().nullable(), createdAt: z.number(), updatedAt: z.number(),
});
const projectSchema = z.object({
  id: z.number(), name: z.string(), createdAt: z.number(), updatedAt: z.number(),
  lastOpenedAt: z.number(), deletedAt: z.number().nullable(),
  nodeCount: z.number(), edgeCount: z.number(),
});
const edgeSchema = z.object({
  id: z.number(), projectId: z.number(), fromNodeId: z.number(), toNodeId: z.number(), createdAt: z.number(),
});
const messageSchema = z.object({
  id: z.number(), scope: z.enum(["portal", "canvas"]), projectId: z.number().nullable(),
  role: z.enum(["user", "assistant"]), text: z.string(),
  state: z.enum(["done", "pending", "failed"]),
  attachments: z.array(z.object({ url: z.string().nullable(), mimeType: z.string() })),
  createdAt: z.number(),
});
const skillSchema = z.object({
  id: z.number(), name: z.string(), category: z.string(), summary: z.string(),
  body: z.string(), enabled: z.boolean(), createdAt: z.number(), updatedAt: z.number(),
});

async function nodeOut(ctx: Ctx, row: NodeRow): Promise<z.infer<typeof nodeSchema>> {
  let mediaUrl: string | null = null;
  if (row.blobKey) {
    mediaUrl = await ctx.blobs.getUrl(row.blobKey).catch(() => null);
  }
  return {
    id: row.id, projectId: row.projectId, kind: row.kind,
    x: row.x, y: row.y, w: row.w, h: row.h, z: row.z,
    title: row.title, prompt: row.prompt, content: row.content,
    blobKey: row.blobKey, mimeType: row.mimeType, mediaUrl,
    status: row.status, statusNote: row.statusNote, settingsJson: row.settingsJson,
    genSeconds: row.genSeconds, createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function projectOut(row: ProjectRow, nodeCount: number, edgeCount: number): z.infer<typeof projectSchema> {
  return {
    id: row.id, name: row.name, createdAt: row.createdAt, updatedAt: row.updatedAt,
    lastOpenedAt: row.lastOpenedAt, deletedAt: row.deletedAt, nodeCount, edgeCount,
  };
}

async function loadNode(ctx: Ctx, id: number): Promise<NodeRow> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.nodes).where(eq(schema.nodes.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error("节点不存在，可能已被删除。");
  return row;
}

async function patchNode(ctx: Ctx, id: number, patch: Partial<NodeRow>): Promise<NodeRow> {
  const db = ctx.db<typeof schema>();
  await db.update(schema.nodes).set({ ...patch, updatedAt: now() }).where(eq(schema.nodes.id, id));
  return loadNode(ctx, id);
}

/** 连进该节点的参考节点（连线方向：from 被 to 参考）。 */
async function referenceNodes(ctx: Ctx, node: NodeRow): Promise<NodeRow[]> {
  const db = ctx.db<typeof schema>();
  const incoming = await db.select().from(schema.edges).where(eq(schema.edges.toNodeId, node.id));
  if (incoming.length === 0) return [];
  const ids = incoming.map((e) => e.fromNodeId);
  return db.select().from(schema.nodes).where(inArray(schema.nodes.id, ids));
}

const KIND_LABEL: Record<string, string> = {
  text: "文本", image: "图片", video: "视频", audio: "音频", director: "导演台",
};

function referenceContext(refs: NodeRow[]): string {
  if (refs.length === 0) return "";
  const parts = refs.map((r) => {
    const body = (r.content || r.prompt || "").trim();
    return `【参考${KIND_LABEL[r.kind] ?? r.kind}节点「${r.title || "未命名"}」】${body ? `\n${body.slice(0, 4000)}` : "（无文字内容）"}`;
  });
  return `\n\n以下是画布上连线引用的参考节点内容，生成时请结合它们：\n${parts.join("\n\n")}`;
}

function parseSettings(row: NodeRow): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(row.settingsJson || "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
function settingStr(s: Record<string, unknown>, key: string, fallback = ""): string {
  const v = s[key];
  return typeof v === "string" && v ? v : fallback;
}

// ---------- 外部模型通道 ----------
type Channel = "chat" | "image" | "video" | "voice";
type ChannelCfg = { baseUrl: string; apiKey: string; model: string; models: string[] };

async function settingsRow(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.apiSettings).where(eq(schema.apiSettings.id, 1)).limit(1);
  return rows[0] ?? null;
}

function parseModels(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function channelCfg(ctx: Ctx, channel: Channel): Promise<ChannelCfg> {
  const row = await settingsRow(ctx);
  if (!row) return { baseUrl: "", apiKey: "", model: "", models: [] };
  const map: Record<Channel, ChannelCfg> = {
    chat: { baseUrl: row.chatBaseUrl, apiKey: row.chatApiKey, model: row.chatModel, models: parseModels(row.chatModelsJson) },
    image: { baseUrl: row.imageBaseUrl, apiKey: row.imageApiKey, model: row.imageModel, models: parseModels(row.imageModelsJson) },
    video: { baseUrl: row.videoBaseUrl, apiKey: row.videoApiKey, model: row.videoModel, models: parseModels(row.videoModelsJson) },
    voice: { baseUrl: row.voiceBaseUrl, apiKey: row.voiceApiKey, model: row.voiceModel, models: parseModels(row.voiceModelsJson) },
  };
  return map[channel];
}

function extUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

async function extFetch(cfg: ChannelCfg, path: string, init?: RequestInit): Promise<Response> {
  if (!cfg.baseUrl) throw new Error("尚未填写外部模型接口地址，请先到「外部模型」里设置。");
  const res = await fetch(extUrl(cfg.baseUrl, path), {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`外部接口返回 ${res.status}：${body.slice(0, 300) || res.statusText}`);
  }
  return res;
}

async function extChat(cfg: ChannelCfg, model: string, system: string, user: string, imageDataUri?: string): Promise<string> {
  const content: unknown = imageDataUri
    ? [
        { type: "text", text: user },
        { type: "image_url", image_url: { url: imageDataUri } },
      ]
    : user;
  const res = await extFetch(cfg, "/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: model || cfg.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
    }),
  });
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = data.choices?.[0]?.message?.content ?? "";
  if (!text) throw new Error("外部模型没有返回内容。");
  return text;
}

function base64ToBytes(dataBase64: string): Uint8Array {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const DEFAULT_SIZE: Record<string, { w: number; h: number }> = {
  text: { w: 300, h: 240 }, image: { w: 320, h: 300 }, video: { w: 340, h: 300 },
  audio: { w: 300, h: 180 }, director: { w: 340, h: 260 },
};
const DEFAULT_TITLE: Record<string, string> = {
  text: "文本节点", image: "图片节点", video: "视频节点", audio: "音频节点", director: "导演台",
};

async function insertNode(ctx: Ctx, values: Partial<NodeRow> & { projectId: number; kind: NodeRow["kind"] }): Promise<NodeRow> {
  const db = ctx.db<typeof schema>();
  const size = DEFAULT_SIZE[values.kind] ?? { w: 300, h: 240 };
  const t = now();
  const [row] = await db.insert(schema.nodes).values({
    projectId: values.projectId, kind: values.kind,
    x: values.x ?? 0, y: values.y ?? 0, w: values.w ?? size.w, h: values.h ?? size.h,
    z: values.z ?? t % 100000,
    title: values.title ?? DEFAULT_TITLE[values.kind] ?? "节点",
    prompt: values.prompt ?? "", content: values.content ?? "",
    blobKey: values.blobKey ?? null, mimeType: values.mimeType ?? null,
    status: values.status ?? "idle", statusNote: values.statusNote ?? "",
    settingsJson: values.settingsJson ?? "{}", genSeconds: values.genSeconds ?? null,
    createdAt: t, updatedAt: t,
  }).returning();
  if (!row) throw new Error("创建节点失败。");
  await db.update(schema.projects).set({ updatedAt: t }).where(eq(schema.projects.id, values.projectId));
  return row;
}

async function deleteBlobIfUnused(ctx: Ctx, blobKey: string | null, exceptNodeId?: number) {
  if (!blobKey) return;
  const db = ctx.db<typeof schema>();
  const users = await db.select().from(schema.nodes).where(eq(schema.nodes.blobKey, blobKey));
  if (users.some((u) => u.id !== exceptNodeId)) return;
  await ctx.blobs.delete(blobKey).catch(() => undefined);
}

async function messageOut(ctx: Ctx, row: typeof schema.chatMessages.$inferSelect): Promise<z.infer<typeof messageSchema>> {
  let attachments: { url: string | null; mimeType: string }[] = [];
  try {
    const parsed: unknown = JSON.parse(row.attachmentsJson || "[]");
    if (Array.isArray(parsed)) {
      attachments = await Promise.all(parsed.map(async (a) => {
        const item = a as { blobKey?: string; mimeType?: string };
        return {
          url: item.blobKey ? await ctx.blobs.getUrl(item.blobKey).catch(() => null) : null,
          mimeType: item.mimeType ?? "image/jpeg",
        };
      }));
    }
  } catch { attachments = []; }
  return {
    id: row.id, scope: row.scope, projectId: row.projectId, role: row.role,
    text: row.text, state: row.state, attachments, createdAt: row.createdAt,
  };
}

const channelInput = z.object({
  baseUrl: z.string().max(500), apiKey: z.string().max(500),
  model: z.string().max(200), models: z.array(z.string().max(200)).max(200),
  clearKey: z.boolean().default(false),
});
const channelOut = z.object({
  baseUrl: z.string(), hasKey: z.boolean(), keyTail: z.string(),
  model: z.string(), models: z.array(z.string()),
});

function channelMasked(cfg: ChannelCfg): z.infer<typeof channelOut> {
  return {
    baseUrl: cfg.baseUrl, hasKey: cfg.apiKey.length > 0,
    keyTail: cfg.apiKey ? cfg.apiKey.slice(-4) : "", model: cfg.model, models: cfg.models,
  };
}

export const Actions = {
  // ---------- 项目 ----------
  listProjects: defineAction({
    description: "列出全部项目（含回收站），带节点与连线计数。",
    request: z.object({}),
    response: z.object({ projects: z.array(projectSchema) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.projects).orderBy(desc(schema.projects.lastOpenedAt));
      const allNodes = await db.select().from(schema.nodes);
      const allEdges = await db.select().from(schema.edges);
      return {
        projects: rows.map((r) => projectOut(
          r,
          allNodes.filter((n) => n.projectId === r.id).length,
          allEdges.filter((e) => e.projectId === r.id).length,
        )),
      };
    },
  }),

  createProject: defineAction({
    description: "新建一个影像创作项目。",
    request: z.object({ name: z.string().trim().min(1).max(120) }),
    response: z.object({ project: projectSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const t = now();
      const [row] = await db.insert(schema.projects)
        .values({ name: args.name, createdAt: t, updatedAt: t, lastOpenedAt: t, deletedAt: null })
        .returning();
      if (!row) throw new Error("创建项目失败。");
      ctx.invalidateQueries();
      return { project: projectOut(row, 0, 0) };
    },
  }),

  renameProject: defineAction({
    description: "重命名项目。",
    request: z.object({ id: z.number(), name: z.string().trim().min(1).max(120) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.projects).set({ name: args.name, updatedAt: now() }).where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteProject: defineAction({
    description: "把项目移入回收站（软删，可恢复）。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.projects).set({ deletedAt: now(), updatedAt: now() }).where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  restoreProject: defineAction({
    description: "从回收站恢复项目。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.projects).set({ deletedAt: null, updatedAt: now() }).where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  permanentlyDeleteProject: defineAction({
    description: "彻底删除项目及其节点、连线、导演台场景与媒体文件。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const projectNodes = await db.select().from(schema.nodes).where(eq(schema.nodes.projectId, args.id));
      for (const n of projectNodes) {
        await db.delete(schema.directorScenes).where(eq(schema.directorScenes.nodeId, n.id));
      }
      await db.delete(schema.edges).where(eq(schema.edges.projectId, args.id));
      await db.delete(schema.nodes).where(eq(schema.nodes.projectId, args.id));
      await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, args.id));
      await db.delete(schema.projects).where(eq(schema.projects.id, args.id));
      for (const n of projectNodes) await deleteBlobIfUnused(ctx, n.blobKey, n.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getProject: defineAction({
    description: "读取一个项目的全部节点与连线（打开画布用）。",
    request: z.object({ id: z.number() }),
    response: z.object({
      project: projectSchema, nodes: z.array(nodeSchema), edges: z.array(edgeSchema),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.projects).where(eq(schema.projects.id, args.id)).limit(1);
      const project = rows[0];
      if (!project) throw new Error("项目不存在，可能已被删除。");
      await db.update(schema.projects).set({ lastOpenedAt: now() }).where(eq(schema.projects.id, args.id));
      const nodeRows = await db.select().from(schema.nodes)
        .where(eq(schema.nodes.projectId, args.id)).orderBy(asc(schema.nodes.z), asc(schema.nodes.id));
      const edgeRows = await db.select().from(schema.edges).where(eq(schema.edges.projectId, args.id));
      return {
        project: projectOut(project, nodeRows.length, edgeRows.length),
        nodes: await Promise.all(nodeRows.map((n) => nodeOut(ctx, n))),
        edges: edgeRows.map((e) => ({
          id: e.id, projectId: e.projectId, fromNodeId: e.fromNodeId, toNodeId: e.toNodeId, createdAt: e.createdAt,
        })),
      };
    },
  }),

  // ---------- 节点与连线 ----------
  createNode: defineAction({
    description: "在画布上新建一个节点（文本/图片/视频/音频/导演台）。",
    request: z.object({
      projectId: z.number(), kind: kindEnum,
      x: z.number().default(0), y: z.number().default(0),
      title: z.string().max(200).optional(), prompt: z.string().max(20000).optional(),
      content: z.string().max(100000).optional(),
    }),
    response: z.object({ node: nodeSchema }),
    async handler(ctx, args) {
      const row = await insertNode(ctx, {
        projectId: args.projectId, kind: args.kind, x: args.x, y: args.y,
        title: args.title, prompt: args.prompt, content: args.content,
      });
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  updateNode: defineAction({
    description: "更新节点的位置、大小、标题、提示词、正文或设置。",
    request: z.object({
      id: z.number(),
      x: z.number().optional(), y: z.number().optional(),
      w: z.number().min(160).max(1600).optional(), h: z.number().min(120).max(1600).optional(),
      z: z.number().optional(),
      title: z.string().max(200).optional(),
      prompt: z.string().max(20000).optional(),
      content: z.string().max(200000).optional(),
      settingsJson: z.string().max(20000).optional(),
    }),
    response: z.object({ node: nodeSchema }),
    async handler(ctx, args) {
      const { id, ...patch } = args;
      const row = await patchNode(ctx, id, patch);
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  deleteNode: defineAction({
    description: "删除节点及其连线与导演台场景。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const row = await loadNode(ctx, args.id);
      await db.delete(schema.edges).where(or(eq(schema.edges.fromNodeId, args.id), eq(schema.edges.toNodeId, args.id)));
      await db.delete(schema.directorScenes).where(eq(schema.directorScenes.nodeId, args.id));
      await db.delete(schema.nodes).where(eq(schema.nodes.id, args.id));
      await deleteBlobIfUnused(ctx, row.blobKey, row.id);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  duplicateNode: defineAction({
    description: "复制一个节点（偏移摆放，媒体共享同一文件）。",
    request: z.object({ id: z.number() }),
    response: z.object({ node: nodeSchema }),
    async handler(ctx, args) {
      const src = await loadNode(ctx, args.id);
      const row = await insertNode(ctx, {
        projectId: src.projectId, kind: src.kind, x: src.x + 48, y: src.y + 48,
        w: src.w, h: src.h, title: `${src.title || DEFAULT_TITLE[src.kind]} 副本`,
        prompt: src.prompt, content: src.content, blobKey: src.blobKey, mimeType: src.mimeType,
        status: src.status === "pending" ? "idle" : src.status, settingsJson: src.settingsJson,
      });
      // 导演台节点复制场景文档
      if (src.kind === "director") {
        const db = ctx.db<typeof schema>();
        const scenes = await db.select().from(schema.directorScenes).where(eq(schema.directorScenes.nodeId, src.id)).limit(1);
        const scene = scenes[0];
        if (scene) {
          await db.insert(schema.directorScenes).values({
            nodeId: row.id, name: scene.name, docJson: scene.docJson, updatedAt: now(),
          });
        }
      }
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  createEdge: defineAction({
    description: "在两个节点之间连线（from 被 to 参考；同一对节点只留一根）。",
    request: z.object({ projectId: z.number(), fromNodeId: z.number(), toNodeId: z.number() }),
    response: z.object({ edge: edgeSchema.nullable(), note: z.string() }),
    async handler(ctx, args) {
      if (args.fromNodeId === args.toNodeId) return { edge: null, note: "不能把节点连到它自己。" };
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.edges).where(eq(schema.edges.projectId, args.projectId));
      const dup = existing.find((e) =>
        (e.fromNodeId === args.fromNodeId && e.toNodeId === args.toNodeId) ||
        (e.fromNodeId === args.toNodeId && e.toNodeId === args.fromNodeId));
      if (dup) {
        return {
          edge: { id: dup.id, projectId: dup.projectId, fromNodeId: dup.fromNodeId, toNodeId: dup.toNodeId, createdAt: dup.createdAt },
          note: "这两个节点之间已经有连线了。",
        };
      }
      const [row] = await db.insert(schema.edges).values({
        projectId: args.projectId, fromNodeId: args.fromNodeId, toNodeId: args.toNodeId, createdAt: now(),
      }).returning();
      if (!row) throw new Error("连线失败。");
      ctx.invalidateQueries();
      return {
        edge: { id: row.id, projectId: row.projectId, fromNodeId: row.fromNodeId, toNodeId: row.toNodeId, createdAt: row.createdAt },
        note: "",
      };
    },
  }),

  deleteEdge: defineAction({
    description: "删除一根连线。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.edges).where(eq(schema.edges.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  uploadMedia: defineAction({
    description: "上传图片/视频/音频为画布节点，或替换已有节点的媒体。",
    request: z.object({
      projectId: z.number(), kind: z.enum(["image", "video", "audio"]),
      title: z.string().max(200).default(""),
      mimeType: z.string().max(100),
      dataBase64: z.string().min(1).max(45_000_000),
      x: z.number().default(0), y: z.number().default(0),
      nodeId: z.number().optional(),
    }),
    response: z.object({ node: nodeSchema }),
    async handler(ctx, args) {
      const ext = (args.mimeType.split("/")[1] ?? "bin").replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin";
      const key = `uploads/${now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
      await ctx.blobs.put(key, base64ToBytes(args.dataBase64), { contentType: args.mimeType });
      let row: NodeRow;
      if (args.nodeId) {
        const old = await loadNode(ctx, args.nodeId);
        row = await patchNode(ctx, args.nodeId, {
          blobKey: key, mimeType: args.mimeType, status: "done", statusNote: "已上传",
          title: args.title || old.title,
        });
        await deleteBlobIfUnused(ctx, old.blobKey, old.id);
      } else {
        row = await insertNode(ctx, {
          projectId: args.projectId, kind: args.kind, x: args.x, y: args.y,
          title: args.title || DEFAULT_TITLE[args.kind],
          blobKey: key, mimeType: args.mimeType, status: "done", statusNote: "已上传",
        });
      }
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, row) };
    },
  }),

  // ---------- 生成 ----------
  generateText: defineAction({
    description: "按节点提示词与连线参考生成文本（剧本/分镜/提示词等），写回节点正文。",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ node: nodeSchema, ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const node = await loadNode(ctx, args.nodeId);
      const refs = await referenceNodes(ctx, node);
      const instruction = node.prompt.trim() || "根据参考内容继续创作。";
      const settings = parseSettings(node);
      const started = now();
      await patchNode(ctx, node.id, { status: "pending", statusNote: "生成中…" });
      try {
        let text: string;
        const system = "你是影像创作工作台里的编剧与导演助手。输出直接可用的中文创作文本（剧本、分镜、提示词、台词等），结构清晰，不解释自己是 AI，不加多余寒暄。";
        const user = `${instruction}${referenceContext(refs)}`;
        if (settingStr(settings, "model") === "external") {
          const cfg = await channelCfg(ctx, "chat");
          text = await extChat(cfg, settingStr(settings, "extModel"), system, user);
        } else {
          const out = await ctx.inference.complete(user, {
            system, schema: z.object({ text: z.string() }), timeout_secs: 240,
          });
          text = out.text;
        }
        const row = await patchNode(ctx, node.id, {
          content: text, status: "done", statusNote: "已生成",
          genSeconds: (now() - started) / 1000,
        });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: true, note: "" };
      } catch (e) {
        const note = e instanceof Error ? e.message : "文本生成失败。";
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: false, note };
      }
    },
  }),

  generateImage: defineAction({
    description: "按节点提示词与连线参考生成图片，存入节点媒体。",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ node: nodeSchema, ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const node = await loadNode(ctx, args.nodeId);
      const refs = await referenceNodes(ctx, node);
      const settings = parseSettings(node);
      const aspect = settingStr(settings, "aspect", "16:9");
      const promptText = [node.prompt.trim(), ...refs.map((r) => (r.content || r.prompt).trim()).filter(Boolean)]
        .filter(Boolean).join("\n");
      if (!promptText) {
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: "先写提示词，或连一个有内容的文本节点进来。" });
        return { node: await nodeOut(ctx, row), ok: false, note: row.statusNote };
      }
      const started = now();
      await patchNode(ctx, node.id, { status: "pending", statusNote: "生成图片中…" });
      try {
        let blobKey: string;
        let mimeType = "image/png";
        if (settingStr(settings, "model") === "external") {
          const cfg = await channelCfg(ctx, "image");
          const size = aspect === "9:16" ? "1024x1792" : aspect === "1:1" ? "1024x1024" : aspect === "4:3" ? "1024x768" : "1792x1024";
          const res = await extFetch(cfg, "/images/generations", {
            method: "POST",
            body: JSON.stringify({
              model: settingStr(settings, "extModel") || cfg.model,
              prompt: promptText, n: 1, size, response_format: "b64_json",
            }),
          });
          const data = (await res.json()) as { data?: { b64_json?: string; url?: string }[] };
          const first = data.data?.[0];
          let bytes: Uint8Array;
          if (first?.b64_json) bytes = base64ToBytes(first.b64_json);
          else if (first?.url) {
            const imgRes = await fetch(first.url);
            if (!imgRes.ok) throw new Error(`下载生成图片失败（${imgRes.status}）。`);
            mimeType = imgRes.headers.get("content-type")?.split(";")[0] ?? "image/png";
            bytes = new Uint8Array(await imgRes.arrayBuffer());
          } else throw new Error("外部生图接口没有返回图片。");
          blobKey = `gen/image-${node.id}-${now()}.png`;
          await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
        } else {
          const orientation = aspect === "9:16" ? "portrait" : aspect === "1:1" ? "square" : "landscape";
          const hd = settingStr(settings, "quality") === "hd";
          const media = await ctx.tool.generate_media(
            `${promptText}\n画幅 ${aspect}${hd ? "，高清，细节丰富，电影级光影" : ""}`,
            { orientation },
          );
          blobKey = media.blobKey;
          mimeType = media.contentType;
        }
        const row = await patchNode(ctx, node.id, {
          blobKey, mimeType, status: "done", statusNote: "已生成",
          genSeconds: (now() - started) / 1000,
        });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: true, note: "" };
      } catch (e) {
        const note = e instanceof Error ? e.message : "图片生成失败。";
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: false, note };
      }
    },
  }),

  describeImage: defineAction({
    description: "提示词反推：看图写一段可直接文生图的中文提示词，落到原图右侧的新文本节点。",
    request: z.object({
      nodeId: z.number(),
      dataBase64: z.string().min(1).max(20_000_000),
      mimeType: z.string().max(50),
    }),
    response: z.object({ node: nodeSchema.nullable(), ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const src = await loadNode(ctx, args.nodeId);
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png") {
        return { node: null, ok: false, note: "反推只支持 JPEG/PNG 图片。" };
      }
      try {
        const out = await ctx.inference.complete(
          "仔细看这张图，写一段可以直接用于文生图/文生视频的中文提示词：主体与动作、场景、构图与景别、光线与色调、风格与质感。只输出提示词本身，不要解释。",
          {
            schema: z.object({ prompt: z.string() }), timeout_secs: 180,
            images: [{ dataBase64: args.dataBase64, mimeType: args.mimeType, caption: src.title }],
          },
        );
        const row = await insertNode(ctx, {
          projectId: src.projectId, kind: "text", x: src.x + src.w + 60, y: src.y,
          title: `反推提示词 · ${src.title || "图片"}`, prompt: out.prompt, content: out.prompt,
          status: "done", statusNote: "提示词反推",
        });
        const db = ctx.db<typeof schema>();
        await db.insert(schema.edges).values({
          projectId: src.projectId, fromNodeId: src.id, toNodeId: row.id, createdAt: now(),
        });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: true, note: "" };
      } catch (e) {
        return { node: null, ok: false, note: e instanceof Error ? e.message : "提示词反推失败。" };
      }
    },
  }),

  imageTool: defineAction({
    description: "图片加工工具（变体/高清重绘/扩图/抠图）：在原图右侧生成新图片节点，原图不动。",
    request: z.object({
      nodeId: z.number(),
      tool: z.enum(["variation", "upscale", "outpaint", "cutout"]),
    }),
    response: z.object({ node: nodeSchema.nullable(), ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const src = await loadNode(ctx, args.nodeId);
      const base = (src.prompt || src.content).trim();
      const toolPrompt: Record<string, { title: string; suffix: string }> = {
        variation: { title: "变体", suffix: "同一主体与场景，换一个机位与构图重新演绎，保留风格与色调" },
        upscale: { title: "高清重绘", suffix: "高清重绘：细节锐利、纹理丰富、电影级光影，画面内容保持一致" },
        outpaint: { title: "扩图", suffix: "向外扩展画面：主体居中不变，四周延展出完整的环境与空间，宽画幅" },
        cutout: { title: "抠图", suffix: "只保留主体，完整抠出放在纯白背景上，边缘干净，无其他元素" },
      };
      const spec = toolPrompt[args.tool] ?? toolPrompt.variation!;
      const row = await insertNode(ctx, {
        projectId: src.projectId, kind: "image", x: src.x + src.w + 60, y: src.y + 40,
        title: `${spec.title} · ${src.title || "图片"}`,
        prompt: [base, spec.suffix].filter(Boolean).join("\n"),
        settingsJson: src.settingsJson,
      });
      const db = ctx.db<typeof schema>();
      await db.insert(schema.edges).values({
        projectId: src.projectId, fromNodeId: src.id, toNodeId: row.id, createdAt: now(),
      });
      ctx.invalidateQueries();
      // 直接对新节点跑生成（复用 generateImage 逻辑需经动作调用，这里内联最简路径）
      const settings = parseSettings(row);
      const aspect = args.tool === "outpaint" ? "16:9" : settingStr(settings, "aspect", "16:9");
      const started = now();
      await patchNode(ctx, row.id, { status: "pending", statusNote: `${spec.title}生成中…` });
      try {
        const orientation = aspect === "9:16" ? "portrait" : aspect === "1:1" ? "square" : "landscape";
        const media = await ctx.tool.generate_media(`${row.prompt}\n画幅 ${aspect}`, { orientation });
        const done = await patchNode(ctx, row.id, {
          blobKey: media.blobKey, mimeType: media.contentType, status: "done",
          statusNote: `${spec.title}已生成`, genSeconds: (now() - started) / 1000,
        });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, done), ok: true, note: "" };
      } catch (e) {
        const note = e instanceof Error ? e.message : `${spec.title}失败。`;
        const failed = await patchNode(ctx, row.id, { status: "failed", statusNote: note });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, failed), ok: false, note };
      }
    },
  }),

  generateVideo: defineAction({
    description: "生成视频：内置通道派后台任务生成后回填节点；外部通道走用户填写的生视频接口。",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ node: nodeSchema, ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const node = await loadNode(ctx, args.nodeId);
      const refs = await referenceNodes(ctx, node);
      const settings = parseSettings(node);
      const aspect = settingStr(settings, "aspect", "16:9");
      const duration = typeof settings.duration === "number" ? settings.duration : 5;
      const promptText = [node.prompt.trim(), ...refs.map((r) => (r.content || r.prompt).trim()).filter(Boolean)]
        .filter(Boolean).join("\n");
      if (!promptText) {
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: "先写视频提示词，或连一个有内容的节点进来。" });
        return { node: await nodeOut(ctx, row), ok: false, note: row.statusNote };
      }
      if (settingStr(settings, "model") === "external") {
        await patchNode(ctx, node.id, { status: "pending", statusNote: "已提交外部生视频接口…" });
        try {
          const cfg = await channelCfg(ctx, "video");
          const res = await extFetch(cfg, "/videos/generations", {
            method: "POST",
            body: JSON.stringify({
              model: settingStr(settings, "extModel") || cfg.model,
              prompt: promptText, duration, aspect_ratio: aspect,
            }),
          });
          const data = (await res.json()) as Record<string, unknown>;
          const url = pickVideoUrl(data);
          if (url) {
            const row = await storeRemoteVideo(ctx, node, url);
            ctx.invalidateQueries();
            return { node: await nodeOut(ctx, row), ok: true, note: "" };
          }
          const taskId = pickTaskId(data);
          if (taskId) {
            const next = { ...settings, extTaskId: taskId };
            const row = await patchNode(ctx, node.id, {
              status: "pending", statusNote: `外部任务已提交（${taskId.slice(0, 24)}），点「查询进度」刷新。`,
              settingsJson: JSON.stringify(next),
            });
            ctx.invalidateQueries();
            return { node: await nodeOut(ctx, row), ok: true, note: "任务已提交，稍后查询进度。" };
          }
          throw new Error("外部生视频接口没有返回任务或成片地址。");
        } catch (e) {
          const note = e instanceof Error ? e.message : "外部生视频失败。";
          const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
          ctx.invalidateQueries();
          return { node: await nodeOut(ctx, row), ok: false, note };
        }
      }
      // 内置通道：后台任务生成，完成后调 completeVideoGeneration 回填
      const started = now();
      await patchNode(ctx, node.id, { status: "pending", statusNote: "视频生成任务已派出，完成后自动落到这个节点…" });
      const refNote = refs.length
        ? `\n参考节点：${refs.map((r) => `「${r.title}」(${KIND_LABEL[r.kind]})`).join("、")}，其文字内容已包含在提示词里。`
        : "";
      const message = [
        `为影像创作工作台的视频节点 #${node.id} 生成一段视频。`,
        `画幅 ${aspect}，时长约 ${duration} 秒。`,
        `视频提示词：\n${promptText}${refNote}`,
        `生成完成后，把成片文件以 {"$file": "<成片文件路径>"} 的形式作为 dataBase64 字段，连同 nodeId=${node.id}、ok=true、mimeType（如 video/mp4）、note（一句说明）一起回填；如果生成失败，ok=false 并在 note 写明真实失败原因。`,
        `只做这一段视频，不要生成其他内容，不要改动工作台里的其他节点。`,
      ].join("\n");
      try {
        const handle = await ctx.agent.spawnTask(message, {
          expectsAction: "completeVideoGeneration",
          dedupeKey: `video-node-${node.id}-${started}`,
        });
        if (!handle.ok) throw new Error("后台任务未能启动，请稍后再试。");
      } catch (e) {
        const note = e instanceof Error ? e.message : "视频任务启动失败。";
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: false, note };
      }
      ctx.invalidateQueries();
      return { node: await nodeOut(ctx, await loadNode(ctx, node.id)), ok: true, note: "已派出生成任务。" };
    },
  }),

  completeVideoGeneration: defineAction({
    description: "后台视频生成任务的回填入口：把成片文件存入对应视频节点，或记录失败原因。",
    request: z.object({
      nodeId: z.number(), ok: z.boolean(), note: z.string().max(2000).default(""),
      dataBase64: z.string().max(80_000_000).optional(),
      mimeType: z.string().max(100).default("video/mp4"),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const node = await loadNode(ctx, args.nodeId);
      if (args.ok && args.dataBase64) {
        const ext = args.mimeType.includes("webm") ? "webm" : "mp4";
        const key = `gen/video-${node.id}-${now()}.${ext}`;
        await ctx.blobs.put(key, base64ToBytes(args.dataBase64), { contentType: args.mimeType });
        await patchNode(ctx, node.id, {
          blobKey: key, mimeType: args.mimeType, status: "done",
          statusNote: args.note || "视频已生成",
        });
      } else {
        await patchNode(ctx, node.id, {
          status: "failed", statusNote: args.note || "视频生成失败，未返回成片。",
        });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  pollExternalVideo: defineAction({
    description: "查询外部生视频任务进度，完成后下载成片落到节点。",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ node: nodeSchema, ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const node = await loadNode(ctx, args.nodeId);
      const settings = parseSettings(node);
      const taskId = settingStr(settings, "extTaskId");
      if (!taskId) return { node: await nodeOut(ctx, node), ok: false, note: "这个节点没有进行中的外部视频任务。" };
      try {
        const cfg = await channelCfg(ctx, "video");
        let data: Record<string, unknown> | null = null;
        for (const path of [`/videos/generations/${encodeURIComponent(taskId)}`, `/tasks/${encodeURIComponent(taskId)}`]) {
          try {
            const res = await extFetch(cfg, path);
            data = (await res.json()) as Record<string, unknown>;
            break;
          } catch { /* 换下一条路径 */ }
        }
        if (!data) throw new Error("查询任务进度失败，接口无响应。");
        const url = pickVideoUrl(data);
        const statusText = String(data.status ?? data.state ?? "").toLowerCase();
        if (url && (statusText === "" || /success|succeed|complete|done|finish/.test(statusText))) {
          const row = await storeRemoteVideo(ctx, node, url);
          ctx.invalidateQueries();
          return { node: await nodeOut(ctx, row), ok: true, note: "成片已落到节点。" };
        }
        if (/fail|error|cancel/.test(statusText)) {
          const note = `外部任务失败（状态 ${statusText}）。`;
          const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
          ctx.invalidateQueries();
          return { node: await nodeOut(ctx, row), ok: false, note };
        }
        const row = await patchNode(ctx, node.id, {
          status: "pending", statusNote: `外部任务进行中（状态 ${statusText || "未知"}），稍后再查。`,
        });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: true, note: "还在生成中。" };
      } catch (e) {
        return { node: await nodeOut(ctx, node), ok: false, note: e instanceof Error ? e.message : "查询失败。" };
      }
    },
  }),

  generateAudio: defineAction({
    description: "把文本生成配音（走外部配音通道），存入音频节点。",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ node: nodeSchema, ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const node = await loadNode(ctx, args.nodeId);
      const refs = await referenceNodes(ctx, node);
      const settings = parseSettings(node);
      const text = (node.prompt.trim() || refs.map((r) => (r.content || r.prompt).trim()).filter(Boolean).join("\n")).slice(0, 10000);
      if (!text) {
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: "先在提示词里写要念的文本，或连一个文本节点进来。" });
        return { node: await nodeOut(ctx, row), ok: false, note: row.statusNote };
      }
      const cfg = await channelCfg(ctx, "voice");
      if (!cfg.baseUrl || !cfg.model) {
        const note = "配音走外部通道：请先到「外部模型」填写配音通道的接口地址与模型名。";
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
        return { node: await nodeOut(ctx, row), ok: false, note };
      }
      const started = now();
      await patchNode(ctx, node.id, { status: "pending", statusNote: "配音生成中…" });
      try {
        const res = await extFetch(cfg, "/audio/speech", {
          method: "POST",
          body: JSON.stringify({
            model: settingStr(settings, "extModel") || cfg.model,
            input: text, voice: settingStr(settings, "voice", "alloy"), response_format: "mp3",
          }),
        });
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length === 0) throw new Error("配音接口返回了空音频。");
        const key = `gen/audio-${node.id}-${now()}.mp3`;
        await ctx.blobs.put(key, bytes, { contentType: "audio/mpeg" });
        const row = await patchNode(ctx, node.id, {
          blobKey: key, mimeType: "audio/mpeg", status: "done", statusNote: "配音已生成",
          genSeconds: (now() - started) / 1000,
        });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: true, note: "" };
      } catch (e) {
        const note = e instanceof Error ? e.message : "配音生成失败。";
        const row = await patchNode(ctx, node.id, { status: "failed", statusNote: note });
        ctx.invalidateQueries();
        return { node: await nodeOut(ctx, row), ok: false, note };
      }
    },
  }),

  // ---------- 对话 ----------
  chatList: defineAction({
    description: "读取对话记录（门户与画布各一份，互不串）。",
    request: z.object({
      scope: z.enum(["portal", "canvas"]),
      projectId: z.number().optional(),
      limit: z.number().int().min(1).max(200).default(100),
    }),
    response: z.object({ messages: z.array(messageSchema) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.scope, args.scope))
        .orderBy(asc(schema.chatMessages.id));
      const filtered = rows.filter((r) =>
        args.scope === "portal" ? true : r.projectId === (args.projectId ?? null));
      return { messages: await Promise.all(filtered.slice(-args.limit).map((r) => messageOut(ctx, r))) };
    },
  }),

  chatSend: defineAction({
    description: "和创作助手对话；勾选或 @ 的技能正文作为本轮指令生效，可带一张图片。",
    request: z.object({
      scope: z.enum(["portal", "canvas"]),
      projectId: z.number().optional(),
      text: z.string().trim().min(1).max(20000),
      skillIds: z.array(z.number()).max(50).default([]),
      model: z.enum(["builtin", "external"]).default("builtin"),
      extModel: z.string().max(200).default(""),
      imageBase64: z.string().max(20_000_000).optional(),
      imageMimeType: z.string().max(50).default("image/jpeg"),
    }),
    response: z.object({
      userMessage: messageSchema, assistantMessage: messageSchema,
      usedSkills: z.array(z.string()), ok: z.boolean(), note: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const attachments: { blobKey: string; mimeType: string }[] = [];
      if (args.imageBase64) {
        const key = `chat/${now()}-${Math.random().toString(36).slice(2, 10)}.jpg`;
        await ctx.blobs.put(key, base64ToBytes(args.imageBase64), { contentType: args.imageMimeType });
        attachments.push({ blobKey: key, mimeType: args.imageMimeType });
      }
      const [userRow] = await db.insert(schema.chatMessages).values({
        scope: args.scope, projectId: args.projectId ?? null, role: "user",
        text: args.text, state: "done", attachmentsJson: JSON.stringify(attachments), createdAt: now(),
      }).returning();
      if (!userRow) throw new Error("发送失败。");

      // 本轮技能：启用中 ∩（勾选 ∪ 正文 @技能名）
      const allSkills = await db.select().from(schema.skills);
      const used = allSkills.filter((s) => s.enabled === 1 && (
        args.skillIds.includes(s.id) || args.text.includes(`@${s.name}`)));
      const skillBlock = used.length
        ? `\n\n本轮生效的技能指令（严格按其正文执行）：\n${used.map((s) => `【技能：${s.name}】\n${s.body}`).join("\n\n")}`
        : "";

      // 画布上下文：项目节点清单
      let canvasBlock = "";
      if (args.scope === "canvas" && args.projectId) {
        const nodeRows = await db.select().from(schema.nodes).where(eq(schema.nodes.projectId, args.projectId));
        const edgeRows = await db.select().from(schema.edges).where(eq(schema.edges.projectId, args.projectId));
        if (nodeRows.length) {
          const titleOf = (id: number) => nodeRows.find((n) => n.id === id)?.title || `#${id}`;
          canvasBlock = `\n\n当前画布节点：\n${nodeRows.map((n) =>
            `- [${KIND_LABEL[n.kind]}]「${n.title}」${n.prompt ? ` 提示词：${n.prompt.slice(0, 200)}` : ""}${n.content ? ` 正文摘录：${n.content.slice(0, 300)}` : ""}`).join("\n")}` +
            (edgeRows.length ? `\n连线：${edgeRows.map((e) => `「${titleOf(e.fromNodeId)}」→「${titleOf(e.toNodeId)}」`).join("；")}` : "");
        }
      }

      // 历史（最近 10 条）
      const history = await db.select().from(schema.chatMessages)
        .where(eq(schema.chatMessages.scope, args.scope)).orderBy(desc(schema.chatMessages.id)).limit(11);
      const historyText = history.reverse()
        .filter((m) => m.id !== userRow.id)
        .filter((m) => args.scope === "portal" || m.projectId === (args.projectId ?? null))
        .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.text.slice(0, 1500)}`)
        .join("\n");

      const system = "你是影像创作工作台的创作助手，擅长剧本、分镜、镜头语言、文生图/文生视频提示词与短片制作流程。回答具体、可直接执行；需要拆分镜时按镜号给出景别、画面、运镜、台词/旁白、时长。用中文回答。";
      const userPrompt = `${historyText ? `此前对话：\n${historyText}\n\n` : ""}用户本轮：${args.text}${canvasBlock}${skillBlock}`;

      let reply = "";
      let ok = true;
      let note = "";
      try {
        if (args.model === "external") {
          const cfg = await channelCfg(ctx, "chat");
          const dataUri = args.imageBase64 ? `data:${args.imageMimeType};base64,${args.imageBase64}` : undefined;
          reply = await extChat(cfg, args.extModel, system, userPrompt, dataUri);
        } else {
          const images = args.imageBase64 && (args.imageMimeType === "image/jpeg" || args.imageMimeType === "image/png")
            ? [{ dataBase64: args.imageBase64, mimeType: args.imageMimeType as "image/jpeg" | "image/png" }]
            : undefined;
          const out = await ctx.inference.complete(userPrompt, {
            system, schema: z.object({ reply: z.string() }), timeout_secs: 240, images,
          });
          reply = out.reply;
        }
      } catch (e) {
        ok = false;
        note = e instanceof Error ? e.message : "助手回复失败。";
        reply = `这一轮没能生成回复：${note}`;
      }
      if (used.length && ok) reply += `\n\n（本轮生效技能：${used.map((s) => s.name).join("、")}）`;
      const [assistantRow] = await db.insert(schema.chatMessages).values({
        scope: args.scope, projectId: args.projectId ?? null, role: "assistant",
        text: reply, state: ok ? "done" : "failed", attachmentsJson: "[]", createdAt: now(),
      }).returning();
      if (!assistantRow) throw new Error("保存回复失败。");
      ctx.invalidateQueries();
      return {
        userMessage: await messageOut(ctx, userRow),
        assistantMessage: await messageOut(ctx, assistantRow),
        usedSkills: used.map((s) => s.name), ok, note,
      };
    },
  }),

  clearChat: defineAction({
    description: "清空一份对话记录。",
    request: z.object({ scope: z.enum(["portal", "canvas"]), projectId: z.number().optional() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.scope, args.scope));
      const targets = rows.filter((r) => args.scope === "portal" || r.projectId === (args.projectId ?? null));
      if (targets.length) {
        await db.delete(schema.chatMessages).where(inArray(schema.chatMessages.id, targets.map((t) => t.id)));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---------- 技能库 ----------
  listSkills: defineAction({
    description: "列出技能库全部条目。",
    request: z.object({}),
    response: z.object({ skills: z.array(skillSchema) }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.skills).orderBy(desc(schema.skills.updatedAt));
      return {
        skills: rows.map((r) => ({
          id: r.id, name: r.name, category: r.category, summary: r.summary, body: r.body,
          enabled: r.enabled === 1, createdAt: r.createdAt, updatedAt: r.updatedAt,
        })),
      };
    },
  }),

  createSkill: defineAction({
    description: "新建一条技能（影像制作指令）。",
    request: z.object({
      name: z.string().trim().min(1).max(120), category: z.string().max(60).default(""),
      summary: z.string().max(500).default(""), body: z.string().max(50000).default(""),
    }),
    response: z.object({ skill: skillSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const t = now();
      const [row] = await db.insert(schema.skills).values({
        name: args.name, category: args.category, summary: args.summary, body: args.body,
        enabled: 1, createdAt: t, updatedAt: t,
      }).returning();
      if (!row) throw new Error("创建技能失败。");
      ctx.invalidateQueries();
      return {
        skill: {
          id: row.id, name: row.name, category: row.category, summary: row.summary, body: row.body,
          enabled: true, createdAt: row.createdAt, updatedAt: row.updatedAt,
        },
      };
    },
  }),

  updateSkill: defineAction({
    description: "更新技能内容或启用开关。",
    request: z.object({
      id: z.number(), name: z.string().trim().min(1).max(120).optional(),
      category: z.string().max(60).optional(), summary: z.string().max(500).optional(),
      body: z.string().max(50000).optional(), enabled: z.boolean().optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { id, enabled, ...rest } = args;
      await db.update(schema.skills).set({
        ...rest, ...(enabled === undefined ? {} : { enabled: enabled ? 1 : 0 }), updatedAt: now(),
      }).where(eq(schema.skills.id, id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteSkill: defineAction({
    description: "删除一条技能。",
    request: z.object({ id: z.number() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.skills).where(eq(schema.skills.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---------- 外部模型设置 ----------
  getApiSettings: defineAction({
    description: "读取外部模型四通道设置（Key 只回是否已填与末 4 位）。",
    request: z.object({}),
    response: z.object({
      chat: channelOut, image: channelOut, video: channelOut, voice: channelOut,
    }),
    async handler(ctx) {
      return {
        chat: channelMasked(await channelCfg(ctx, "chat")),
        image: channelMasked(await channelCfg(ctx, "image")),
        video: channelMasked(await channelCfg(ctx, "video")),
        voice: channelMasked(await channelCfg(ctx, "voice")),
      };
    },
  }),

  saveApiSettings: defineAction({
    description: "保存外部模型四通道设置（Key 留空表示不改，clearKey 表示清除）。",
    request: z.object({
      chat: channelInput, image: channelInput, video: channelInput, voice: channelInput,
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await settingsRow(ctx);
      const resolveKey = (input: z.infer<typeof channelInput>, old: string) =>
        input.clearKey ? "" : input.apiKey.trim() ? input.apiKey.trim() : old;
      const values = {
        id: 1,
        chatBaseUrl: args.chat.baseUrl.trim(), chatModel: args.chat.model.trim(),
        chatApiKey: resolveKey(args.chat, existing?.chatApiKey ?? ""),
        chatModelsJson: JSON.stringify(args.chat.models),
        imageBaseUrl: args.image.baseUrl.trim(), imageModel: args.image.model.trim(),
        imageApiKey: resolveKey(args.image, existing?.imageApiKey ?? ""),
        imageModelsJson: JSON.stringify(args.image.models),
        videoBaseUrl: args.video.baseUrl.trim(), videoModel: args.video.model.trim(),
        videoApiKey: resolveKey(args.video, existing?.videoApiKey ?? ""),
        videoModelsJson: JSON.stringify(args.video.models),
        voiceBaseUrl: args.voice.baseUrl.trim(), voiceModel: args.voice.model.trim(),
        voiceApiKey: resolveKey(args.voice, existing?.voiceApiKey ?? ""),
        voiceModelsJson: JSON.stringify(args.voice.models),
        updatedAt: now(),
      };
      if (existing) await db.update(schema.apiSettings).set(values).where(eq(schema.apiSettings.id, 1));
      else await db.insert(schema.apiSettings).values(values);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  testApiConnection: defineAction({
    description: "测试一条外部通道的连接（GET /models，不生成内容）。",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
      baseUrl: z.string().max(500).default(""), apiKey: z.string().max(500).default(""),
    }),
    response: z.object({ ok: z.boolean(), note: z.string(), modelCount: z.number() }),
    async handler(ctx, args) {
      const saved = await channelCfg(ctx, args.channel);
      const cfg: ChannelCfg = {
        baseUrl: args.baseUrl.trim() || saved.baseUrl,
        apiKey: args.apiKey.trim() || saved.apiKey,
        model: saved.model, models: saved.models,
      };
      try {
        const models = await fetchModelList(cfg);
        return { ok: true, note: `连接正常，接口返回 ${models.length} 个模型。`, modelCount: models.length };
      } catch (e) {
        return { ok: false, note: e instanceof Error ? e.message : "连接失败。", modelCount: 0 };
      }
    },
  }),

  listApiModels: defineAction({
    description: "拉取一条外部通道的模型列表供勾选。",
    request: z.object({
      channel: z.enum(["chat", "image", "video", "voice"]),
      baseUrl: z.string().max(500).default(""), apiKey: z.string().max(500).default(""),
    }),
    response: z.object({ models: z.array(z.string()), ok: z.boolean(), note: z.string() }),
    async handler(ctx, args) {
      const saved = await channelCfg(ctx, args.channel);
      const cfg: ChannelCfg = {
        baseUrl: args.baseUrl.trim() || saved.baseUrl,
        apiKey: args.apiKey.trim() || saved.apiKey,
        model: saved.model, models: saved.models,
      };
      try {
        const models = await fetchModelList(cfg);
        return { models, ok: true, note: `已加载 ${models.length} 个模型，勾选后出现在各处下拉里。` };
      } catch (e) {
        return { models: [], ok: false, note: e instanceof Error ? e.message : "加载模型失败。" };
      }
    },
  }),

  // ---------- 导演台 ----------
  getDirectorScene: defineAction({
    description: "读取导演台节点的场景文档（每个导演台节点独立一套场景）。",
    request: z.object({ nodeId: z.number() }),
    response: z.object({ name: z.string(), docJson: z.string(), updatedAt: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.directorScenes)
        .where(eq(schema.directorScenes.nodeId, args.nodeId)).limit(1);
      const row = rows[0];
      if (!row) return { name: "", docJson: "{}", updatedAt: 0 };
      return { name: row.name, docJson: row.docJson, updatedAt: row.updatedAt };
    },
  }),

  saveDirectorScene: defineAction({
    description: "保存导演台场景文档，并把分镜摘要写回节点卡片。",
    request: z.object({
      nodeId: z.number(), name: z.string().max(200).default(""),
      docJson: z.string().min(2).max(2_000_000),
      summary: z.string().max(5000).default(""),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.directorScenes)
        .where(eq(schema.directorScenes.nodeId, args.nodeId)).limit(1);
      if (existing[0]) {
        await db.update(schema.directorScenes)
          .set({ name: args.name, docJson: args.docJson, updatedAt: now() })
          .where(eq(schema.directorScenes.nodeId, args.nodeId));
      } else {
        await db.insert(schema.directorScenes).values({
          nodeId: args.nodeId, name: args.name, docJson: args.docJson, updatedAt: now(),
        });
      }
      if (args.summary) {
        await patchNode(ctx, args.nodeId, { content: args.summary, status: "done", statusNote: "场景已保存" });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---------- 统计与备份 ----------
  stats: defineAction({
    description: "工作台数据统计：项目/节点/连线/技能计数、类型分布、生成数与耗时、最近动态。",
    request: z.object({}),
    response: z.object({
      projectCount: z.number(), trashedCount: z.number(),
      nodeCount: z.number(), edgeCount: z.number(), skillCount: z.number(),
      enabledSkillCount: z.number(), chatCount: z.number(),
      byKind: z.array(z.object({ kind: kindEnum, count: z.number() })),
      generatedCount: z.number(), totalGenSeconds: z.number(),
      recentProjects: z.array(projectSchema),
      recentNodes: z.array(z.object({
        id: z.number(), projectId: z.number(), projectName: z.string(),
        kind: kindEnum, title: z.string(), status: statusEnum, updatedAt: z.number(),
      })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const projectRows = await db.select().from(schema.projects);
      const nodeRows = await db.select().from(schema.nodes);
      const edgeRows = await db.select().from(schema.edges);
      const skillRows = await db.select().from(schema.skills);
      const chatRows = await db.select().from(schema.chatMessages);
      const active = projectRows.filter((p) => !p.deletedAt);
      const kinds: NodeRow["kind"][] = ["text", "image", "video", "audio", "director"];
      const generated = nodeRows.filter((n) => n.genSeconds !== null);
      return {
        projectCount: active.length,
        trashedCount: projectRows.length - active.length,
        nodeCount: nodeRows.length, edgeCount: edgeRows.length,
        skillCount: skillRows.length,
        enabledSkillCount: skillRows.filter((s) => s.enabled === 1).length,
        chatCount: chatRows.length,
        byKind: kinds.map((kind) => ({ kind, count: nodeRows.filter((n) => n.kind === kind).length })),
        generatedCount: generated.length,
        totalGenSeconds: generated.reduce((sum, n) => sum + (n.genSeconds ?? 0), 0),
        recentProjects: [...active]
          .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt).slice(0, 6)
          .map((p) => projectOut(p,
            nodeRows.filter((n) => n.projectId === p.id).length,
            edgeRows.filter((e) => e.projectId === p.id).length)),
        recentNodes: [...nodeRows]
          .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 10)
          .map((n) => ({
            id: n.id, projectId: n.projectId,
            projectName: projectRows.find((p) => p.id === n.projectId)?.name ?? "",
            kind: n.kind, title: n.title, status: n.status, updatedAt: n.updatedAt,
          })),
      };
    },
  }),

  importBackup: defineAction({
    description: "导入备份文件恢复项目/节点/连线/媒体；内容完全相同的项目自动跳过不翻倍。",
    request: z.object({ dataJson: z.string().min(2).max(90_000_000) }),
    response: z.object({
      ok: z.boolean(), note: z.string(),
      importedProjects: z.number(), skippedProjects: z.number(), importedNodes: z.number(),
    }),
    async handler(ctx, args) {
      let parsed: unknown;
      try { parsed = JSON.parse(args.dataJson); } catch {
        return { ok: false, note: "备份文件不是有效的 JSON。", importedProjects: 0, skippedProjects: 0, importedNodes: 0 };
      }
      const root = parsed as { format?: string; projects?: unknown[] };
      if (!root || !Array.isArray(root.projects)) {
        return { ok: false, note: "这不是工作台导出的备份文件（缺少 projects）。", importedProjects: 0, skippedProjects: 0, importedNodes: 0 };
      }
      const db = ctx.db<typeof schema>();
      // 现有项目指纹：名称 + 节点（类型/标题/提示词）集合
      const existingProjects = await db.select().from(schema.projects).where(isNull(schema.projects.deletedAt));
      const existingNodes = await db.select().from(schema.nodes);
      const fingerprint = (name: string, items: string[]) => `${name}|${[...items].sort().join("|")}`;
      const existingPrints = new Set(existingProjects.map((p) => fingerprint(p.name,
        existingNodes.filter((n) => n.projectId === p.id).map((n) => `${n.kind}:${n.title}:${n.prompt}`))));

      let importedProjects = 0;
      let skippedProjects = 0;
      let importedNodes = 0;
      for (const rawProject of root.projects) {
        const p = rawProject as {
          name?: string;
          nodes?: {
            key?: string; kind?: string; x?: number; y?: number; w?: number; h?: number; z?: number;
            title?: string; prompt?: string; content?: string; settingsJson?: string;
            mimeType?: string | null; mediaBase64?: string | null; directorDocJson?: string | null;
          }[];
          edges?: { fromKey?: string; toKey?: string }[];
        };
        const name = (p.name ?? "导入的项目").slice(0, 120);
        const pNodes = Array.isArray(p.nodes) ? p.nodes : [];
        const print = fingerprint(name, pNodes.map((n) => `${n.kind}:${n.title ?? ""}:${n.prompt ?? ""}`));
        if (existingPrints.has(print)) { skippedProjects++; continue; }
        const t = now();
        const [project] = await db.insert(schema.projects).values({
          name, createdAt: t, updatedAt: t, lastOpenedAt: t, deletedAt: null,
        }).returning();
        if (!project) continue;
        const idByKey = new Map<string, number>();
        for (const n of pNodes) {
          const kind = (["text", "image", "video", "audio", "director"].includes(n.kind ?? "")
            ? n.kind : "text") as NodeRow["kind"];
          let blobKey: string | null = null;
          if (n.mediaBase64) {
            const ext = ((n.mimeType ?? "").split("/")[1] ?? "bin").replace(/[^a-z0-9]/gi, "").slice(0, 8) || "bin";
            blobKey = `uploads/import-${now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`;
            await ctx.blobs.put(blobKey, base64ToBytes(n.mediaBase64), { contentType: n.mimeType ?? undefined });
          }
          const row = await insertNode(ctx, {
            projectId: project.id, kind,
            x: n.x ?? 0, y: n.y ?? 0, w: n.w, h: n.h, z: n.z,
            title: (n.title ?? "").slice(0, 200), prompt: (n.prompt ?? "").slice(0, 20000),
            content: (n.content ?? "").slice(0, 200000),
            blobKey, mimeType: n.mimeType ?? null,
            status: blobKey || n.content ? "done" : "idle",
            settingsJson: n.settingsJson ?? "{}",
          });
          if (n.key) idByKey.set(n.key, row.id);
          if (kind === "director" && n.directorDocJson) {
            await db.insert(schema.directorScenes).values({
              nodeId: row.id, name: n.title ?? "", docJson: n.directorDocJson, updatedAt: now(),
            });
          }
          importedNodes++;
        }
        for (const e of Array.isArray(p.edges) ? p.edges : []) {
          const from = e.fromKey ? idByKey.get(e.fromKey) : undefined;
          const to = e.toKey ? idByKey.get(e.toKey) : undefined;
          if (from && to && from !== to) {
            await db.insert(schema.edges).values({
              projectId: project.id, fromNodeId: from, toNodeId: to, createdAt: now(),
            });
          }
        }
        existingPrints.add(print);
        importedProjects++;
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        note: `导入完成：新增 ${importedProjects} 个项目、${importedNodes} 个节点${skippedProjects ? `，跳过 ${skippedProjects} 个内容相同的项目` : ""}。`,
        importedProjects, skippedProjects, importedNodes,
      };
    },
  }),
} satisfies ActionsModule;

async function fetchModelList(cfg: ChannelCfg): Promise<string[]> {
  const res = await extFetch(cfg, "/models");
  const data = (await res.json()) as { data?: { id?: string }[] };
  const ids = (data.data ?? []).map((m) => m.id ?? "").filter(Boolean);
  return [...new Set(ids)].sort();
}

function pickVideoUrl(data: Record<string, unknown>): string {
  const candidates: unknown[] = [
    data.url, data.video_url, data.output_url, data.result_url,
    (data.data as Record<string, unknown> | undefined)?.url,
    (data.output as Record<string, unknown> | undefined)?.url,
    Array.isArray(data.data) ? (data.data[0] as Record<string, unknown> | undefined)?.url : undefined,
  ];
  for (const c of candidates) if (typeof c === "string" && /^https?:\/\//.test(c)) return c;
  return "";
}

function pickTaskId(data: Record<string, unknown>): string {
  const candidates: unknown[] = [
    data.id, data.task_id, data.taskId,
    (data.data as Record<string, unknown> | undefined)?.id,
    (data.data as Record<string, unknown> | undefined)?.task_id,
  ];
  for (const c of candidates) if (typeof c === "string" && c) return c;
  if (typeof data.id === "number") return String(data.id);
  return "";
}

async function storeRemoteVideo(ctx: Ctx, node: NodeRow, url: string): Promise<NodeRow> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载成片失败（${res.status}）。`);
  const mimeType = res.headers.get("content-type")?.split(";")[0] ?? "video/mp4";
  const bytes = new Uint8Array(await res.arrayBuffer());
  const key = `gen/video-${node.id}-${now()}.${mimeType.includes("webm") ? "webm" : "mp4"}`;
  await ctx.blobs.put(key, bytes, { contentType: mimeType });
  return patchNode(ctx, node.id, {
    blobKey: key, mimeType, status: "done", statusNote: "视频已生成",
  });
}

