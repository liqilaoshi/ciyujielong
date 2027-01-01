import { useEffect, useRef } from "react";
import * as THREE from "three";

export type SceneEvent = {
  seq: number;
  type: "idle" | "step" | "fall" | "drone" | "reveal" | "oppfall";
  destination?: string;
  ratio?: number;
};

interface Props {
  mySteps: number;
  oppSteps: number;
  stepsTarget: number;
  event: SceneEvent;
  /**
   * 胜者终点揭示：由“已获胜”状态持续驱动，而不是只靠比赛结束那一瞬间的事件。
   * 这样无论电脑失败、对方认输/失败，还是走满步数比分数获胜（甚至刷新后回到
   * 已结束的房间），美景都会出现；败者传 null，终点场景始终隐藏在浓雾后。
   */
  revealDestination?: string | null;
  /** 揭示比例 0–1：走满步数=1 完整揭示；提前结束/继续途中坠落按已走步数比例，雾未全散 */
  revealRatio?: number;
  /** 败者观看胜者继续挑战时，镜头跟随对方赛道（仍看不到美景） */
  followOpponent?: boolean;
  myColor?: string;
  oppColor?: string;
}

const REVEAL_FRAMING: Record<
  string,
  { distance: number; camY: number; lookY: number; scale: number; y: number; bg: number }
> = {
  greatwall: { distance: 22, camY: 5.6, lookY: 4.3, scale: 1.3, y: -0.5, bg: 0x2b5d7d },
  panda: { distance: 20, camY: 4.8, lookY: 2.5, scale: 1.24, y: -0.25, bg: 0x2f6b57 },
  shanghai: { distance: 29, camY: 8.4, lookY: 8.6, scale: 1.14, y: -0.35, bg: 0x141a3d },
};

const SLAB_GAP = 2.3;

function softDotTexture(): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  if (g) {
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, "rgba(255,255,255,1)");
    grad.addColorStop(0.4, "rgba(255,255,255,0.5)");
    grad.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
  }
  return new THREE.CanvasTexture(c);
}

function windowsTexture(base: string, lit: string): THREE.Texture {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 256;
  const g = c.getContext("2d");
  if (g) {
    g.fillStyle = base;
    g.fillRect(0, 0, 128, 256);
    for (let y = 8; y < 248; y += 14) {
      for (let x = 8; x < 120; x += 14) {
        if (Math.random() < 0.55) {
          g.fillStyle = Math.random() < 0.3 ? lit : "#fde68a";
          g.globalAlpha = 0.5 + Math.random() * 0.5;
          g.fillRect(x, y, 8, 9);
        }
      }
    }
    g.globalAlpha = 1;
  }
  return new THREE.CanvasTexture(c);
}

function buildGreatWall(): THREE.Group {
  const grp = new THREE.Group();
  const stone = new THREE.MeshStandardMaterial({ color: 0xb8a88f, roughness: 0.9 });
  const stoneDark = new THREE.MeshStandardMaterial({ color: 0x8a7a63, roughness: 0.95 });
  const green = new THREE.MeshStandardMaterial({ color: 0x3f7d4a, roughness: 1 });
  // 山脊
  for (let i = 0; i < 7; i++) {
    const m = new THREE.Mesh(new THREE.ConeGeometry(9 - Math.abs(i - 3), 7 + (i % 3) * 2, 7), green);
    m.position.set((i - 3) * 7, 1.5, -4 - Math.abs(i - 3) * 2);
    grp.add(m);
  }
  // 城墙蜿蜒
  for (let i = 0; i < 12; i++) {
    const x = (i - 5.5) * 2.4;
    const y = 5.2 + Math.sin(i * 0.8) * 1.1;
    const seg = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.5, 1.6), stone);
    seg.position.set(x, y, Math.cos(i * 0.8) * 1.6);
    seg.rotation.y = Math.cos(i * 0.8) * 0.35;
    grp.add(seg);
    for (let k = -1; k <= 1; k++) {
      const merlon = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.55, 0.3), stoneDark);
      merlon.position.set(x + k * 0.85, y + 1.0, Math.cos(i * 0.8) * 1.6 + 0.65);
      grp.add(merlon);
    }
  }
  // 烽火台
  for (const tx of [-7, 0, 7]) {
    const tower = new THREE.Mesh(new THREE.BoxGeometry(2.6, 3.4, 2.6), stoneDark);
    tower.position.set(tx, 7.2, Math.cos((tx / 2.4 + 5.5) * 0.8) * 1.6);
    grp.add(tower);
    const roof = new THREE.Mesh(new THREE.ConeGeometry(2.3, 1.2, 4), new THREE.MeshStandardMaterial({ color: 0x7c2d12, roughness: 0.8 }));
    roof.position.set(tx, 9.5, tower.position.z);
    roof.rotation.y = Math.PI / 4;
    grp.add(roof);
  }
  // 日出：太阳与光晕在城墙后方升起
  const sun = new THREE.Mesh(
    new THREE.SphereGeometry(2.3, 24, 18),
    new THREE.MeshBasicMaterial({ color: 0xffb347 }),
  );
  sun.position.set(10.5, 10.5, -10);
  grp.add(sun);
  const halo = new THREE.Mesh(
    new THREE.SphereGeometry(3.8, 24, 18),
    new THREE.MeshBasicMaterial({ color: 0xffcf87, transparent: true, opacity: 0.28 }),
  );
  halo.position.copy(sun.position);
  grp.add(halo);
  // 云海
  const cloudMat = new THREE.MeshStandardMaterial({ color: 0xf4f8ff, roughness: 1, transparent: true, opacity: 0.94 });
  for (let i = 0; i < 16; i++) {
    const cloud = new THREE.Mesh(new THREE.SphereGeometry(2.2 + Math.random() * 2.4, 12, 10), cloudMat);
    cloud.scale.y = 0.35;
    cloud.position.set((Math.random() - 0.5) * 34, 0.6 + Math.random() * 1.6, (Math.random() - 0.5) * 10);
    grp.add(cloud);
  }
  return grp;
}

