// 3D 导演台：摆舞台、加人物与道具、设机位与运镜、调灯光环境、时间轴分镜编排。
// 每个导演台节点有自己独立的一套场景，改动自动保存。
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as THREE from "three";
import { api } from "./api";

export type StageObjectType = "character" | "prop" | "camera" | "light";
export interface StageObject {
  id: string;
  type: StageObjectType;
  name: string;
  x: number; z: number; rotY: number; scale: number; height: number;
  color: string;
  propKind: string; // prop: table/chair/door/tree/car/lamp/box/wall/sofa
  pose: string; // character: stand/walk/sit/point/wave
  focal: number; // camera mm
  intensity: number; // light
}
export interface Shot {
  id: string; name: string; cameraName: string; duration: number;
  movement: string; note: string; thumb: string; focal: number;
}
export interface DirectorDoc {
  name: string;
  env: { preset: string; bg: string; ground: string; ambient: number; sun: number; sunAngle: number; fog: boolean };
  objects: StageObject[];
  shots: Shot[];
}

const uid = () => Math.random().toString(36).slice(2, 10);

export function defaultDirectorDoc(name = "导演台场景"): DirectorDoc {
  return {
    name,
    env: { preset: "黄昏", bg: "#2b2118", ground: "#4a3b2a", ambient: 0.55, sun: 1.6, sunAngle: 40, fog: false },
    objects: [
      { id: uid(), type: "character", name: "主角", x: 0, z: 0, rotY: 180, scale: 1, height: 0, color: "#b5533c", propKind: "", pose: "stand", focal: 35, intensity: 1 },
      { id: uid(), type: "character", name: "配角", x: 1.8, z: -0.6, rotY: 235, scale: 0.96, height: 0, color: "#3c5a78", propKind: "", pose: "stand", focal: 35, intensity: 1 },
      { id: uid(), type: "prop", name: "桌子", x: 0.9, z: -0.3, rotY: 0, scale: 1, height: 0, color: "#7a5c3e", propKind: "table", pose: "", focal: 35, intensity: 1 },
      { id: uid(), type: "camera", name: "机位 A", x: 0.4, z: 5.2, rotY: 180, scale: 1, height: 1.6, color: "#f5b83d", propKind: "", pose: "", focal: 35, intensity: 1 },
      { id: uid(), type: "camera", name: "机位 B", x: -3.6, z: 2.4, rotY: 125, scale: 1, height: 1.4, color: "#4cc2c0", propKind: "", pose: "", focal: 50, intensity: 1 },
      { id: uid(), type: "light", name: "主光", x: -2.6, z: 2.8, rotY: 0, scale: 1, height: 2.6, color: "#ffd9a0", propKind: "", pose: "", focal: 35, intensity: 14 },
    ],
    shots: [],
  };
}

export function directorSummary(doc: DirectorDoc): string {
  const chars = doc.objects.filter((o) => o.type === "character").map((o) => o.name);
  const cams = doc.objects.filter((o) => o.type === "camera").map((o) => `${o.name}(${o.focal}mm)`);
  const total = doc.shots.reduce((s, sh) => s + sh.duration, 0);
  return [
    `场景：${doc.name}（${doc.env.preset}）`,
    chars.length ? `人物：${chars.join("、")}` : "",
    cams.length ? `机位：${cams.join("、")}` : "",
    doc.shots.length ? `分镜 ${doc.shots.length} 镜 · 总时长约 ${total} 秒` : "尚未排分镜，打开导演台开始摆机位。",
  ].filter(Boolean).join("\n");
}

export function directorShotListText(doc: DirectorDoc): string {
  const lines = [`《${doc.name}》分镜表（${doc.env.preset}）`, ""];
  doc.shots.forEach((sh, i) => {
    lines.push(`镜${String(i + 1).padStart(2, "0")} · ${sh.name} · ${sh.cameraName} · ${sh.focal}mm · ${sh.movement} · 约${sh.duration}秒`);
    if (sh.note) lines.push(`  ${sh.note}`);
  });
  const total = doc.shots.reduce((s, sh) => s + sh.duration, 0);
  lines.push("", `共 ${doc.shots.length} 镜，总时长约 ${total} 秒。`);
  return lines.join("\n");
}

export function directorPromptPackText(doc: DirectorDoc): string {
  const chars = doc.objects.filter((o) => o.type === "character");
  const props = doc.objects.filter((o) => o.type === "prop");
  const lines = [
    `场景设定：${doc.name}，${doc.env.preset}光线。`,
    chars.length ? `人物站位：${chars.map((c) => `${c.name}在(${c.x.toFixed(1)}, ${c.z.toFixed(1)})朝向${Math.round(c.rotY)}°`).join("；")}。` : "",
    props.length ? `道具：${props.map((p) => p.name).join("、")}。` : "",
    "",
    "逐镜生成提示词：",
  ].filter(Boolean);
  doc.shots.forEach((sh, i) => {
    lines.push(`镜${String(i + 1).padStart(2, "0")}（${sh.cameraName}，${sh.focal}mm，${sh.movement}，约${sh.duration}秒）：${sh.note || sh.name}，电影感，写实光影，低饱和。`);
  });
  return lines.join("\n");
}

