// 影像创作工作台数据表：项目 / 节点 / 连线 / 对话 / 技能 / 外部模型设置 / 导演台场景。
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  lastOpenedAt: integer("last_opened_at").notNull(),
  deletedAt: integer("deleted_at"),
});

export const nodes = sqliteTable("nodes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  kind: text("kind", { enum: ["text", "image", "video", "audio", "director"] }).notNull(),
  x: real("x").notNull().default(0),
  y: real("y").notNull().default(0),
  w: real("w").notNull().default(280),
  h: real("h").notNull().default(220),
  z: integer("z").notNull().default(0),
  title: text("title").notNull().default(""),
  prompt: text("prompt").notNull().default(""),
  content: text("content").notNull().default(""),
  blobKey: text("blob_key"),
  mimeType: text("mime_type"),
  status: text("status", { enum: ["idle", "pending", "done", "failed"] }).notNull().default("idle"),
  statusNote: text("status_note").notNull().default(""),
  settingsJson: text("settings_json").notNull().default("{}"),
  genSeconds: real("gen_seconds"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const edges = sqliteTable("edges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  fromNodeId: integer("from_node_id").notNull(),
  toNodeId: integer("to_node_id").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scope: text("scope", { enum: ["portal", "canvas"] }).notNull().default("portal"),
  projectId: integer("project_id"),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  text: text("text").notNull(),
  state: text("state", { enum: ["done", "pending", "failed"] }).notNull().default("done"),
  attachmentsJson: text("attachments_json").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
});

export const skills = sqliteTable("skills", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  category: text("category").notNull().default(""),
  summary: text("summary").notNull().default(""),
  body: text("body").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const apiSettings = sqliteTable("api_settings", {
  id: integer("id").primaryKey(),
  chatBaseUrl: text("chat_base_url").notNull().default(""),
  chatApiKey: text("chat_api_key").notNull().default(""),
  chatModel: text("chat_model").notNull().default(""),
  chatModelsJson: text("chat_models_json").notNull().default("[]"),
  imageBaseUrl: text("image_base_url").notNull().default(""),
  imageApiKey: text("image_api_key").notNull().default(""),
  imageModel: text("image_model").notNull().default(""),
  imageModelsJson: text("image_models_json").notNull().default("[]"),
  videoBaseUrl: text("video_base_url").notNull().default(""),
  videoApiKey: text("video_api_key").notNull().default(""),
  videoModel: text("video_model").notNull().default(""),
  videoModelsJson: text("video_models_json").notNull().default("[]"),
  voiceBaseUrl: text("voice_base_url").notNull().default(""),
  voiceApiKey: text("voice_api_key").notNull().default(""),
  voiceModel: text("voice_model").notNull().default(""),
  voiceModelsJson: text("voice_models_json").notNull().default("[]"),
  updatedAt: integer("updated_at").notNull().default(0),
});

export const directorScenes = sqliteTable("director_scenes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  nodeId: integer("node_id").notNull().unique(),
  name: text("name").notNull().default(""),
  docJson: text("doc_json").notNull().default("{}"),
  updatedAt: integer("updated_at").notNull(),
});