function buildPandaPark(): THREE.Group {
  const grp = new THREE.Group();
  const ground = new THREE.Mesh(
    new THREE.CylinderGeometry(15, 17, 1.6, 28),
    new THREE.MeshStandardMaterial({ color: 0x3d7a44, roughness: 1 }),
  );
  ground.position.y = -0.8;
  grp.add(ground);
  const bambooMat = new THREE.MeshStandardMaterial({ color: 0x4caf50, roughness: 0.7 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x2e7d32, roughness: 0.9 });
  for (let i = 0; i < 42; i++) {
    const angle = Math.random() * Math.PI * 2;
    const radius = 6 + Math.random() * 8;
    const h = 5 + Math.random() * 5;
    const stalk = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.18, h, 7), bambooMat);
    stalk.position.set(Math.cos(angle) * radius, h / 2, Math.sin(angle) * radius - 2);
    stalk.rotation.z = (Math.random() - 0.5) * 0.12;
    grp.add(stalk);
    const leaves = new THREE.Mesh(new THREE.SphereGeometry(1 + Math.random(), 8, 7), leafMat);
    leaves.scale.y = 0.6;
    leaves.position.set(stalk.position.x, h + 0.4, stalk.position.z);
    grp.add(leaves);
  }
  const white = new THREE.MeshStandardMaterial({ color: 0xf5f5f4, roughness: 0.85 });
  const black = new THREE.MeshStandardMaterial({ color: 0x1c1917, roughness: 0.85 });
  const pandaAt = (x: number, z: number, s: number, rotY: number) => {
    const p = new THREE.Group();
    const body = new THREE.Mesh(new THREE.SphereGeometry(1.15, 18, 14), white);
    body.scale.y = 1.1;
    body.position.y = 1.15;
    p.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.82, 18, 14), white);
    head.position.y = 2.75;
    p.add(head);
    for (const sx of [-1, 1]) {
      const ear = new THREE.Mesh(new THREE.SphereGeometry(0.3, 10, 8), black);
      ear.position.set(sx * 0.58, 3.42, 0);
      p.add(ear);
      const eye = new THREE.Mesh(new THREE.SphereGeometry(0.17, 10, 8), black);
      eye.scale.set(1, 1.35, 0.55);
      eye.position.set(sx * 0.3, 2.85, 0.72);
      eye.rotation.z = sx * -0.4;
      p.add(eye);
      const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.26, 0.8, 4, 8), black);
      arm.position.set(sx * 1.15, 1.5, 0.25);
      arm.rotation.z = sx * 0.7;
      p.add(arm);
      const leg = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.6, 4, 8), black);
      leg.position.set(sx * 0.65, 0.35, 0.85);
      leg.rotation.x = Math.PI / 2.4;
      p.add(leg);
    }
    const nose = new THREE.Mesh(new THREE.SphereGeometry(0.13, 8, 8), black);
    nose.position.set(0, 2.62, 0.8);
    p.add(nose);
    p.position.set(x, 0, z);
    p.scale.setScalar(s);
    p.rotation.y = rotY;
    grp.add(p);
  };
  // 石板小路与红灯笼，营造乐园入口感
  const pathMat = new THREE.MeshStandardMaterial({ color: 0xd6c9a8, roughness: 0.95 });
  for (let i = 0; i < 5; i++) {
    const stone = new THREE.Mesh(new THREE.CylinderGeometry(1.15 - i * 0.1, 1.25 - i * 0.1, 0.16, 18), pathMat);
    stone.position.set(Math.sin(i * 0.7) * 0.7, 0.08, 7.5 - i * 1.55);
    grp.add(stone);
  }
  const lanternMat = new THREE.MeshStandardMaterial({ color: 0xdc2626, emissive: 0x991b1b, emissiveIntensity: 0.85, roughness: 0.5 });
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x57534e, roughness: 0.8 });
  for (const [lx, lz] of [[-3.4, 5.5], [3.4, 5.5], [-4.6, 1.5], [4.6, 1.5]] as const) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 3.4, 8), poleMat);
    pole.position.set(lx, 1.7, lz);
    grp.add(pole);
    const lantern = new THREE.Mesh(new THREE.SphereGeometry(0.55, 16, 12), lanternMat);
    lantern.scale.y = 0.82;
    lantern.position.set(lx, 3.55, lz);
    grp.add(lantern);
  }
  pandaAt(0, 1.5, 1.35, 0.15);
  pandaAt(-4.2, -1, 0.9, 0.6);
  pandaAt(4.4, -0.5, 0.8, -0.5);
  pandaAt(2.2, 3.6, 0.55, -0.2);
  return grp;
}