const ENV_PRESETS: Record<string, DirectorDoc["env"]> = {
  "清晨": { preset: "清晨", bg: "#a8bfd4", ground: "#6d7a68", ambient: 0.75, sun: 1.5, sunAngle: 65, fog: true },
  "正午": { preset: "正午", bg: "#bcd7ea", ground: "#7d8a72", ambient: 0.95, sun: 2.2, sunAngle: 20, fog: false },
  "黄昏": { preset: "黄昏", bg: "#2b2118", ground: "#4a3b2a", ambient: 0.55, sun: 1.6, sunAngle: 40, fog: false },
  "夜晚": { preset: "夜晚", bg: "#0d1220", ground: "#232733", ambient: 0.3, sun: 0.5, sunAngle: 120, fog: true },
  "影棚": { preset: "影棚", bg: "#1c1d21", ground: "#33353c", ambient: 0.7, sun: 1.2, sunAngle: 30, fog: false },
};
const PROP_KINDS: { kind: string; label: string }[] = [
  { kind: "table", label: "桌子" }, { kind: "chair", label: "椅子" }, { kind: "door", label: "门" },
  { kind: "tree", label: "树" }, { kind: "car", label: "汽车" }, { kind: "lamp", label: "路灯" },
  { kind: "box", label: "箱子" }, { kind: "wall", label: "墙" }, { kind: "sofa", label: "沙发" },
];
const POSES = [
  { v: "stand", label: "站立" }, { v: "walk", label: "行走" }, { v: "sit", label: "坐下" },
  { v: "point", label: "指向" }, { v: "wave", label: "招手" },
];
const MOVEMENTS = ["固定", "推近", "拉远", "左摇", "右摇", "横移跟随", "升起", "降下", "手持"];
const TYPE_LABEL: Record<StageObjectType, string> = {
  character: "人物", prop: "道具", camera: "机位", light: "灯光",
};

function mat(color: string, rough = 0.85): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: new THREE.Color(color), roughness: rough, metalness: 0.05 });
}
function box(w: number, h: number, d: number, color: string, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
  m.position.set(x, y, z); m.castShadow = true; m.receiveShadow = true;
  return m;
}
function cyl(rt: number, rb: number, h: number, color: string, x = 0, y = 0, z = 0): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, 14), mat(color));
  m.position.set(x, y, z); m.castShadow = true;
  return m;
}
function labelSprite(text: string, color = "#ffffff"): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 256; canvas.height = 64;
  const g = canvas.getContext("2d");
  if (g) {
    g.font = "600 30px 'PingFang SC', sans-serif";
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillStyle = "rgba(0,0,0,0.45)";
    const w = Math.min(250, g.measureText(text).width + 28);
    g.beginPath(); g.roundRect((256 - w) / 2, 10, w, 44, 12); g.fill();
    g.fillStyle = color;
    g.fillText(text, 128, 34, 240);
  }
  const tex = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(1.15, 0.29, 1);
  return sprite;
}

function buildCharacter(o: StageObject): THREE.Group {
  const g = new THREE.Group();
  const skin = "#d9a37e";
  const pants = "#33363e";
  const sit = o.pose === "sit";
  const hipY = sit ? 0.52 : 0.92;
  // 腿
  for (const side of [-1, 1]) {
    const leg = new THREE.Group();
    leg.position.set(side * 0.11, hipY, 0);
    const thigh = cyl(0.075, 0.06, 0.46, pants, 0, -0.23, 0);
    const shin = cyl(0.055, 0.045, 0.46, pants, 0, -0.68, 0);
    const shoe = box(0.11, 0.07, 0.26, "#1d1d20", 0, -0.9, 0.05);
    leg.add(thigh, shin, shoe);
    if (sit) { leg.rotation.x = -Math.PI / 2.15; shin.position.set(0, -0.46, -0.2); shoe.position.set(0, -0.48, -0.24); }
    if (o.pose === "walk") leg.rotation.x = side * 0.55;
    g.add(leg);
  }
  // 躯干
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.21, 0.42, 6, 14), mat(o.color));
  torso.position.y = hipY + 0.38; torso.castShadow = true;
  g.add(torso);
  // 手臂
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(side * 0.26, hipY + 0.62, 0);
    const upper = cyl(0.06, 0.05, 0.58, o.color, 0, -0.27, 0);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.065, 12, 10), mat(skin));
    hand.position.y = -0.6; hand.castShadow = true;
    arm.add(upper, hand);
    arm.rotation.z = side * 0.14;
    if (o.pose === "walk") arm.rotation.x = -side * 0.6;
    if (o.pose === "point" && side === 1) arm.rotation.x = -Math.PI / 2;
    if (o.pose === "wave" && side === 1) { arm.rotation.z = -2.6; arm.rotation.x = 0.3; }
    g.add(arm);
  }
  // 头
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.155, 20, 16), mat(skin, 0.65));
  head.position.y = hipY + 0.92; head.castShadow = true;
  const hair = new THREE.Mesh(
    new THREE.SphereGeometry(0.163, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), mat("#2a211c", 0.95));
  hair.position.y = hipY + 0.945;
  g.add(head, hair);
  return g;
}