function buildShanghai(): THREE.Group {
  const grp = new THREE.Group();
  const ground = new THREE.Mesh(
    new THREE.CylinderGeometry(17, 19, 1.4, 28),
    new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.35, metalness: 0.4 }),
  );
  ground.position.y = -0.7;
  grp.add(ground);
  // 江面：建筑群前方一片深蓝水面，带彩色灯光倒影
  const river = new THREE.Mesh(
    new THREE.PlaneGeometry(38, 13),
    new THREE.MeshStandardMaterial({ color: 0x0b2a4a, roughness: 0.18, metalness: 0.55, emissive: 0x06263f, emissiveIntensity: 0.7 }),
  );
  river.rotation.x = -Math.PI / 2;
  river.position.set(0, 0.04, 10.5);
  grp.add(river);
  const reflectionColors = [0x22d3ee, 0xf472b6, 0xfbbf24, 0xa78bfa, 0x34d399];
  for (let i = 0; i < 34; i++) {
    const color = reflectionColors[i % reflectionColors.length] ?? 0x22d3ee;
    const strip = new THREE.Mesh(
      new THREE.BoxGeometry(0.16 + Math.random() * 0.22, 0.03, 1.1 + Math.random() * 2.4),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.55 + Math.random() * 0.35 }),
    );
    strip.position.set((Math.random() - 0.5) * 30, 0.09, 6 + Math.random() * 8.5);
    grp.add(strip);
  }
  const texA = windowsTexture("#1e293b", "#67e8f9");
  const texB = windowsTexture("#312e4b", "#f0abfc");
  for (let i = 0; i < 26; i++) {
    const angle = (i / 26) * Math.PI * 2 + Math.random() * 0.15;
    const radius = 8 + Math.random() * 7;
    const h = 4 + Math.random() * 10;
    const w = 1.6 + Math.random() * 1.8;
    const b = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, w),
      new THREE.MeshStandardMaterial({ map: i % 2 ? texA : texB, roughness: 0.6, emissive: 0x3a3a55, emissiveIntensity: 0.9 }),
    );
    b.position.set(Math.cos(angle) * radius, h / 2, Math.sin(angle) * radius - 3);
    grp.add(b);
  }
  // 东方明珠风格塔（风格化，非品牌复制）
  const towerGrp = new THREE.Group();
  const pillarMat = new THREE.MeshStandardMaterial({ color: 0x9f1239, roughness: 0.4, metalness: 0.3, emissive: 0x4c0519 });
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2;
    const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.42, 9, 10), pillarMat);
    pillar.position.set(Math.cos(a) * 1.7, 4.5, Math.sin(a) * 1.7);
    pillar.rotation.z = Math.cos(a) * 0.16;
    pillar.rotation.x = -Math.sin(a) * 0.16;
    towerGrp.add(pillar);
  }
  const sphereMat = new THREE.MeshStandardMaterial({ color: 0xe11d63, roughness: 0.25, metalness: 0.2, emissive: 0x881337 });
  const bigSphere = new THREE.Mesh(new THREE.SphereGeometry(2.1, 24, 18), sphereMat);
  bigSphere.position.y = 9.6;
  towerGrp.add(bigSphere);
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.8, 6.5, 12), pillarMat);
  shaft.position.y = 14;
  towerGrp.add(shaft);
  const smallSphere = new THREE.Mesh(new THREE.SphereGeometry(1.25, 20, 16), sphereMat);
  smallSphere.position.y = 17.6;
  towerGrp.add(smallSphere);
  const spire = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.22, 5, 8), new THREE.MeshStandardMaterial({ color: 0xfda4af, emissive: 0x9f1239 }));
  spire.position.y = 21;
  towerGrp.add(spire);
  towerGrp.position.set(0, 0, -2);
  grp.add(towerGrp);
  return grp;
}