function buildProp(o: StageObject): THREE.Group {
  const g = new THREE.Group();
  const c = o.color;
  switch (o.propKind) {
    case "table":
      g.add(box(1.5, 0.07, 0.85, c, 0, 0.74, 0));
      for (const sx of [-0.66, 0.66]) for (const sz of [-0.34, 0.34]) g.add(box(0.07, 0.72, 0.07, c, sx, 0.36, sz));
      break;
    case "chair":
      g.add(box(0.48, 0.06, 0.46, c, 0, 0.46, 0), box(0.48, 0.55, 0.06, c, 0, 0.78, -0.21));
      for (const sx of [-0.2, 0.2]) for (const sz of [-0.19, 0.19]) g.add(box(0.05, 0.46, 0.05, c, sx, 0.23, sz));
      break;
    case "door":
      g.add(box(0.12, 2.3, 0.18, "#5a4632", -0.55, 1.15, 0), box(0.12, 2.3, 0.18, "#5a4632", 0.55, 1.15, 0),
        box(1.22, 0.12, 0.18, "#5a4632", 0, 2.32, 0), box(0.98, 2.2, 0.07, c, 0, 1.1, 0));
      break;
    case "tree": {
      g.add(cyl(0.09, 0.14, 1.5, "#5a4230", 0, 0.75, 0));
      const leaf = new THREE.Mesh(new THREE.IcosahedronGeometry(0.95, 1), mat(c, 0.95));
      leaf.position.y = 2.15; leaf.castShadow = true;
      const leaf2 = new THREE.Mesh(new THREE.IcosahedronGeometry(0.62, 1), mat(c, 0.95));
      leaf2.position.set(0.55, 1.7, 0.25); leaf2.castShadow = true;
      g.add(leaf, leaf2);
      break;
    }
    case "car": {
      g.add(box(1.85, 0.52, 4.1, c, 0, 0.55, 0), box(1.65, 0.5, 2.0, "#20242c", 0, 1.02, -0.15));
      for (const sx of [-0.82, 0.82]) for (const sz of [-1.35, 1.35]) {
        const wheel = cyl(0.34, 0.34, 0.22, "#141416", sx, 0.34, sz);
        wheel.rotation.z = Math.PI / 2;
        g.add(wheel);
      }
      break;
    }
    case "lamp":
      g.add(cyl(0.045, 0.06, 3.1, "#2c2e33", 0, 1.55, 0));
      g.add(box(0.7, 0.06, 0.06, "#2c2e33", 0.32, 3.08, 0));
      { const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.11, 14, 12),
          new THREE.MeshStandardMaterial({ color: "#ffe6b0", emissive: "#ffca66", emissiveIntensity: 2.2 }));
        bulb.position.set(0.62, 2.98, 0); g.add(bulb); }
      break;
    case "wall":
      g.add(box(3.4, 2.6, 0.18, c, 0, 1.3, 0));
      break;
    case "sofa":
      g.add(box(2.0, 0.45, 0.9, c, 0, 0.42, 0), box(2.0, 0.65, 0.24, c, 0, 0.85, -0.36),
        box(0.24, 0.62, 0.9, c, -0.98, 0.62, 0), box(0.24, 0.62, 0.9, c, 0.98, 0.62, 0));
      break;
    default:
      g.add(box(0.72, 0.72, 0.72, c, 0, 0.36, 0));
  }
  return g;
}

function buildCameraObject(o: StageObject): THREE.Group {
  const g = new THREE.Group();
  const h = Math.max(0.4, o.height || 1.6);
  for (let i = 0; i < 3; i++) {
    const leg = cyl(0.022, 0.022, h, "#26282e", 0, h / 2, 0);
    const a = (i / 3) * Math.PI * 2;
    leg.position.x = Math.sin(a) * 0.22; leg.position.z = Math.cos(a) * 0.22;
    leg.rotation.z = Math.sin(a) * 0.32; leg.rotation.x = -Math.cos(a) * 0.32;
    g.add(leg);
  }
  const body = box(0.34, 0.24, 0.52, "#1d1f24", 0, h + 0.12, 0);
  const lens = cyl(0.085, 0.1, 0.24, "#101114", 0, h + 0.12, 0.36);
  lens.rotation.x = Math.PI / 2;
  const tally = new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 8),
    new THREE.MeshStandardMaterial({ color: o.color, emissive: o.color, emissiveIntensity: 1.6 }));
  tally.position.set(0.12, h + 0.27, 0.1);
  g.add(body, lens, tally);
  // 视锥示意
  const fov = focalToFov(o.focal);
  const dist = 4.2;
  const halfH = Math.tan(THREE.MathUtils.degToRad(fov / 2)) * dist;
  const halfW = halfH * 1.78;
  const pts: THREE.Vector3[] = [];
  const origin = new THREE.Vector3(0, h + 0.12, 0.45);
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
    pts.push(origin.clone(), new THREE.Vector3(sx * halfW, h + 0.12 + sy * halfH, 0.45 + dist));
  }
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]] as const;
  for (let i = 0; i < 4; i++) {
    const a = corners[i]!; const b = corners[i + 1]!;
    pts.push(new THREE.Vector3(a[0] * halfW, h + 0.12 + a[1] * halfH, 0.45 + dist),
      new THREE.Vector3(b[0] * halfW, h + 0.12 + b[1] * halfH, 0.45 + dist));
  }
  const geo = new THREE.BufferGeometry().setFromPoints(pts);
  const lines = new THREE.LineSegments(geo,
    new THREE.LineBasicMaterial({ color: new THREE.Color(o.color), transparent: true, opacity: 0.4 }));
  g.add(lines);
  return g;
}

function buildLightObject(o: StageObject): THREE.Group {
  const g = new THREE.Group();
  const h = Math.max(0.5, o.height || 2.4);
  g.add(cyl(0.025, 0.025, h, "#26282e", 0, h / 2, 0));
  const head = box(0.34, 0.26, 0.14, "#1d1f24", 0, h + 0.1, 0);
  const face = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.22),
    new THREE.MeshStandardMaterial({ color: o.color, emissive: o.color, emissiveIntensity: 2.4, side: THREE.DoubleSide }));
  face.position.set(0, h + 0.1, 0.075);
  g.add(head, face);
  const point = new THREE.PointLight(new THREE.Color(o.color), o.intensity, 18, 1.6);
  point.position.set(0, h + 0.1, 0.3);
  g.add(point);
  return g;
}

export function focalToFov(focal: number): number {
  const f = Math.min(200, Math.max(10, focal || 35));
  return THREE.MathUtils.radToDeg(2 * Math.atan(12 / f));
}

interface Props {
  nodeId: number;
  nodeTitle: string;
  onClose: () => void;
  onExportText: (title: string, text: string) => void;
}

export function DirectorDesk({ nodeId, nodeTitle, onClose, onExportText }: Props) {
  const sceneQuery = useQuery({
    queryKey: ["director-scene", nodeId],
    queryFn: () => api.getDirectorScene({ nodeId }),
  });
  const [doc, setDoc] = useState<DirectorDoc | null>(null);
  const [selectedId, setSelectedId] = useState<string>("");
  const [saveNote, setSaveNote] = useState("");
  const [playingShot, setPlayingShot] = useState<Shot | null>(null);
  const loadedRef = useRef(false);
  const docRef = useRef<DirectorDoc | null>(null);
  docRef.current = doc;
  const selectedRef = useRef("");
  selectedRef.current = selectedId;
  const playRef = useRef<{ shot: Shot; start: number } | null>(null);

  const save = useMutation({
    mutationFn: (d: DirectorDoc) => api.saveDirectorScene({
      nodeId, name: d.name, docJson: JSON.stringify(d), summary: directorSummary(d),
    }),
    onSuccess: () => setSaveNote("已自动保存"),
    onError: () => setSaveNote("保存失败，改动还在本页，稍后再动一下触发重试"),
  });
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    if (!sceneQuery.data || loadedRef.current) return;
    loadedRef.current = true;
    let parsed: DirectorDoc;
    try {
      const raw: unknown = JSON.parse(sceneQuery.data.docJson || "{}");
      const base = defaultDirectorDoc(nodeTitle || "导演台场景");
      const r = raw as Partial<DirectorDoc>;
      parsed = r && Array.isArray(r.objects)
        ? { name: r.name ?? base.name, env: { ...base.env, ...(r.env ?? {}) }, objects: r.objects, shots: r.shots ?? [] }
        : base;
    } catch {
      parsed = defaultDirectorDoc(nodeTitle || "导演台场景");
    }
    setDoc(parsed);
    const firstCam = parsed.objects.find((o) => o.type === "camera");
    if (firstCam) setSelectedId(firstCam.id);
  }, [sceneQuery.data, nodeTitle]);

  // 自动保存（防抖）
  useEffect(() => {
    if (!doc || !loadedRef.current) return;
    setSaveNote("保存中…");
    const t = setTimeout(() => saveRef.current.mutate(doc), 900);
    return () => clearTimeout(t);
  }, [doc]);

  const selected = doc?.objects.find((o) => o.id === selectedId) ?? null;
  const previewCamera = useMemo(() => {
    if (!doc) return null;
    if (selected?.type === "camera") return selected;
    return doc.objects.find((o) => o.type === "camera") ?? null;
  }, [doc, selected]);

  function updateDoc(fn: (d: DirectorDoc) => DirectorDoc) {
    setDoc((prev) => (prev ? fn(prev) : prev));
  }
  function patchObject(id: string, patch: Partial<StageObject>) {
    updateDoc((d) => ({ ...d, objects: d.objects.map((o) => (o.id === id ? { ...o, ...patch } : o)) }));
  }
  function addObject(type: StageObjectType, propKind = "") {
    if (!doc) return;
    const count = doc.objects.filter((o) => o.type === type).length;
    const base: StageObject = {
      id: uid(), type, name: "", x: (count % 5 - 2) * 0.9, z: type === "camera" ? 4.6 : -0.5 + (count % 3) * 0.7,
      rotY: type === "camera" ? 180 : 0, scale: 1, height: type === "camera" ? 1.6 : type === "light" ? 2.5 : 0,
      color: type === "character" ? "#5b7a52" : type === "camera" ? "#f5b83d" : type === "light" ? "#ffd9a0" : "#8a6f4d",
      propKind, pose: "stand", focal: 35, intensity: 14,
    };
    base.name = type === "prop"
      ? (PROP_KINDS.find((p) => p.kind === propKind)?.label ?? "道具")
      : `${TYPE_LABEL[type]} ${count + 1}`;
    if (type === "character") base.name = `人物 ${count + 1}`;
    if (type === "camera") base.name = `机位 ${String.fromCharCode(65 + count)}`;
    updateDoc((d) => ({ ...d, objects: [...d.objects, base] }));
    setSelectedId(base.id);
  }

  // ---------- three.js 舞台 ----------
  const stageRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const threeRef = useRef<{
    renderer: THREE.WebGLRenderer; preview: THREE.WebGLRenderer;
    scene: THREE.Scene; orbitCam: THREE.PerspectiveCamera; shotCam: THREE.PerspectiveCamera;
    group: THREE.Group;
  } | null>(null);
  const orbitRef = useRef({ az: 0.5, el: 0.62, dist: 11, tx: 0, tz: 0 });

  useEffect(() => {
    const mount = stageRef.current;
    const previewCanvas = previewRef.current;
    if (!mount || !previewCanvas || !doc) return;
    if (threeRef.current) return;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    mount.appendChild(renderer.domElement);
    const preview = new THREE.WebGLRenderer({ canvas: previewCanvas, antialias: true, preserveDrawingBuffer: true });
    const scene = new THREE.Scene();
    const orbitCam = new THREE.PerspectiveCamera(46, 1.6, 0.1, 120);
    const shotCam = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 120);
    const group = new THREE.Group();
    scene.add(group);
    threeRef.current = { renderer, preview, scene, orbitCam, shotCam, group };

    const resize = () => {
      const w = mount.clientWidth || 640;
      const h = mount.clientHeight || 420;
      renderer.setSize(w, h);
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      orbitCam.aspect = w / h;
      orbitCam.updateProjectionMatrix();
      preview.setSize(previewCanvas.clientWidth || 320, previewCanvas.clientHeight || 180, false);
      preview.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    ro.observe(previewCanvas);

    let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const o = orbitRef.current;
      orbitCam.position.set(
        o.tx + Math.sin(o.az) * Math.cos(o.el) * o.dist,
        Math.sin(o.el) * o.dist + 0.6,
        o.tz + Math.cos(o.az) * Math.cos(o.el) * o.dist,
      );
      orbitCam.lookAt(o.tx, 0.9, o.tz);
      renderer.render(scene, orbitCam);
      // 机位预览（含运镜播放）
      const d = docRef.current;
      const cam = d?.objects.find((x) => x.id === selectedRef.current && x.type === "camera")
        ?? d?.objects.find((x) => x.type === "camera");
      if (cam) {
        let { x, z, height, rotY } = cam;
        height = Math.max(0.3, height || 1.6);
        const play = playRef.current;
        if (play) {
          const t = Math.min(1, (performance.now() - play.start) / (play.shot.duration * 1000));
          const dirX = Math.sin(THREE.MathUtils.degToRad(rotY));
          const dirZ = Math.cos(THREE.MathUtils.degToRad(rotY));
          switch (play.shot.movement) {
            case "推近": x += dirX * t * 1.6; z += dirZ * t * 1.6; break;
            case "拉远": x -= dirX * t * 1.6; z -= dirZ * t * 1.6; break;
            case "左摇": rotY -= t * 26; break;
            case "右摇": rotY += t * 26; break;
            case "横移跟随": x += Math.cos(THREE.MathUtils.degToRad(rotY)) * t * 2.2; z -= Math.sin(THREE.MathUtils.degToRad(rotY)) * t * 2.2; break;
            case "升起": height += t * 1.4; break;
            case "降下": height = Math.max(0.35, height - t * 1.0); break;
            case "手持": x += Math.sin(performance.now() / 130) * 0.03; height += Math.cos(performance.now() / 170) * 0.025; break;
            default: break;
          }
          if (t >= 1) { playRef.current = null; setPlayingShot(null); }
        }
        shotCam.fov = focalToFov(cam.focal);
        shotCam.aspect = 16 / 9;
        shotCam.updateProjectionMatrix();
        shotCam.position.set(x, height + 0.12, z);
        const look = new THREE.Vector3(
          x + Math.sin(THREE.MathUtils.degToRad(rotY)) * 6,
          height - 0.25,
          z + Math.cos(THREE.MathUtils.degToRad(rotY)) * 6,
        );
        shotCam.lookAt(look);
        preview.render(scene, shotCam);
      }
    };
    loop();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.dispose();
      preview.dispose();
      mount.removeChild(renderer.domElement);
      threeRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc !== null]);

  // doc 变化时重建场景内容
  useEffect(() => {
    const t = threeRef.current;
    if (!t || !doc) return;
    const { scene, group } = t;
    while (group.children.length) {
      const child = group.children[0]!;
      group.remove(child);
    }
    scene.background = new THREE.Color(doc.env.bg);
    scene.fog = doc.env.fog ? new THREE.Fog(new THREE.Color(doc.env.bg), 14, 34) : null;
    const hemi = new THREE.HemisphereLight(0xffffff, new THREE.Color(doc.env.ground), doc.env.ambient * 1.5);
    group.add(hemi);
    const sun = new THREE.DirectionalLight(0xffe3b3, doc.env.sun);
    const ang = THREE.MathUtils.degToRad(doc.env.sunAngle);
    sun.position.set(Math.sin(ang) * 12, 9, Math.cos(ang) * 12);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -9; sun.shadow.camera.right = 9;
    sun.shadow.camera.top = 9; sun.shadow.camera.bottom = -9;
    group.add(sun);
    const ground = new THREE.Mesh(new THREE.CircleGeometry(16, 48), mat(doc.env.ground, 0.98));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    group.add(ground);
    const grid = new THREE.GridHelper(20, 20, 0xf5b83d, 0x888888);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.16;
    grid.position.y = 0.01;
    group.add(grid);
    // 背景墙
    const backdrop = box(22, 7, 0.2, doc.env.bg, 0, 3.5, -7.5);
    backdrop.castShadow = false;
    group.add(backdrop);

    for (const o of doc.objects) {
      let obj: THREE.Group;
      if (o.type === "character") obj = buildCharacter(o);
      else if (o.type === "prop") obj = buildProp(o);
      else if (o.type === "camera") obj = buildCameraObject(o);
      else obj = buildLightObject(o);
      obj.position.set(o.x, 0, o.z);
      obj.rotation.y = THREE.MathUtils.degToRad(o.rotY);
      obj.scale.setScalar(o.scale || 1);
      obj.userData.objectId = o.id;
      obj.traverse((child) => { child.userData.objectId = o.id; });
      const labelY = o.type === "camera" || o.type === "light" ? (o.height || 1.6) + 0.62
        : o.type === "character" ? 2.15 : 1.35;
      const label = labelSprite(o.name, o.id === selectedId ? "#f5b83d" : "#ffffff");
      label.position.y = labelY;
      obj.add(label);
      if (o.id === selectedId) {
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(0.52, 0.62, 40),
          new THREE.MeshBasicMaterial({ color: 0xf5b83d, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
        );
        ring.rotation.x = -Math.PI / 2;
        ring.position.y = 0.02;
        obj.add(ring);
      }
      group.add(obj);
    }
  }, [doc, selectedId]);

  // 指针交互：点选 / 拖物体 / 拖空地旋转视角 / 双指缩放
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{ mode: "orbit" | "move" | "pinch"; objectId?: string; lastX: number; lastY: number; pinchDist?: number } | null>(null);

  function groundPoint(clientX: number, clientY: number): THREE.Vector3 | null {
    const t = threeRef.current;
    const mount = stageRef.current;
    if (!t || !mount) return null;
    const rect = mount.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, t.orbitCam);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const hit = new THREE.Vector3();
    return ray.ray.intersectPlane(plane, hit) ? hit : null;
  }
  function pickObject(clientX: number, clientY: number): string | null {
    const t = threeRef.current;
    const mount = stageRef.current;
    if (!t || !mount) return null;
    const rect = mount.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, t.orbitCam);
    const hits = ray.intersectObjects(t.group.children, true);
    for (const hit of hits) {
      const id = hit.object.userData.objectId as string | undefined;
      if (id) return id;
    }
    return null;
  }

  function onStagePointerDown(e: React.PointerEvent) {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      dragRef.current = {
        mode: "pinch", lastX: e.clientX, lastY: e.clientY,
        pinchDist: Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y),
      };
      return;
    }
    const id = pickObject(e.clientX, e.clientY);
    if (id) {
      setSelectedId(id);
      dragRef.current = { mode: "move", objectId: id, lastX: e.clientX, lastY: e.clientY };
    } else {
      dragRef.current = { mode: "orbit", lastX: e.clientX, lastY: e.clientY };
    }
  }
  function onStagePointerMove(e: React.PointerEvent) {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.mode === "pinch" && pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const dist = Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
      if (drag.pinchDist) {
        orbitRef.current.dist = Math.min(26, Math.max(4, orbitRef.current.dist * (drag.pinchDist / Math.max(20, dist))));
      }
      drag.pinchDist = dist;
      return;
    }
    const dx = e.clientX - drag.lastX;
    const dy = e.clientY - drag.lastY;
    drag.lastX = e.clientX; drag.lastY = e.clientY;
    if (drag.mode === "orbit") {
      orbitRef.current.az -= dx * 0.006;
      orbitRef.current.el = Math.min(1.35, Math.max(0.12, orbitRef.current.el + dy * 0.005));
    } else if (drag.mode === "move" && drag.objectId) {
      const p = groundPoint(e.clientX, e.clientY);
      if (p) {
        patchObject(drag.objectId, {
          x: Math.round(Math.min(9, Math.max(-9, p.x)) * 20) / 20,
          z: Math.round(Math.min(9, Math.max(-9, p.z)) * 20) / 20,
        });
      }
    }
  }
  function onStagePointerUp(e: React.PointerEvent) {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size === 0) dragRef.current = null;
  }

  function captureShot() {
    if (!doc || !previewCamera) return;
    const canvas = previewRef.current;
    const thumb = canvas ? canvas.toDataURL("image/jpeg", 0.72) : "";
    const shot: Shot = {
      id: uid(), name: `镜头 ${doc.shots.length + 1}`, cameraName: previewCamera.name,
      duration: 5, movement: "固定", note: "", thumb, focal: previewCamera.focal,
    };
    updateDoc((d) => ({ ...d, shots: [...d.shots, shot] }));
  }
  function patchShot(id: string, patch: Partial<Shot>) {
    updateDoc((d) => ({ ...d, shots: d.shots.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
  }
  function moveShot(id: string, dir: -1 | 1) {
    updateDoc((d) => {
      const idx = d.shots.findIndex((s) => s.id === id);
      const next = idx + dir;
      if (idx < 0 || next < 0 || next >= d.shots.length) return d;
      const shots = [...d.shots];
      const [item] = shots.splice(idx, 1);
      shots.splice(next, 0, item!);
      return { ...d, shots };
    });
  }

  if (!doc) {
    return (
      <div className="flex h-full items-center justify-center p-10 text-sm" style={{ color: "var(--dim)" }}>
        {sceneQuery.isError ? "导演台场景加载失败，请关掉重开。" : "正在打开导演台…"}
      </div>
    );
  }
  const totalDuration = doc.shots.reduce((s, sh) => s + sh.duration, 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2" style={{ borderColor: "var(--border)" }}>
        <button type="button" className="btn btn-sm" onClick={onClose} aria-label="返回画布">← 画布</button>
        <input
          aria-label="场景名称" className="input" style={{ width: 190 }}
          value={doc.name}
          onChange={(e) => updateDoc((d) => ({ ...d, name: e.target.value }))}
        />
        <span className="mono text-xs" style={{ color: "var(--dim)" }}>{saveNote}</span>
        <div className="ml-auto flex flex-wrap gap-2">
          <button type="button" className="btn btn-sm" disabled={!doc.shots.length}
            onClick={() => onExportText(`分镜表 · ${doc.name}`, directorShotListText(doc))}>
            导出分镜表到节点
          </button>
          <button type="button" className="btn btn-sm" disabled={!doc.shots.length}
            onClick={() => onExportText(`提示词包 · ${doc.name}`, directorPromptPackText(doc))}>
            导出提示词包
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        {/* 舞台 + 时间轴 */}
        <div className="flex flex-none flex-col lg:min-h-0 lg:flex-1">
          <div
            ref={stageRef}
            className="director-stage h-[340px] flex-none lg:h-auto lg:min-h-[320px] lg:flex-1"
            role="application"
            aria-label="3D 舞台：拖动空地旋转视角，拖动人物道具机位移动位置，滚轮或双指缩放"
            onPointerDown={onStagePointerDown}
            onPointerMove={onStagePointerMove}
            onPointerUp={onStagePointerUp}
            onPointerCancel={onStagePointerUp}
            onWheel={(e) => {
              orbitRef.current.dist = Math.min(26, Math.max(4, orbitRef.current.dist + e.deltaY * 0.02));
            }}
          >
            <div className="mono pointer-events-none absolute left-3 top-3 z-10 rounded-lg px-2.5 py-1.5 text-xs"
              style={{ background: "rgba(0,0,0,.5)", color: "#f5b83d" }}>
              DIRECTOR · {doc.env.preset} · {doc.objects.length} 个对象
            </div>
            <div className="pointer-events-none absolute bottom-3 left-3 z-10 hidden rounded-lg px-2.5 py-1.5 text-xs sm:block"
              style={{ background: "rgba(0,0,0,.45)", color: "#ddd" }}>
              拖空地转视角 · 拖对象移位 · 滚轮缩放
            </div>
          </div>

          {/* 分镜时间轴 */}
          <div className="border-t px-3 py-2.5" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <strong className="text-sm">分镜时间轴</strong>
              <span className="mono text-xs" style={{ color: "var(--dim)" }}>
                {doc.shots.length} 镜 · 约 {totalDuration} 秒
              </span>
              <button type="button" className="btn btn-sm btn-primary ml-auto" onClick={captureShot} disabled={!previewCamera}>
                ＋ 用{previewCamera ? `「${previewCamera.name}」` : "机位"}拍一镜
              </button>
            </div>
            {doc.shots.length === 0 ? (
              <p className="text-sm" style={{ color: "var(--dim)" }}>
                还没有分镜。摆好人物和机位，选中机位看右侧预览，点「拍一镜」把当前机位画面收进时间轴。
              </p>
            ) : (
              <div className="flex flex-wrap gap-3">
                {doc.shots.map((sh, i) => (
                  <div key={sh.id} className="shot-card card overflow-hidden">
                    {sh.thumb
                      ? <img src={sh.thumb} alt={`${sh.name} 机位画面`} className="aspect-video w-full object-cover" />
                      : <div className="flex aspect-video items-center justify-center text-xs" style={{ color: "var(--dim)" }}>无画面</div>}
                    <div className="space-y-1.5 p-2">
                      <div className="mono text-xs" style={{ color: "var(--accent)" }}>
                        镜{String(i + 1).padStart(2, "0")} · {sh.cameraName} · {sh.focal}mm
                      </div>
                      <input aria-label={`镜${i + 1}名称`} className="input" style={{ padding: "4px 8px", fontSize: 13 }}
                        value={sh.name} onChange={(e) => patchShot(sh.id, { name: e.target.value })} />
                      <div className="flex gap-1.5">
                        <select aria-label={`镜${i + 1}运镜`} className="select" style={{ padding: "4px 6px", fontSize: 13 }}
                          value={sh.movement} onChange={(e) => patchShot(sh.id, { movement: e.target.value })}>
                          {MOVEMENTS.map((m) => <option key={m} value={m}>{m}</option>)}
                        </select>
                        <input aria-label={`镜${i + 1}时长秒`} type="number" min={1} max={60} className="input"
                          style={{ width: 64, padding: "4px 6px", fontSize: 13 }}
                          value={sh.duration}
                          onChange={(e) => patchShot(sh.id, { duration: Math.max(1, Number(e.target.value) || 1) })} />
                      </div>
                      <textarea aria-label={`镜${i + 1}说明`} className="textarea" rows={2}
                        style={{ padding: "5px 8px", fontSize: 13 }} placeholder="画面/台词说明"
                        value={sh.note} onChange={(e) => patchShot(sh.id, { note: e.target.value })} />
                      <div className="flex flex-wrap gap-1">
                        <button type="button" className="btn btn-sm" aria-label={`播放镜${i + 1}运镜预览`}
                          onClick={() => { playRef.current = { shot: sh, start: performance.now() }; setPlayingShot(sh); }}>
                          {playingShot?.id === sh.id ? "播放中" : "▶ 预览"}
                        </button>
                        <button type="button" className="btn btn-sm" aria-label={`镜${i + 1}前移`} onClick={() => moveShot(sh.id, -1)}>←</button>
                        <button type="button" className="btn btn-sm" aria-label={`镜${i + 1}后移`} onClick={() => moveShot(sh.id, 1)}>→</button>
                        <button type="button" className="btn btn-sm btn-danger ml-auto" aria-label={`删除镜${i + 1}`}
                          onClick={() => updateDoc((d) => ({ ...d, shots: d.shots.filter((s) => s.id !== sh.id) }))}>
                          删
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 右侧面板 */}
        <aside className="w-full shrink-0 border-t p-3 lg:w-[330px] lg:overflow-y-auto lg:border-l lg:border-t-0"
          style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
          {/* 机位预览 */}
          <div className="mb-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-sm font-semibold">机位预览</span>
              <span className="mono text-xs" style={{ color: "var(--teal)" }}>
                {previewCamera ? `${previewCamera.name} · ${previewCamera.focal}mm` : "无机位"}
              </span>
            </div>
            <canvas ref={previewRef} className="aspect-video w-full rounded-xl border"
              style={{ borderColor: "var(--border)", background: "#0c0d10" }}
              aria-label="当前机位看到的画面预览" />
          </div>

          {/* 添加对象 */}
          <div className="mb-3">
            <div className="label">往舞台上加</div>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className="btn btn-sm" onClick={() => addObject("character")}>＋人物</button>
              <button type="button" className="btn btn-sm" onClick={() => addObject("camera")}>＋机位</button>
              <button type="button" className="btn btn-sm" onClick={() => addObject("light")}>＋灯光</button>
              {PROP_KINDS.map((p) => (
                <button key={p.kind} type="button" className="btn btn-sm" onClick={() => addObject("prop", p.kind)}>
                  ＋{p.label}
                </button>
              ))}
            </div>
          </div>

          {/* 对象列表 */}
          <div className="mb-3">
            <div className="label">舞台对象（点选后拖动或用滑杆调整）</div>
            <div className="flex flex-wrap gap-1.5">
              {doc.objects.map((o) => (
                <button key={o.id} type="button"
                  className={`chip ${o.id === selectedId ? "on" : ""}`}
                  onClick={() => setSelectedId(o.id)}
                  aria-label={`选中${TYPE_LABEL[o.type]} ${o.name}`}>
                  {TYPE_LABEL[o.type]} · {o.name}
                </button>
              ))}
            </div>
          </div>

          {selected && (
            <div className="card mb-3 space-y-2.5 p-3">
              <div className="flex items-center gap-2">
                <span className="node-kind">{TYPE_LABEL[selected.type]}</span>
                <input aria-label="对象名称" className="input" style={{ padding: "5px 9px" }}
                  value={selected.name} onChange={(e) => patchObject(selected.id, { name: e.target.value })} />
                <input aria-label="对象颜色" type="color" value={selected.color}
                  style={{ width: 40, height: 36, padding: 2, border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)" }}
                  onChange={(e) => patchObject(selected.id, { color: e.target.value })} />
              </div>
              <Slider label={`左右位置 X ${selected.x.toFixed(1)}`} min={-9} max={9} step={0.1} value={selected.x}
                onChange={(v) => patchObject(selected.id, { x: v })} />
              <Slider label={`前后位置 Z ${selected.z.toFixed(1)}`} min={-9} max={9} step={0.1} value={selected.z}
                onChange={(v) => patchObject(selected.id, { z: v })} />
              <Slider label={`朝向 ${Math.round(selected.rotY)}°`} min={0} max={360} step={1} value={selected.rotY}
                onChange={(v) => patchObject(selected.id, { rotY: v })} />
              <Slider label={`大小 ${selected.scale.toFixed(2)}×`} min={0.4} max={2.4} step={0.05} value={selected.scale}
                onChange={(v) => patchObject(selected.id, { scale: v })} />
              {(selected.type === "camera" || selected.type === "light") && (
                <Slider label={`高度 ${selected.height.toFixed(1)}m`} min={0.3} max={5} step={0.1} value={selected.height}
                  onChange={(v) => patchObject(selected.id, { height: v })} />
              )}
              {selected.type === "camera" && (
                <Slider label={`焦段 ${selected.focal}mm`} min={14} max={135} step={1} value={selected.focal}
                  onChange={(v) => patchObject(selected.id, { focal: v })} />
              )}
              {selected.type === "light" && (
                <Slider label={`灯光强度 ${selected.intensity}`} min={0} max={60} step={1} value={selected.intensity}
                  onChange={(v) => patchObject(selected.id, { intensity: v })} />
              )}
              {selected.type === "character" && (
                <div>
                  <span className="label">姿势</span>
                  <div className="flex flex-wrap gap-1.5">
                    {POSES.map((p) => (
                      <button key={p.v} type="button" className={`chip ${selected.pose === p.v ? "on" : ""}`}
                        onClick={() => patchObject(selected.id, { pose: p.v })}>{p.label}</button>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex gap-2 pt-1">
                <button type="button" className="btn btn-sm" onClick={() => {
                  const copy: StageObject = { ...selected, id: uid(), name: `${selected.name} 副本`, x: selected.x + 0.8, z: selected.z + 0.8 };
                  updateDoc((d) => ({ ...d, objects: [...d.objects, copy] }));
                  setSelectedId(copy.id);
                }}>复制</button>
                <button type="button" className="btn btn-sm btn-danger ml-auto" onClick={() => {
                  updateDoc((d) => ({ ...d, objects: d.objects.filter((o) => o.id !== selected.id) }));
                  setSelectedId("");
                }}>删除对象</button>
              </div>
            </div>
          )}

          {/* 环境灯光 */}
          <div className="card space-y-2.5 p-3">
            <div className="text-sm font-semibold">环境与灯光</div>
            <div className="flex flex-wrap gap-1.5">
              {Object.keys(ENV_PRESETS).map((name) => (
                <button key={name} type="button" className={`chip ${doc.env.preset === name ? "on" : ""}`}
                  onClick={() => updateDoc((d) => ({ ...d, env: { ...ENV_PRESETS[name]! } }))}>
                  {name}
                </button>
              ))}
            </div>
            <Slider label={`环境光 ${doc.env.ambient.toFixed(2)}`} min={0} max={1.6} step={0.05} value={doc.env.ambient}
              onChange={(v) => updateDoc((d) => ({ ...d, env: { ...d.env, ambient: v } }))} />
            <Slider label={`主光源强度 ${doc.env.sun.toFixed(1)}`} min={0} max={3.5} step={0.1} value={doc.env.sun}
              onChange={(v) => updateDoc((d) => ({ ...d, env: { ...d.env, sun: v } }))} />
            <Slider label={`光源角度 ${Math.round(doc.env.sunAngle)}°`} min={0} max={360} step={1} value={doc.env.sunAngle}
              onChange={(v) => updateDoc((d) => ({ ...d, env: { ...d.env, sunAngle: v } }))} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" aria-label="雾气" checked={doc.env.fog}
                onChange={(e) => updateDoc((d) => ({ ...d, env: { ...d.env, fog: e.target.checked } }))} />
              雾气
            </label>
            <div className="flex gap-4">
              <label className="text-sm">背景色{" "}
                <input aria-label="背景色" type="color" value={doc.env.bg}
                  style={{ width: 38, height: 30, verticalAlign: "middle" }}
                  onChange={(e) => updateDoc((d) => ({ ...d, env: { ...d.env, bg: e.target.value } }))} />
              </label>
              <label className="text-sm">地面色{" "}
                <input aria-label="地面色" type="color" value={doc.env.ground}
                  style={{ width: 38, height: 30, verticalAlign: "middle" }}
                  onChange={(e) => updateDoc((d) => ({ ...d, env: { ...d.env, ground: e.target.value } }))} />
              </label>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

function Slider({ label, min, max, step, value, onChange }: {
  label: string; min: number; max: number; step: number; value: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block">
      <span className="label" style={{ marginBottom: 0 }}>{label}</span>
      <input type="range" className="range" aria-label={label}
        min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}