export function Scene3D({ mySteps, oppSteps, stepsTarget, event, revealDestination = null, revealRatio = 1, followOpponent = false }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef({ mySteps, oppSteps, stepsTarget, followOpponent });
  stateRef.current = { mySteps, oppSteps, stepsTarget, followOpponent };
  const eventRef = useRef<SceneEvent>(event);
  const apiRef = useRef<{ trigger: (e: SceneEvent) => void; resetReveal: () => void } | null>(null);
  const revealedRef = useRef<string | null>(null);

  useEffect(() => {
    if (event.seq !== eventRef.current.seq) {
      eventRef.current = event;
      apiRef.current?.trigger(event);
    }
  }, [event]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    mount.appendChild(renderer.domElement);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x070b16);
    const fog = new THREE.FogExp2(0x0d1730, 0.034);
    scene.fog = fog;

    const camera = new THREE.PerspectiveCamera(62, 1, 0.1, 220);
    camera.position.set(0, 2.05, 4.6);

    const ambient = new THREE.AmbientLight(0xa8bce0, 1.25);
    scene.add(ambient);
    const moon = new THREE.DirectionalLight(0xcfe4ff, 2.1);
    moon.position.set(-8, 16, 6);
    moon.castShadow = true;
    moon.shadow.mapSize.set(1024, 1024);
    scene.add(moon);
    const rim = new THREE.DirectionalLight(0x22d3ee, 0.9);
    rim.position.set(6, 4, -12);
    scene.add(rim);
    const playerLight = new THREE.PointLight(0x67e8f9, 14, 13);
    playerLight.position.set(0, 2.6, 2);
    scene.add(playerLight);
    const warm = new THREE.PointLight(0xfb923c, 18, 26);
    warm.position.set(5, 3, -6);
    scene.add(warm);

    const target = stateRef.current.stepsTarget;
    const totalSlabs = target + 3;

    // 石板路（我的赛道 x=0 青色边，对手赛道 x=3.6 橙色边）
    const slabMat = new THREE.MeshStandardMaterial({ color: 0x55637f, roughness: 0.85, metalness: 0.08 });
    const slabMatAlt = new THREE.MeshStandardMaterial({ color: 0x45536e, roughness: 0.9, metalness: 0.08 });
    const slabMeshes: THREE.Mesh[] = [];
    const makeSlabs = (laneX: number, edgeColor: number) => {
      const slabs: THREE.Mesh[] = [];
      const edgeMat = new THREE.MeshStandardMaterial({ color: edgeColor, emissive: edgeColor, emissiveIntensity: 0.55, roughness: 0.4 });
      for (let i = 0; i < totalSlabs; i++) {
        const slab = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.28, 1.7), i % 2 ? slabMatAlt : slabMat);
        slab.position.set(laneX, 0, -i * SLAB_GAP);
        slab.receiveShadow = true;
        slab.castShadow = false;
        scene.add(slab);
        const edge = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.07, 1.78), edgeMat);
        edge.position.set(laneX, -0.16, -i * SLAB_GAP);
        scene.add(edge);
        slabs.push(slab);
        slabMeshes.push(slab, edge);
      }
      return slabs;
    };
    const mySlabs = makeSlabs(0, 0x22d3ee);
    const oppSlabs = makeSlabs(3.6, 0xfb923c);

    // 深渊与漂浮岩石、雾中微光粒子
    const abyss = new THREE.Mesh(
      new THREE.PlaneGeometry(300, 300),
      new THREE.MeshStandardMaterial({ color: 0x030612, roughness: 1 }),
    );
    abyss.rotation.x = -Math.PI / 2;
    abyss.position.y = -16;
    scene.add(abyss);
    const rockMat = new THREE.MeshStandardMaterial({ color: 0x27324a, roughness: 1, flatShading: true });
    const rocks: THREE.Mesh[] = [];
    for (let i = 0; i < 46; i++) {
      const rock = new THREE.Mesh(new THREE.DodecahedronGeometry(0.35 + Math.random() * 1.3, 0), rockMat);
      rock.position.set(
        (Math.random() - 0.5) * 36 + (Math.random() < 0.5 ? -7 : 8),
        -4 + Math.random() * 7,
        6 - Math.random() * (totalSlabs * SLAB_GAP + 26),
      );
      rock.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
      scene.add(rock);
      rocks.push(rock);
    }
    // 远山剪影
    const mtnMat = new THREE.MeshStandardMaterial({ color: 0x14203a, roughness: 1, flatShading: true });
    const mountains: THREE.Mesh[] = [];
    for (let i = 0; i < 9; i++) {
      const m = new THREE.Mesh(new THREE.ConeGeometry(10 + Math.random() * 9, 14 + Math.random() * 14, 6), mtnMat);
      m.position.set((i - 4) * 17 + (Math.random() - 0.5) * 6, 2, -70 - Math.random() * 26);
      scene.add(m);
      mountains.push(m);
    }
    const dotTex = softDotTexture();
    const pCount = 700;
    const pGeo = new THREE.BufferGeometry();
    const pPos = new Float32Array(pCount * 3);
    for (let i = 0; i < pCount; i++) {
      pPos[i * 3] = (Math.random() - 0.5) * 44;
      pPos[i * 3 + 1] = -5 + Math.random() * 15;
      pPos[i * 3 + 2] = 8 - Math.random() * (totalSlabs * SLAB_GAP + 40);
    }
    pGeo.setAttribute("position", new THREE.BufferAttribute(pPos, 3));
    const particles = new THREE.Points(
      pGeo,
      new THREE.PointsMaterial({ size: 0.22, map: dotTex, transparent: true, opacity: 0.65, color: 0xa5d8ff, depthWrite: false }),
    );
    scene.add(particles);
    // 星空
    const sCount = 500;
    const sGeo = new THREE.BufferGeometry();
    const sPos = new Float32Array(sCount * 3);
    for (let i = 0; i < sCount; i++) {
      sPos[i * 3] = (Math.random() - 0.5) * 220;
      sPos[i * 3 + 1] = 18 + Math.random() * 70;
      sPos[i * 3 + 2] = -40 - Math.random() * 110;
    }
    sGeo.setAttribute("position", new THREE.BufferAttribute(sPos, 3));
    scene.add(
      new THREE.Points(sGeo, new THREE.PointsMaterial({ size: 0.5, map: dotTex, transparent: true, opacity: 0.9, color: 0xffffff, depthWrite: false })),
    );
    const moonMesh = new THREE.Mesh(
      new THREE.SphereGeometry(4.2, 24, 18),
      new THREE.MeshBasicMaterial({ color: 0xf3ead2 }),
    );
    moonMesh.position.set(-26, 30, -95);
    scene.add(moonMesh);

    // 我的双腿（第一人称，只见腿与鞋）
    const legs = new THREE.Group();
    const pantsMat = new THREE.MeshStandardMaterial({ color: 0x33477a, roughness: 0.85 });
    const shoeMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.45 });
    const soleMat = new THREE.MeshStandardMaterial({ color: 0x22d3ee, emissive: 0x0e7490, emissiveIntensity: 0.7, roughness: 0.5 });
    const makeLeg = (side: number) => {
      const hip = new THREE.Group();
      hip.position.set(side * 0.23, 0.95, 0);
      const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.16, 0.34, 4, 10), pantsMat);
      thigh.position.y = -0.26;
      thigh.castShadow = true;
      hip.add(thigh);
      const knee = new THREE.Group();
      knee.position.y = -0.52;
      hip.add(knee);
      const shin = new THREE.Mesh(new THREE.CapsuleGeometry(0.12, 0.3, 4, 10), pantsMat);
      shin.position.y = -0.24;
      knee.add(shin);
      const shoe = new THREE.Group();
      shoe.position.set(0, -0.5, -0.16);
      const shoeBody = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.19, 0.62), shoeMat);
      shoeBody.castShadow = true;
      shoe.add(shoeBody);
      const sole = new THREE.Mesh(new THREE.BoxGeometry(0.29, 0.08, 0.66), soleMat);
      sole.position.y = -0.11;
      shoe.add(sole);
      knee.add(shoe);
      legs.add(hip);
      return { hip, knee };
    };
    const legL = makeLeg(-1);
    const legR = makeLeg(1);
    scene.add(legs);

    // 对手角色剪影（侧面平行赛道）
    const opp = new THREE.Group();
    const oppMat = new THREE.MeshStandardMaterial({ color: 0x7c2d12, roughness: 0.7, emissive: 0x431407, emissiveIntensity: 0.5 });
    const oppBody = new THREE.Mesh(new THREE.CapsuleGeometry(0.34, 0.75, 6, 12), oppMat);
    oppBody.position.y = 1.25;
    oppBody.castShadow = true;
    opp.add(oppBody);
    const oppHead = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), new THREE.MeshStandardMaterial({ color: 0xd6a17a, roughness: 0.7 }));
    oppHead.position.y = 2.15;
    opp.add(oppHead);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.33, 0.35, 0.18, 14), new THREE.MeshStandardMaterial({ color: 0xfb923c, roughness: 0.6 }));
    cap.position.y = 2.38;
    opp.add(cap);
    const oppLegs: THREE.Mesh[] = [];
    for (const sx of [-1, 1]) {
      const l = new THREE.Mesh(new THREE.CapsuleGeometry(0.13, 0.6, 4, 8), new THREE.MeshStandardMaterial({ color: 0x292524, roughness: 0.85 }));
      l.position.set(sx * 0.18, 0.45, 0);
      opp.add(l);
      oppLegs.push(l);
      const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.55, 4, 8), oppMat);
      arm.position.set(sx * 0.48, 1.3, 0);
      arm.rotation.z = sx * 0.25;
      opp.add(arm);
    }
    opp.position.set(3.6, 0.15, 0);
    scene.add(opp);

    // 无人机
    const drone = new THREE.Group();
    const droneMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.35, metalness: 0.75 });
    const droneBody = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.32, 0.9), droneMat);
    drone.add(droneBody);
    const eye = new THREE.Mesh(
      new THREE.SphereGeometry(0.17, 14, 12),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xdc2626, emissiveIntensity: 2.2 }),
    );
    eye.position.set(0, -0.08, -0.48);
    drone.add(eye);
    const rotors: THREE.Mesh[] = [];
    for (const [rx, rz] of [[-0.62, -0.62], [0.62, -0.62], [-0.62, 0.62], [0.62, 0.62]] as const) {
      const armMesh = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.08, 0.12), droneMat);
      armMesh.position.set(rx * 0.6, 0.1, rz * 0.6);
      armMesh.rotation.y = Math.atan2(rz, rx);
      drone.add(armMesh);
      const rotor = new THREE.Mesh(
        new THREE.CylinderGeometry(0.42, 0.42, 0.03, 18),
        new THREE.MeshStandardMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.45, roughness: 0.4 }),
      );
      rotor.position.set(rx, 0.24, rz);
      drone.add(rotor);
      rotors.push(rotor);
      const claw = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.85, 8), droneMat);
      claw.position.set(rx * 0.45, -0.55, rz * 0.45);
      claw.rotation.z = rx > 0 ? 0.35 : -0.35;
      drone.add(claw);
    }
    const droneLight = new THREE.PointLight(0xef4444, 0, 18);
    drone.add(droneLight);
    drone.visible = false;
    scene.add(drone);

    // 终点场景（胜者揭示前隐藏在浓雾后）
    const destinations: Record<string, THREE.Group> = {
      greatwall: buildGreatWall(),
      panda: buildPandaPark(),
      shanghai: buildShanghai(),
    };
    const destZ = -(target + 2) * SLAB_GAP - 13;
    for (const [id, grp] of Object.entries(destinations)) {
      const framing = REVEAL_FRAMING[id] ?? REVEAL_FRAMING["greatwall"];
      grp.position.set(1.8, framing?.y ?? 0, destZ);
      grp.scale.setScalar(framing?.scale ?? 1);
      grp.visible = false;
      scene.add(grp);
    }
    // 揭示时点亮终点场景的暖光（揭示前强度为 0，不会提前泄露美景）
    const revealSun = new THREE.DirectionalLight(0xfff2cc, 0);
    revealSun.position.set(-12, 20, destZ + 20);
    revealSun.target.position.set(1.8, 3, destZ);
    scene.add(revealSun);
    scene.add(revealSun.target);
    const revealGlow = new THREE.PointLight(0xffd98a, 0, 70);
    revealGlow.position.set(1.8, 8, destZ + 14);
    scene.add(revealGlow);
    const bgStart = new THREE.Color(0x070b16);
    const bgEnd = new THREE.Color(0x2b5d7d);
    const fogStart = new THREE.Color(0x0d1730);
    // 终点光门
    const gate = new THREE.Mesh(
      new THREE.TorusGeometry(2.4, 0.14, 12, 40),
      new THREE.MeshStandardMaterial({ color: 0xfbbf24, emissive: 0xf59e0b, emissiveIntensity: 1.6, roughness: 0.3 }),
    );
    gate.position.set(0, 2.4, -(target + 1) * SLAB_GAP);
    scene.add(gate);

    // 动画状态
    const anim = {
      myZ: 0,
      oppZ: 0,
      fallT: -1,
      droneT: -1,
      oppFallT: -1,
      revealT: -1,
      revealDest: "",
      revealRatio: 1,
      aspect: 1.6,
      shake: 0,
      walkPhase: 0,
    };
    apiRef.current = {
      trigger: (e: SceneEvent) => {
        if (e.type === "fall") {
          anim.fallT = 0;
          anim.shake = reduced ? 0.15 : 0.6;
          const slab = mySlabs[Math.min(stateRef.current.mySteps, mySlabs.length - 1)];
          if (slab) slab.rotation.z = 0.0;
        } else if (e.type === "drone") {
          anim.droneT = 0;
          drone.visible = true;
          droneLight.intensity = 26;
        } else if (e.type === "oppfall") {
          anim.oppFallT = 0;
        } else if (e.type === "reveal") {
          const dest = e.destination && destinations[e.destination] ? e.destination : "greatwall";
          anim.revealRatio = Math.max(0.15, Math.min(1, e.ratio ?? 1));
          // 同一终点重复触发不重启动画，只更新揭示比例；状态驱动下可能被多次调用
          if (anim.revealT >= 0 && anim.revealDest === dest) return;
          anim.revealT = 0;
          anim.revealDest = dest;
          for (const [id, grp] of Object.entries(destinations)) grp.visible = id === dest;
          bgEnd.set(REVEAL_FRAMING[dest]?.bg ?? 0x2b5d7d);
        } else if (e.type === "step") {
          anim.shake = Math.max(anim.shake, reduced ? 0 : 0.12);
        }
      },
      // 胜者选择继续走完时：收起美景预览，恢复浓雾石板路继续接龙
      resetReveal: () => {
        anim.revealT = -1;
        anim.revealDest = "";
        for (const grp of Object.values(destinations)) grp.visible = false;
        fog.density = 0.034;
        fog.color.copy(fogStart);
        scene.background = new THREE.Color(0x070b16);
        ambient.intensity = 1.25;
        revealSun.intensity = 0;
        revealGlow.intensity = 0;
        legs.visible = true;
        opp.visible = true;
        gate.visible = true;
        abyss.visible = true;
        for (const m of slabMeshes) m.visible = true;
        for (const m of rocks) m.visible = true;
        for (const m of mountains) m.visible = true;
      },
    };

    const resize = () => {
      const w = mount.clientWidth || 1;
      const h = mount.clientHeight || 1;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      anim.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(mount);

    let raf = 0;
    let last = performance.now();
    const clockStart = last;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      try {
        const dt = Math.min(0.05, (now - last) / 1000);
        last = now;
        const t = (now - clockStart) / 1000;
        const { mySteps: ms, oppSteps: os } = stateRef.current;

        const myTargetZ = -ms * SLAB_GAP;
        const oppTargetZ = -os * SLAB_GAP;
        const prevMyZ = anim.myZ;
        anim.myZ += (myTargetZ - anim.myZ) * Math.min(1, dt * 2.6);
        anim.oppZ += (oppTargetZ - anim.oppZ) * Math.min(1, dt * 2.6);
        const mySpeed = Math.abs(anim.myZ - prevMyZ) / Math.max(dt, 0.001);
        anim.walkPhase += dt * (2.2 + mySpeed * 3.2);
        const swing = Math.min(0.85, 0.16 + mySpeed * 0.35) * (reduced ? 0.4 : 1);
        legL.hip.rotation.x = Math.sin(anim.walkPhase) * swing;
        legR.hip.rotation.x = Math.sin(anim.walkPhase + Math.PI) * swing;
        legL.knee.rotation.x = Math.max(0, -Math.sin(anim.walkPhase - 0.7)) * swing * 1.1;
        legR.knee.rotation.x = Math.max(0, -Math.sin(anim.walkPhase + Math.PI - 0.7)) * swing * 1.1;
        legs.position.set(0, 0.12 + Math.abs(Math.sin(anim.walkPhase)) * 0.07, anim.myZ + 0.12);

        // 对手
        let oppY = 0.15 + Math.abs(Math.sin(t * 3.4)) * 0.06;
        if (anim.oppFallT >= 0) {
          anim.oppFallT += dt;
          const k = anim.oppFallT;
          oppY -= k * k * 7;
          opp.rotation.x = -k * 1.6;
          const slab = oppSlabs[Math.min(os, oppSlabs.length - 1)];
          if (slab) {
            slab.position.y = -k * k * 5;
            slab.rotation.z = k * 0.9;
          }
        }
        opp.position.set(3.6, oppY, anim.oppZ);
        const oppLegSwing = Math.sin(t * 5.2) * 0.4;
        if (oppLegs[0]) oppLegs[0].rotation.x = oppLegSwing;
        if (oppLegs[1]) oppLegs[1].rotation.x = -oppLegSwing;

        // 相机
        const followOpp = stateRef.current.followOpponent;
        const baseZ = followOpp ? anim.oppZ : anim.myZ;
        legs.visible = !followOpp;
        let camY = 1.88 + Math.sin(t * 1.4) * 0.05;
        let camZ = baseZ + 4.6;
        let camX = followOpp ? 4.15 : 0.55;
        let lookX = followOpp ? 3.6 : 0.33;
        let lookY = 0.72;
        let lookZ = baseZ - 9;
        if (anim.fallT >= 0) {
          anim.fallT += dt;
          const k = anim.fallT;
          const slab = mySlabs[Math.min(ms, mySlabs.length - 1)];
          if (slab) {
            slab.position.y = -k * k * 6;
            slab.rotation.x = k * 0.85;
            slab.rotation.z = k * 0.5;
          }
          if (k > 0.35) {
            const d = k - 0.35;
            camY -= d * d * 9;
            legs.position.y -= d * d * 9;
            lookY -= d * 4;
            fog.density = Math.min(0.14, 0.045 + d * 0.06);
          }
        }
        if (anim.droneT >= 0) {
          anim.droneT += dt;
          const k = anim.droneT;
          for (const r of rotors) r.rotation.y += dt * 42;
          if (k < 1.1) {
            // 无人机从雾中俯冲到头顶
            const p = k / 1.1;
            drone.position.set(
              THREE.MathUtils.lerp(6, 0, p),
              THREE.MathUtils.lerp(9, 3.6, p * p),
              anim.myZ + THREE.MathUtils.lerp(-14, 0.4, p),
            );
          } else {
            const lift = Math.min(1, (k - 1.1) / 1.8);
            drone.position.set(0, 3.6 + lift * 9, anim.myZ + 0.4 - lift * 7);
            camY += lift * lift * 8.4;
            camZ -= lift * 6.4;
            legs.position.y += lift * lift * 8.4;
            legs.position.z -= lift * 6.4;
            lookY += lift * 2;
          }
          drone.rotation.y = Math.sin(t * 2) * 0.14;
        }
        if (anim.revealT >= 0) {
          anim.revealT += dt;
          const framing = REVEAL_FRAMING[anim.revealDest] ?? REVEAL_FRAMING["greatwall"];
          const ratio = anim.revealRatio;
          const aspectScale = anim.aspect < 0.8 ? 1.55 : anim.aspect < 1.1 ? 1.3 : anim.aspect < 1.45 ? 1.12 : 1;
          const distance = THREE.MathUtils.lerp(36, framing?.distance ?? 22, ratio) * aspectScale;
          const p = Math.min(1, anim.revealT / 3.2);
          const ease = 1 - Math.pow(1 - p, 3);
          // 浓雾几乎完全散开，背景转亮，终点被暖光点亮
          fog.density = THREE.MathUtils.lerp(0.045, THREE.MathUtils.lerp(0.045, 0.0035, ratio), ease);
          fog.color.lerpColors(fogStart, bgEnd, ease * ratio);
          scene.background = new THREE.Color().lerpColors(bgStart, bgEnd, ease * ratio);
          ambient.intensity = THREE.MathUtils.lerp(1.25, 1.25 + 0.45 * ratio, ease);
          revealSun.intensity = ease * 2.6 * ratio;
          revealGlow.intensity = ease * 90 * ratio;
          // 镜头推进到终点正前方；推进完成后缓慢左右环绕，美景停留在全屏
          let finalX = 1.8;
          let finalY = THREE.MathUtils.lerp(3.2, framing?.camY ?? 5.2, ratio);
          let finalZ = destZ + distance;
          if (p >= 1 && !reduced && ratio >= 0.99) {
            const orbit = Math.sin((anim.revealT - 3.2) * 0.16) * 0.17;
            finalX = 1.8 + Math.sin(orbit) * distance;
            finalZ = destZ + Math.cos(orbit) * distance;
            finalY += Math.sin((anim.revealT - 3.2) * 0.11) * 0.4;
          }
          camY = THREE.MathUtils.lerp(camY, finalY, ease);
          camZ = THREE.MathUtils.lerp(camZ, finalZ, ease);
          camX = THREE.MathUtils.lerp(camX, finalX, ease);
          lookX = THREE.MathUtils.lerp(lookX, 1.8, ease);
          lookY = THREE.MathUtils.lerp(lookY, THREE.MathUtils.lerp(2.2, framing?.lookY ?? 3.4, ratio), ease);
          lookZ = THREE.MathUtils.lerp(lookZ, destZ, ease);
          gate.rotation.z += dt * 1.4;
          // 镜头靠近终点后，移开会挡住美景的赛道元素（先让对方坠落动画演完）
          if (p > 0.35) legs.visible = false;
          if (p > 0.5 && ratio >= 0.35) gate.visible = false;
          if (p > 0.5 && ratio >= 0.99) {
            opp.visible = false;
            gate.visible = false;
            abyss.visible = false;
            for (const m of slabMeshes) m.visible = false;
            for (const m of rocks) m.visible = false;
            for (const m of mountains) m.visible = false;
          }
        }
        anim.shake = Math.max(0, anim.shake - dt * 1.6);
        const shakeX = (Math.random() - 0.5) * anim.shake * 0.22;
        const shakeY = (Math.random() - 0.5) * anim.shake * 0.22;
        camera.position.set(camX + shakeX, camY + shakeY, camZ);
        camera.lookAt(lookX, lookY, lookZ);

        gate.rotation.z += dt * 0.35;
        const gatePulse = 1 + Math.sin(t * 2.4) * 0.045;
        gate.scale.setScalar(gatePulse);
        for (let i = 0; i < rocks.length; i++) {
          const rock = rocks[i];
          if (rock) {
            rock.position.y += Math.sin(t * 0.7 + i * 1.7) * dt * 0.14;
            rock.rotation.y += dt * 0.05;
          }
        }
        particles.rotation.y = Math.sin(t * 0.03) * 0.02;
        warm.position.z = anim.myZ - 6;
        playerLight.position.z = anim.myZ + 2.2;
        moon.position.z = anim.myZ + 6;
        renderer.render(scene, camera);
      } catch (err) {
        // 渲染异常不让页面黑屏崩溃
        console.error("Scene3D render error", err);
      }
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      apiRef.current = null;
      renderer.dispose();
      mount.removeChild(renderer.domElement);
      scene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          const m = obj.material as THREE.Material | THREE.Material[];
          if (Array.isArray(m)) m.forEach((x) => x.dispose());
          else m.dispose();
        }
      });
    };
    // 场景只在挂载时构建一次；步数通过 stateRef 读取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 胜者揭示由状态驱动：这个 effect 排在场景构建 effect 之后，挂载时 apiRef
  // 已就绪，所以刷新后直接回到已获胜的房间也能看到美景；败者 revealDestination
  // 为 null，终点场景永远不会显示。
  useEffect(() => {
    if (revealDestination) {
      const key = `${revealDestination}:${revealRatio.toFixed(2)}`;
      if (revealedRef.current !== key) {
        revealedRef.current = key;
        apiRef.current?.trigger({ seq: -1, type: "reveal", destination: revealDestination, ratio: revealRatio });
      }
    } else if (revealedRef.current !== null) {
      revealedRef.current = null;
      apiRef.current?.resetReveal();
    }
  }, [revealDestination, revealRatio]);

  return <div ref={mountRef} className="absolute inset-0" aria-hidden="true" />;
}
