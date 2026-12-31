import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const MODEL_URL = './public/models/c30rhinover.glb';
const HDR_PRESETS = {
  studio: './public/env/studio_small_09_4k.hdr',
  showroom: './public/env/car_showroom.hdr',
};

// --- Mock Vehicle State (swappable for ESP32 WebSocket / HA later) ---
const state = {
  tab: 'overview',
  locked: true,
  headlights: false,
  taillights: false,
  hazards: false,
  windowMode: 'closed', // 'closed' | 'vent' | 'open'
  climateTemp: 68,
  relockRemaining: 0,
  inspectMode: false,
  selectedMesh: null,
  autoRotate: false,
  studio: 'light',
};

// --- Renderer (cap DPR to 1.5 on mobile for smooth 60fps post-processing) ---
const getTargetDpr = () => Math.min(window.devicePixelRatio, window.innerWidth <= 768 ? 1.5 : 2);
const container = document.getElementById('viewport');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setClearColor(0x000000, 0);
renderer.setPixelRatio(getTargetDpr());
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false; // static scene/lights — update once after GLB loads
container.appendChild(renderer.domElement);

// --- One-time static 128x128 canvas film grain (zero SVG filter / blend mode cost) ---
(function initStaticGrain() {
  const el = document.getElementById('film-grain');
  if (!el) return;
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(128, 128);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const v = Math.floor(Math.random() * 255);
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  el.style.backgroundImage = `url(${c.toDataURL('image/png')})`;
})();

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xECECE8);

// --- High-Contrast Studio Reflection Rig (dark surround + crisp overhead & side strips) ---
function buildSoftboxEnvironment() {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x0b0d12);

  const addPanel = (w, h, color, intensity, pos, lookAt = [0, 0.6, 0]) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(color).multiplyScalar(intensity),
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(...pos);
    mesh.lookAt(...lookAt);
    envScene.add(mesh);
  };

  // Dark surround floor for crisp lower-panel contrast
  const floorPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(28, 28),
    new THREE.MeshBasicMaterial({ color: 0x090a0e })
  );
  floorPlane.rotation.x = -Math.PI / 2;
  floorPlane.position.y = -0.2;
  envScene.add(floorPlane);

  // Distinct bright overhead softbox strips
  addPanel(12, 1.8, 0xffffff, 5.5, [0, 6.2, 0], [0, 0, 0]);
  addPanel(10, 0.9, 0xfff8ef, 3.6, [3.0, 5.6, 0], [0, 0.5, 0]);
  addPanel(10, 0.9, 0xebf2ff, 3.4, [-3.0, 5.6, 0], [0, 0.5, 0]);

  // Crisp side rim-light strips (wraps automotive highlights along fenders, doors & skirts)
  addPanel(14, 0.75, 0xffffff, 4.6, [6.4, 1.35, 0], [0, 0.72, 0]);
  addPanel(14, 0.75, 0xe8f0ff, 4.2, [-6.4, 1.35, 0], [0, 0.72, 0]);

  // Front & rear key strips for grille, headlights & rear hatch
  addPanel(7.5, 1.4, 0xffffff, 2.8, [0, 2.1, 7.2], [0, 0.6, 0]);
  addPanel(7.5, 1.4, 0xeef3ff, 2.5, [0, 2.1, -7.2], [0, 0.6, 0]);

  return pmrem.fromScene(envScene, 0.012).texture;
}

const rgbeLoader = new RGBELoader();
const pmrem = new THREE.PMREMGenerator(renderer);
pmrem.compileEquirectangularShader();
const envCache = new Map();

function loadEnvironment(key) {
  if (envCache.has(key)) {
    scene.environment = envCache.get(key);
    return;
  }
  if (key === 'softbox') {
    const tex = buildSoftboxEnvironment();
    envCache.set(key, tex);
    scene.environment = tex;
    return;
  }
  if (key === 'room') {
    const tex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    envCache.set(key, tex);
    scene.environment = tex;
    return;
  }
  const url = HDR_PRESETS[key] || HDR_PRESETS.showroom;
  rgbeLoader.load(
    url,
    (hdrTex) => {
      hdrTex.mapping = THREE.EquirectangularReflectionMapping;
      const envTex = pmrem.fromEquirectangular(hdrTex).texture;
      envCache.set(key, envTex);
      scene.environment = envTex;
      hdrTex.dispose();
    },
    undefined,
    (err) => console.warn('Could not load HDR:', err)
  );
}

scene.environmentIntensity = 0.88;
scene.environmentRotation.y = 2.3;
loadEnvironment('studio');

// Remove flat ambient fill so bodywork keeps deep studio contrast
const ambientLight = new THREE.AmbientLight(0xffffff, 0.08);
scene.add(ambientLight);

// --- Camera Presets (permanent mobile portrait views + desktop defaults) ---
const isMobilePortrait = () => window.innerHeight > window.innerWidth && window.innerWidth <= 640;

const MOBILE_PORTRAIT_PRESETS = {
  hero: { pos: [-5.15, 3.25, 7.15], target: [0.34, 0.12, 0.99], focalLength: 68, fov: 28.85 },
  top: { pos: [1.166, 11.92, -1.307], target: [1.168, 0, -0.053], focalLength: 75, fov: 26.268 },
  // High-angle 3/4 view framed cleanly inside the upper ~46% card above the Controls sheet
  side: { pos: [-6.4, 3.85, 6.2], target: [0, -1.95, 0.05], focalLength: 38, fov: 49.0 },
};

const DESKTOP_PRESETS = {
  hero: { pos: [-4.55, 1.38, 4.95], target: [0, 0.56, 0], fov: 34 },
  front: { pos: [0, 1.02, 5.5], target: [0, 0.54, 0], fov: 34 },
  rear: { pos: [0, 1.1, -5.5], target: [0, 0.54, 0], fov: 34 },
  side: { pos: [5.9, 0.92, 0], target: [0, 0.54, 0], fov: 34 },
  top: { pos: [0.01, 7.2, 0.01], target: [0, 0.0, 0], fov: 34 },
};

function getPreset(name) {
  if (isMobilePortrait() && MOBILE_PORTRAIT_PRESETS[name]) {
    return MOBILE_PORTRAIT_PRESETS[name];
  }
  return DESKTOP_PRESETS[name] || DESKTOP_PRESETS.hero;
}

// --- Camera & Controls ---
const initialHero = getPreset('hero');
const camera = new THREE.PerspectiveCamera(
  initialHero.fov ?? 34,
  window.innerWidth / window.innerHeight,
  0.05,
  100
);
camera.filmGauge = 35;
if (typeof initialHero.focalLength === 'number') {
  camera.setFocalLength(initialHero.focalLength);
  camera.updateProjectionMatrix();
}
camera.position.set(...initialHero.pos);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 2.0;
controls.maxDistance = 12.0;
controls.minPolarAngle = 0.05;
controls.maxPolarAngle = Math.PI * 0.49;
controls.target.set(...initialHero.target);

// --- Clean High-Overhead Studio Softbox Key Light (soft grounded shadow) ---
const keyLight = new THREE.DirectionalLight(0xfffaf3, 1.15);
keyLight.position.set(1.8, 11.0, 2.2);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.radius = 6.5;
keyLight.shadow.camera.near = 2;
keyLight.shadow.camera.far = 22;
const d = 3.0;
keyLight.shadow.camera.left = -d;
keyLight.shadow.camera.right = d;
keyLight.shadow.camera.top = d;
keyLight.shadow.camera.bottom = -d;
keyLight.shadow.bias = -0.0003;
keyLight.shadow.normalBias = 0.02;
scene.add(keyLight);

// --- Seamless Shadow-Catcher Ground ---
const shadowCatcherMat = new THREE.ShadowMaterial({ opacity: 0.14 });
const shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), shadowCatcherMat);
shadowCatcher.rotation.x = -Math.PI / 2;
shadowCatcher.receiveShadow = true;
scene.add(shadowCatcher);

function applyStudioTheme(theme) {
  const isDark = theme === 'dark';
  state.studio = theme;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (isDark) {
    scene.background.setHex(0x0e1117);
    shadowCatcherMat.opacity = 0.36;
    keyLight.intensity = 1.1;
    renderer.toneMappingExposure = 0.98;
    if (metaTheme) metaTheme.setAttribute('content', '#0e1117');
  } else {
    scene.background.setHex(0xECECE8);
    shadowCatcherMat.opacity = 0.13;
    keyLight.intensity = 1.15;
    renderer.toneMappingExposure = 1.08;
    if (metaTheme) {
      metaTheme.setAttribute('content', state.tab === 'controls' ? '#000000' : '#ECECE8');
    }
  }
}

applyStudioTheme('light');

// Realistic shaped multi-layer automotive contact shadow (chassis AO + 4 tire patches)
function makeContactShadow(width, length) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 1024;
  const ctx = c.getContext('2d');

  // Helper to draw a soft blurred ellipse
  const softEllipse = (cx, cy, rx, ry, innerAlpha, midAlpha = 0, blurPx = 0) => {
    ctx.save();
    if (blurPx > 0) ctx.filter = `blur(${blurPx}px)`;
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    const g = ctx.createRadialGradient(0, 0, 0.08, 0, 0, 1.0);
    g.addColorStop(0.0, `rgba(14,16,22,${innerAlpha})`);
    g.addColorStop(0.58, `rgba(14,16,22,${midAlpha})`);
    g.addColorStop(1.0, 'rgba(14,16,22,0.0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 1.0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  };

  // Layer 1: Smooth wide studio shadow falloff melting seamlessly into the white floor
  softEllipse(256, 512, 198, 430, 0.2, 0.04, 32);

  // Layer 2: Softened underbody shadow under rocker panels & chassis
  ctx.save();
  ctx.filter = 'blur(30px)';
  ctx.fillStyle = 'rgba(10,12,16,0.56)';
  ctx.beginPath();
  ctx.roundRect(108, 128, 296, 768, 118);
  ctx.fill();
  ctx.restore();

  // Layer 3: Deep core shadow directly underneath floorpan
  ctx.save();
  ctx.filter = 'blur(18px)';
  ctx.fillStyle = 'rgba(8,9,12,0.58)';
  ctx.beginPath();
  ctx.roundRect(142, 186, 228, 652, 86);
  ctx.fill();
  ctx.restore();

  // Layer 4: 4 dark tight tire contact patches (darkest right where rubber meets floor)
  const tires = [
    [118, 232],
    [394, 232],
    [118, 782],
    [394, 782],
  ];
  tires.forEach(([tx, ty]) => {
    softEllipse(tx, ty, 52, 82, 0.68, 0.18, 7);
    softEllipse(tx, ty, 30, 52, 0.96, 0.42, 2);
  });

  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width * 1.3, length * 1.12),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.96 })
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.002;
  return mesh;
}

// --- Real Original Tire Tread Bump Texture from the C30 Model Package ---
const texLoader = new THREE.TextureLoader();
const realTreadBump = texLoader.load('./public/textures/tyre_tread_bump.jpg');
realTreadBump.wrapS = realTreadBump.wrapT = THREE.RepeatWrapping;
realTreadBump.anisotropy = 8;
realTreadBump.flipY = false; // glTF UV convention

// Also use as a subtle darkened albedo groove mask so tread channels read deep black
const realTreadMap = texLoader.load('./public/textures/tyre_tread_bump.jpg');
realTreadMap.colorSpace = THREE.SRGBColorSpace;
realTreadMap.wrapS = realTreadMap.wrapT = THREE.RepeatWrapping;
realTreadMap.anisotropy = 8;
realTreadMap.flipY = false;

// --- Real-Time Post-Processing with MSAA (4x) + GTAO + Half-Res Bloom + SMAA ---
const dpr = getTargetDpr();
const msaaTarget = new THREE.WebGLRenderTarget(
  window.innerWidth * dpr,
  window.innerHeight * dpr,
  {
    type: THREE.HalfFloatType,
    samples: 4,
  }
);
const composer = new EffectComposer(renderer, msaaTarget);
composer.setPixelRatio(dpr);
composer.setSize(window.innerWidth, window.innerHeight);

const renderPass = new RenderPass(scene, camera);
composer.addPass(renderPass);

const gtaoPass = new GTAOPass(scene, camera, window.innerWidth, window.innerHeight);
gtaoPass.output = GTAOPass.OUTPUT.Default;
gtaoPass.updateGtaoMaterial({
  radius: 0.28,
  distanceExponent: 1.4,
  thickness: 0.8,
  scale: 1.0,
  samples: 12,
  distanceFallOff: 0.85,
  screenSpaceRadius: false,
});
gtaoPass.blendIntensity = 0.55;
composer.addPass(gtaoPass);

// Selective HDR Bloom: high threshold (2.35) so ONLY active HDR car lights glow
// (white studio backdrop, roof, mirrors & fender clearcoat stay crisp & un-bloomed)
const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(Math.floor(window.innerWidth * 0.5), Math.floor(window.innerHeight * 0.5)),
  0.28, // strength
  0.35, // radius
  2.35  // threshold
);
composer.addPass(bloomPass);

const smaaPass = new SMAAPass(window.innerWidth * dpr, window.innerHeight * dpr);
composer.addPass(smaaPass);

const outputPass = new OutputPass();
composer.addPass(outputPass);

function createSidewallTexture() {
  const s = 1024;
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const ctx = c.getContext('2d');
  const cx = s / 2;
  const cy = s / 2;

  ctx.fillStyle = '#1b1d21';
  ctx.fillRect(0, 0, s, s);

  // Subtle radial vulcanized rubber rings
  const ringRadii = [345, 368, 418, 452, 470];
  ringRadii.forEach((r, idx) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = idx % 2 === 0 ? 'rgba(255,255,255,0.055)' : 'rgba(0,0,0,0.45)';
    ctx.lineWidth = idx === 2 ? 4 : 2.5;
    ctx.stroke();
  });

  // Molded shoulder tread notches around outer perimeter
  ctx.save();
  ctx.translate(cx, cy);
  for (let i = 0; i < 64; i++) {
    ctx.rotate((Math.PI * 2) / 64);
    ctx.fillStyle = 'rgba(0,0,0,0.38)';
    ctx.fillRect(-3, -492, 6, 30);
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(-1.5, -492, 3, 28);
  }
  ctx.restore();

  // Faint raised molded sidewall text arcs
  const drawArcText = (text, radius, startAngle, color) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.font = 'bold 26px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const step = 0.085;
    let a = startAngle - ((text.length - 1) * step) / 2;
    for (const ch of text) {
      ctx.save();
      ctx.rotate(a);
      ctx.translate(0, -radius);
      ctx.fillText(ch, 0, 0);
      ctx.restore();
      a += step;
    }
    ctx.restore();
  };
  drawArcText('SPORT CONTACT', 392, 0, 'rgba(255,255,255,0.09)');
  drawArcText('215/45 R18', 392, Math.PI, 'rgba(255,255,255,0.09)');

  // Fine rubber grain
  for (let i = 0; i < 9000; i++) {
    const v = 22 + Math.floor(Math.random() * 14);
    ctx.fillStyle = `rgba(${v},${v},${v + 2},0.18)`;
    ctx.fillRect(Math.random() * s, Math.random() * s, 2, 2);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

const sidewallTex = createSidewallTexture();

// --- Crisp Automotive PBR Materials (Volvo 612 Passion Red R-Design) ---
const mats = {
  paint: new THREE.MeshPhysicalMaterial({
    name: 'passion_red_paint',
    color: 0x9b1814, // Deep Volvo 612 Passion Red under ACESFilmic
    metalness: 0.3,
    roughness: 0.35,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    envMapIntensity: 1.02,
  }),
  bodySilver: new THREE.MeshStandardMaterial({
    name: 'body_silver_accent',
    color: 0xcfd4d8,
    metalness: 0.85,
    roughness: 0.25,
    envMapIntensity: 1.1,
  }),
  silver: new THREE.MeshPhysicalMaterial({
    name: 'r_design_silver',
    color: 0xdce0e6, // Brushed satin silver mirrors / accents
    metalness: 0.9,
    roughness: 0.15,
    clearcoat: 0.45,
    clearcoatRoughness: 0.1,
    envMapIntensity: 1.5,
  }),
  chrome: new THREE.MeshStandardMaterial({
    name: 'chrome',
    color: 0xf4f6f9,
    metalness: 0.9,
    roughness: 0.15,
    envMapIntensity: 1.5,
  }),
  darkTrim: new THREE.MeshStandardMaterial({
    name: 'wheel_gunmetal_alloy',
    color: 0x2b2f36,
    metalness: 0.85,
    roughness: 0.25,
    envMapIntensity: 1.2,
  }),
  glossBlack: new THREE.MeshStandardMaterial({
    name: 'satin_black_trim',
    color: 0x181818,
    metalness: 0.05,
    roughness: 0.5,
    envMapIntensity: 0.45,
  }),
  wheelSilver: new THREE.MeshPhysicalMaterial({
    name: 'wheel_machined_silver',
    color: 0x9aa0aa,
    metalness: 0.85,
    roughness: 0.25,
    envMapIntensity: 1.2,
  }),
  rimFaceOffset: new THREE.MeshPhysicalMaterial({
    name: 'rim_face_silver',
    color: 0xc8cdd6,
    metalness: 0.85,
    roughness: 0.25,
    envMapIntensity: 1.2,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  }),
  interiorCharcoal: new THREE.MeshStandardMaterial({
    name: 'interior_matte_charcoal',
    color: 0x141414,
    metalness: 0.0,
    roughness: 0.9,
    envMapIntensity: 0.15,
    side: THREE.DoubleSide,
  }),
  bodyInnerBackside: new THREE.MeshStandardMaterial({
    name: 'cabin_inner_backside',
    color: 0x121316,
    metalness: 0.0,
    roughness: 0.92,
    envMapIntensity: 0.1,
    side: THREE.BackSide,
  }),
  rubber: new THREE.MeshStandardMaterial({
    name: 'rubber',
    color: 0x141414,
    metalness: 0.0,
    roughness: 0.9,
    envMapIntensity: 0.15,
    side: THREE.DoubleSide,
  }),
  tireTread: new THREE.MeshStandardMaterial({
    name: 'tire_tread',
    map: realTreadMap,
    color: 0x1a1a1a,
    bumpMap: realTreadBump,
    bumpScale: 0.14,
    metalness: 0.0,
    roughness: 0.85,
    envMapIntensity: 0.25,
  }),
  tireSidewall: new THREE.MeshStandardMaterial({
    name: 'tire_sidewall',
    map: sidewallTex,
    bumpMap: sidewallTex,
    bumpScale: 0.018,
    color: 0x1a1a1a,
    metalness: 0.0,
    roughness: 0.85,
    envMapIntensity: 0.25,
  }),
  glass: new THREE.MeshPhysicalMaterial({
    name: 'auto_glass',
    color: 0x111418,
    metalness: 0.1,
    roughness: 0.0,
    ior: 1.5,
    reflectivity: 1.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.0,
    transparent: true,
    opacity: 0.7,
    envMapIntensity: 0.9,
  }),
  darkGlass: new THREE.MeshPhysicalMaterial({
    name: 'dark_glass',
    color: 0x111418,
    metalness: 0.1,
    roughness: 0.0,
    ior: 1.5,
    reflectivity: 1.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.0,
    transparent: true,
    opacity: 0.82,
    envMapIntensity: 0.9,
  }),
  plateFiller: new THREE.MeshStandardMaterial({
    name: 'plate_filler',
    color: 0x181818,
    metalness: 0.1,
    roughness: 0.7,
    envMapIntensity: 0.3,
  }),
  brakeRotor: new THREE.MeshStandardMaterial({
    name: 'brake_rotor',
    color: 0xb8bcc0,
    metalness: 0.9,
    roughness: 0.35,
    envMapIntensity: 1.1,
  }),
  brakeCaliper: new THREE.MeshStandardMaterial({
    name: 'brake_caliper',
    color: 0x2c3038,
    metalness: 0.55,
    roughness: 0.42,
    envMapIntensity: 0.7,
  }),
  // Tailight shader uniforms for vertical height mask (lower ~42% glows, upper C-pillar stays unlit)
  redGlass: new THREE.MeshPhysicalMaterial({
    name: 'taillight_glass',
    color: 0x6a0008, // Deep glossy opaque ruby-red polycarbonate (no hollow interior bleed)
    metalness: 0.1,
    roughness: 0.05,
    transparent: false,
    opacity: 1.0,
    side: THREE.FrontSide,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    ior: 1.54,
    reflectivity: 1.0,
    envMapIntensity: 1.1,
  }),
  redReflector: new THREE.MeshPhysicalMaterial({
    name: 'bumper_reflector_unlit',
    color: 0x6a0008, // Bumper reflectors stay permanently unlit & solid
    metalness: 0.1,
    roughness: 0.05,
    transparent: false,
    opacity: 1.0,
    side: THREE.FrontSide,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    ior: 1.54,
    reflectivity: 1.0,
    envMapIntensity: 1.1,
  }),
  redEmitter: new THREE.MeshStandardMaterial({
    name: 'taillight_unlit_housing',
    color: 0x3b0004,
    roughness: 0.22,
    metalness: 0.15,
    side: THREE.FrontSide,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0,
  }),
  tailBlocker: new THREE.MeshStandardMaterial({
    name: 'taillight_backside_liner',
    color: 0x0e0e0e,
    roughness: 1.0,
    metalness: 0.0,
    envMapIntensity: 0.0,
    side: THREE.BackSide,
  }),
  orangeEmitter: new THREE.MeshStandardMaterial({
    name: 'amber_emitter',
    color: 0xc26200,
    roughness: 0.2,
    emissive: new THREE.Color(0xff6a00),
    emissiveIntensity: 0.0,
    toneMapped: false,
  }),
  headlightCore: new THREE.MeshStandardMaterial({
    name: 'headlight_core_hdr',
    color: 0xeef6ff,
    roughness: 0.1,
    emissive: new THREE.Color(0xfff5e4),
    emissiveIntensity: 0.0,
    toneMapped: false,
  }),
};

// Track dynamic groups/meshes
let carRoot = null;
const body2Meshes = [];
const mat130Meshes = [];
const windowMeshes = [];
const windowBaseY = new Map();
const headlightBeams = [];
const taillightGlows = [];
const clickableMeshes = [];

function normalizeName(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Explicit per-mesh overrides identified using Inspect mode
function getExplicitMeshOverride(mesh) {
  const keys = [normalizeName(mesh.name), normalizeName(mesh.parent?.name)];
  if (keys.some((k) => k === 'body22' || k === 'body221' || k === 'body13' || k === 'body131')) {
    return mats.bodySilver;
  }
  // Lower rear bumper reflectors stay permanently unlit
  if (keys.some((k) => k === 'rglass104' || k === 'rglass02')) {
    return mats.redReflector;
  }
  // Side-mirror turn-signal repeater strips (right: glass12/gum05, left: glass16/gum366)
  if (keys.some((k) => k === 'glass12' || k === 'glass16' || k === 'gum05' || k === 'gum366')) {
    return mats.orangeEmitter;
  }
  // Force untextured interior shell/seats/trunk meshes to matte dark charcoal (DoubleSide)
  if (keys.some((k) => k === 'int' || k === 'int1')) {
    return mats.interiorCharcoal;
  }
  if (keys.some((k) => k === 'blackm01' || k === 'gum6')) {
    return mats.paint;
  }
  if (keys.some((k) => k === 'mesh0651' || k === '0651')) return mats.paint;
  if (keys.some((k) => k === 'mesh0231' || k === '0231')) return mats.silver;
  if (keys.some((k) => k === 'mesh0681' || k === '0681')) return mats.silver;
  return null;
}

// Generate seamless cylindrical UVs when a tire mesh was exported without TEXCOORD_0 (e.g. Rhino)
function ensureTireTreadUVs(mesh) {
  const geo = mesh.geometry;
  if (!geo || geo.attributes.uv) return;

  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  bb.getSize(size);
  bb.getCenter(center);

  // Smallest bbox dimension is the wheel axle (width) axis
  const axes = [
    { key: 'x', size: size.x },
    { key: 'y', size: size.y },
    { key: 'z', size: size.z },
  ].sort((a, b) => a.size - b.size);
  const wAxis = axes[0].key;
  const rAxis1 = axes[1].key;
  const rAxis2 = axes[2].key;
  const wMin = bb.min[wAxis];
  const wSpan = axes[0].size || 1;

  const pos = geo.attributes.position;
  const uvs = new Float32Array(pos.count * 2);
  const tmp = new THREE.Vector3();
  const repeatsAround = 6.0;

  for (let i = 0; i < pos.count; i++) {
    tmp.fromBufferAttribute(pos, i);
    const u = (tmp[wAxis] - wMin) / wSpan;
    const angle = Math.atan2(tmp[rAxis2] - center[rAxis2], tmp[rAxis1] - center[rAxis1]);
    const v = ((angle / (Math.PI * 2)) + 0.5) * repeatsAround;
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

function ensureTireSidewallUVs(mesh) {
  const geo = mesh.geometry;
  if (!geo || geo.attributes.uv) return;

  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  bb.getSize(size);
  bb.getCenter(center);

  // Smallest bbox dimension is the wheel axle (width) axis
  const axes = [
    { key: 'x', size: size.x },
    { key: 'y', size: size.y },
    { key: 'z', size: size.z },
  ].sort((a, b) => a.size - b.size);
  const rAxis1 = axes[1].key;
  const rAxis2 = axes[2].key;
  const maxR = Math.max(axes[1].size, axes[2].size) * 0.5 || 1;

  const pos = geo.attributes.position;
  const uvs = new Float32Array(pos.count * 2);
  const tmp = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    tmp.fromBufferAttribute(pos, i);
    uvs[i * 2] = 0.5 + ((tmp[rAxis1] - center[rAxis1]) / (maxR * 2));
    uvs[i * 2 + 1] = 0.5 + ((tmp[rAxis2] - center[rAxis2]) / (maxR * 2));
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
}

function classifyMaterial(matName, mesh) {
  const explicit = getExplicitMeshOverride(mesh);
  if (explicit) return explicit;

  const n = (matName || '').toLowerCase().trim();
  const obj = (mesh.name || '').toLowerCase();

  // Replace muddy low-res license plate texture with clean matte-black filler plate
  if (n === 'plate') return mats.plateFiller;
  // Preserve original embedded textures on badges & interior
  if (n === 'logo' || n === 'dash' || n === 'door' || n === 'stwheel') {
    return null;
  }

  if (n === 'body') return mats.paint;
  if (n === 'body2') {
    body2Meshes.push(mesh);
    if (obj.startsWith('line')) {
      mesh.receiveShadow = false;
      return mats.rimFaceOffset;
    }
    return mats.silver;
  }
  if (n === '22 - default') return mats.darkTrim;
  if (n === 'material #130') {
    mat130Meshes.push(mesh);
    return mats.paint;
  }
  if (n === 'chrome') return mats.chrome;
  if (n === 'black') return mats.glossBlack;
  if (n === 'black m') return mats.darkTrim;
  if (n === 'tyre t') {
    ensureTireTreadUVs(mesh);
    return mats.tireTread;
  }
  if (n === 'tyre c') {
    ensureTireSidewallUVs(mesh);
    return mats.tireSidewall;
  }
  if (n === 'gum' || n === 'gum1') return mats.rubber;
  if (n === 'glass') {
    if (obj.includes('glass')) windowMeshes.push(mesh);
    return mats.glass;
  }
  if (n === 'd glass') return mats.darkGlass;
  if (n === 'r glass') return mats.redGlass;
  if (n === 'red l') return mats.redEmitter;
  if (n === 'orange') return mats.orangeEmitter;
  return mats.darkTrim;
}

// Tight vertical-band + rear-facing-normal mask on main taillight lens (r_glass01 / r_glass03)
// Keeps bumper reflectors, upper C-pillar strip, and wrap-around side plastic unlit
const tailMaskUniforms = {
  uTailMinY: { value: 0.65 },
  uTailMaxY: { value: 1.25 },
  uTailEmissiveColor: { value: new THREE.Color(1.0, 0.0, 0.02) },
  uTailEmissiveIntensity: { value: 0.0 },
};

mats.redGlass.onBeforeCompile = (shader) => {
  shader.uniforms.uTailMinY = tailMaskUniforms.uTailMinY;
  shader.uniforms.uTailMaxY = tailMaskUniforms.uTailMaxY;
  shader.uniforms.uTailEmissiveColor = tailMaskUniforms.uTailEmissiveColor;
  shader.uniforms.uTailEmissiveIntensity = tailMaskUniforms.uTailEmissiveIntensity;

  shader.vertexShader = shader.vertexShader
    .replace(
      '#include <common>',
      `#include <common>
      varying vec3 vTailWorldPos;
      varying vec3 vTailWorldNormal;`
    )
    .replace(
      '#include <worldpos_vertex>',
      `#include <worldpos_vertex>
      vTailWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
      vTailWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
    );

  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <common>',
      `#include <common>
      uniform float uTailMinY;
      uniform float uTailMaxY;
      uniform vec3 uTailEmissiveColor;
      uniform float uTailEmissiveIntensity;
      varying vec3 vTailWorldPos;
      varying vec3 vTailWorldNormal;`
    )
    .replace(
      '#include <opaque_fragment>',
      `#include <opaque_fragment>
      float tailH = clamp((vTailWorldPos.y - uTailMinY) / max(0.0001, (uTailMaxY - uTailMinY)), 0.0, 1.0);
      // Tight vertical band: bottom cutoff excludes bumper edge, upper cutoff stops before C-pillar
      float lowMask = smoothstep(0.02, 0.08, tailH);
      float highMask = 1.0 - smoothstep(0.24, 0.36, tailH);
      // Rear-facing normal mask: car rear faces -Z, so wrap-around side plastic stays unlit
      float rearFacingDot = dot(normalize(vTailWorldNormal), vec3(0.0, 0.0, -1.0));
      float rearMask = smoothstep(0.35, 0.65, rearFacingDot);
      float tailMask = lowMask * highMask * rearMask;
      gl_FragColor.rgb += uTailEmissiveColor * (uTailEmissiveIntensity * tailMask);`
    );
};

const beamCones = [];
const beamConeMeshes = [];
const headlightCores = [];
const headlightSpills = [];
const taillightSpills = [];

// --- Static Ghosted Minimal Roadway Plane ---
function createGhostedRoad() {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 512, 512);

  // Richer matte asphalt road surface band
  ctx.fillStyle = 'rgba(17, 19, 24, 0.24)';
  ctx.fillRect(108, 0, 296, 512);

  // Crisp edge lines
  ctx.fillStyle = 'rgba(17, 19, 24, 0.28)';
  ctx.fillRect(104, 0, 5, 512);
  ctx.fillRect(403, 0, 5, 512);

  // Dashed center divider line
  ctx.fillStyle = 'rgba(17, 19, 24, 0.36)';
  ctx.fillRect(253, 36, 6, 130);
  ctx.fillRect(253, 292, 6, 130);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 3.2);
  tex.anisotropy = 4;

  // Alpha gradient mask so road fades smoothly into warm-stone backdrop at ends/sides
  const m = document.createElement('canvas');
  m.width = 128;
  m.height = 256;
  const mctx = m.getContext('2d');
  const gy = mctx.createLinearGradient(0, 0, 0, 256);
  gy.addColorStop(0.0, '#000000');
  gy.addColorStop(0.2, '#ffffff');
  gy.addColorStop(0.8, '#ffffff');
  gy.addColorStop(1.0, '#000000');
  mctx.fillStyle = gy;
  mctx.fillRect(0, 0, 128, 256);
  const alphaTex = new THREE.CanvasTexture(m);

  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    alphaMap: alphaTex,
    transparent: true,
    opacity: 1.0,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(5.2, 22), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.001;
  mesh.visible = true;
  mesh.raycast = () => {};
  scene.add(mesh);
  return { mesh, mat, tex };
}

createGhostedRoad();

function createBeamConeMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0xfff5e4) },
      uOpacity: { value: 0.0 },
    },
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        vUv = uv;
        vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
        vNormalView = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPos.xyz);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying vec3 vNormalView;
      varying vec3 vViewDir;
      void main() {
        // Soft fade along length & grazing edges so there are no hard cone edges
        float lenFade = pow(clamp(vUv.y, 0.0, 1.0), 2.4);
        float edge = pow(abs(dot(normalize(vNormalView), normalize(vViewDir))), 2.2);
        float alpha = lenFade * edge * uOpacity;
        gl_FragColor = vec4(uColor, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

function attachLightEffects(box, size) {
  const frontZ = box.max.z;
  const rearZ = box.min.z;
  const midY = box.min.y + size.y * 0.44;
  const xOff = size.x * 0.32;

  [-xOff, xOff].forEach((x) => {
    // Soft forward SpotLight throw
    const spot = new THREE.SpotLight(0xfff5e4, 0, 7.0, Math.PI / 5.2, 0.94, 2.0);
    spot.position.set(x, midY, frontZ - 0.16);
    spot.target.position.set(x * 1.12, 0.02, frontZ + 4.8);
    scene.add(spot, spot.target);
    headlightBeams.push(spot);

    // Local short-range spill light bouncing off front bumper / grille
    const spill = new THREE.PointLight(0xfff5e4, 0, 1.1, 2.0);
    spill.position.set(x, midY, frontZ + 0.14);
    scene.add(spill);
    headlightSpills.push(spill);

    // Inner HDR projector core tucked inside the headlight housing behind the clear lens
    const core = new THREE.Mesh(
      new THREE.SphereGeometry(0.042, 16, 16),
      mats.headlightCore
    );
    core.position.set(x * 0.97, midY + 0.02, frontZ - 0.28);
    core.visible = false;
    core.raycast = () => {};
    scene.add(core);
    headlightCores.push(core);

    // Subtle open-ended volumetric beam cone
    const beamLen = 3.2;
    const coneGeo = new THREE.ConeGeometry(0.56, beamLen, 24, 1, true);
    coneGeo.translate(0, -beamLen / 2, 0);
    const coneMat = createBeamConeMaterial();
    const cone = new THREE.Mesh(coneGeo, coneMat);
    cone.position.set(x * 0.97, midY + 0.02, frontZ - 0.14);
    cone.rotation.x = -Math.PI / 2 + 0.12;
    cone.visible = false;
    cone.raycast = () => {};
    scene.add(cone);
    beamCones.push(coneMat);
    beamConeMeshes.push(cone);
  });

  // Subtle pure-red short-range spill lights just along the lower taillight edges
  [-xOff * 1.06, xOff * 1.06].forEach((x) => {
    const pt = new THREE.PointLight(0xff0015, 0, 0.55, 2.0);
    pt.position.set(x, box.min.y + size.y * 0.49, rearZ - 0.04);
    scene.add(pt);
    taillightSpills.push(pt);
  });
}

// Clean external toggle helper for lights state
window.c30SetLights = (on) => {
  state.headlights = !!on;
  state.taillights = !!on;
  document.getElementById('btn-headlights')?.setAttribute('data-active', String(state.headlights));
  document.getElementById('btn-taillights')?.setAttribute('data-active', String(state.taillights));
};

// --- Load GLB ---
const loader = new GLTFLoader();
const loaderEl = document.getElementById('loader');
const loaderStatus = document.getElementById('loader-status');

loader.load(
  MODEL_URL,
  (gltf) => {
    carRoot = gltf.scene;
    carRoot.traverse((child) => {
      if (!child.isMesh) return;
      child.castShadow = true;
      child.receiveShadow = true;
      clickableMeshes.push(child);

      const original = child.material;
      const matName = Array.isArray(original) ? original[0]?.name : original?.name;
      const override = classifyMaterial(matName, child);
      if (override) {
        child.userData.originalMatName = matName || '';
        child.material = override;
      } else {
        child.userData.originalMatName = matName || 'textured';
        if (child.material && child.material.isMeshStandardMaterial) {
          if (['dash', 'door', 'stwheel'].includes((matName || '').toLowerCase())) {
            // Preserve embedded PNG texture maps — tint mildly (0x141414 multiplies them to pitch black!)
            child.material.color.setHex(0x8a8a8a);
            child.material.roughness = 0.85;
            child.material.metalness = 0.0;
            child.material.envMapIntensity = 0.22;
            child.material.side = THREE.DoubleSide;
          } else {
            child.material.envMapIntensity = 0.65;
          }
        }
      }
      if (windowMeshes.includes(child)) {
        windowBaseY.set(child.uuid, child.position.y);
      }
    });

    // Add lightweight matte-charcoal BackSide liner to exterior body & taillight meshes
    // (exact geometry clone — zero primitive blockers, zero risk of poking through paint/hatch)
    const innerLiners = [];
    carRoot.traverse((child) => {
      if (!child.isMesh) return;
      const isPaint = child.material === mats.paint;
      const isTail = child.material === mats.redGlass || child.material === mats.redReflector || child.material === mats.redEmitter;
      if (!isPaint && !isTail) return;
      const liner = new THREE.Mesh(child.geometry, isTail ? mats.tailBlocker : mats.bodyInnerBackside);
      liner.position.copy(child.position);
      liner.rotation.copy(child.rotation);
      liner.scale.copy(child.scale);
      liner.castShadow = false;
      liner.receiveShadow = false;
      liner.raycast = () => {};
      if (child.parent) innerLiners.push({ parent: child.parent, liner });
    });
    innerLiners.forEach(({ parent, liner }) => parent.add(liner));

    // Normalize Rhino Z-up export into Three.js Y-up with length along Z
    const pivot = new THREE.Group();
    pivot.add(carRoot);

    const rawBox = new THREE.Box3().setFromObject(carRoot);
    const rawSize = rawBox.getSize(new THREE.Vector3());
    // If height (smallest axis) is on Z, rotate X -90deg to stand the car upright
    if (rawSize.z < rawSize.y && rawSize.z < rawSize.x) {
      carRoot.rotation.x = Math.PI / 2;
    }

    carRoot.updateMatrixWorld(true);
    const upBox = new THREE.Box3().setFromObject(carRoot);
    const upSize = upBox.getSize(new THREE.Vector3());
    if (upSize.x > upSize.z) {
      pivot.rotation.y = Math.PI / 2;
    }

    const maxHoriz = Math.max(upSize.x, upSize.z);
    pivot.scale.setScalar(4.25 / (maxHoriz || 1));

    pivot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(pivot);
    const center = box.getCenter(new THREE.Vector3());
    pivot.position.x -= center.x;
    pivot.position.z -= center.z;
    pivot.position.y -= box.min.y;
    pivot.updateMatrixWorld(true);

    const finalBox = new THREE.Box3().setFromObject(pivot);
    const finalSize = finalBox.getSize(new THREE.Vector3());
    if (!isMobilePortrait()) {
      controls.target.set(0, finalSize.y * 0.34, 0);
    }

    scene.add(makeContactShadow(finalSize.x, finalSize.z));
    attachLightEffects(finalBox, finalSize);

    // Measure exact world-space vertical bounds of the main taillight lenses (r_glass01 / r_glass03)
    const tailBox = new THREE.Box3();
    pivot.traverse((child) => {
      if (!child.isMesh) return;
      const nm = normalizeName(child.name);
      if ((nm === 'rglass01' || nm === 'rglass03') && child.material === mats.redGlass) {
        tailBox.expandByObject(child);
      }
    });
    if (!tailBox.isEmpty()) {
      tailMaskUniforms.uTailMinY.value = tailBox.min.y;
      tailMaskUniforms.uTailMaxY.value = tailBox.max.y;
    }

    // Procedurally place brushed-steel brake rotors & calipers inside each wheel hub
    const wheelHubNames = new Set(['object03', 'object58', 'object64', 'object69']);
    const brakeGroup = new THREE.Group();
    pivot.traverse((child) => {
      if (!child.isMesh) return;
      const nm = normalizeName(child.name);
      const pnm = normalizeName(child.parent?.name);
      if (!wheelHubNames.has(nm) && !wheelHubNames.has(pnm)) return;

      const wb = new THREE.Box3().setFromObject(child);
      const wCenter = wb.getCenter(new THREE.Vector3());
      const wSize = wb.getSize(new THREE.Vector3());
      const radius = Math.max(wSize.y, wSize.z) * 0.32;
      const inwardSign = wCenter.x > 0 ? -1 : 1;

      // Inset rotor well behind the spokes for clean clearance
      const rotor = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, 0.026, 28),
        mats.brakeRotor
      );
      rotor.rotation.z = Math.PI / 2;
      rotor.position.set(wCenter.x + inwardSign * 0.095, wCenter.y, wCenter.z);
      brakeGroup.add(rotor);

      // Caliper positioned slightly outside the rotor face with clear gap to spokes & disc
      const caliper = new THREE.Mesh(
        new THREE.BoxGeometry(0.042, radius * 0.54, radius * 0.34),
        mats.brakeCaliper
      );
      const zSign = wCenter.z > 0 ? -1 : 1;
      caliper.position.set(
        wCenter.x + inwardSign * 0.088,
        wCenter.y + radius * 0.14,
        wCenter.z + zSign * radius * 0.78
      );
      brakeGroup.add(caliper);
    });
    scene.add(brakeGroup);

    scene.add(pivot);
    carRoot = pivot;
    renderer.shadowMap.needsUpdate = true; // bake static shadow map once after load
    loaderEl.classList.add('fade-out');
    setTimeout(() => loaderEl.remove(), 400);
  },
  (xhr) => {
    if (xhr.total) {
      const pct = Math.round((xhr.loaded / xhr.total) * 100);
      loaderStatus.textContent = `Loading 3D model… ${pct}%`;
    } else if (xhr.loaded) {
      const mb = (xhr.loaded / 1048576).toFixed(1);
      loaderStatus.textContent = `Loading 3D model… ${mb} MB`;
    }
  },
  (err) => {
    console.error('Failed to load GLB:', err);
    loaderStatus.textContent = `Load error: ${err?.message || MODEL_URL}`;
  }
);

// --- Camera Preset Transition (time-based cubic ease-in-out, pole-safe) ---
const CAM_TRANSITION_MS = 600;
let camTransition = null;

function cancelCamTransition() {
  if (!camTransition) return;
  camTransition = null;
  controls.enableDamping = true;
}

controls.addEventListener('start', cancelCamTransition);

// --- Restrict OrbitControls gestures to start in the top 60% of the viewport ---
const allowedPointers = new Set();
const canStartOrbitAt = (clientY) => clientY <= window.innerHeight * 0.6;

renderer.domElement.addEventListener(
  'pointerdown',
  (e) => {
    if (canStartOrbitAt(e.clientY)) {
      allowedPointers.add(e.pointerId);
      return;
    }
    if (allowedPointers.size === 0) {
      e.stopImmediatePropagation();
    }
  },
  { capture: true }
);

const releasePointer = (e) => {
  allowedPointers.delete(e.pointerId);
};
window.addEventListener('pointerup', releasePointer, { capture: true });
window.addEventListener('pointercancel', releasePointer, { capture: true });

renderer.domElement.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length === 1) {
      if (!canStartOrbitAt(e.touches[0].clientY)) {
        e.stopImmediatePropagation();
      }
      return;
    }
    // Multi-touch pinch: allow only if at least one initial touch started in top 60%
    const anyTop = Array.from(e.touches).some((t) => canStartOrbitAt(t.clientY));
    if (!anyTop && allowedPointers.size === 0) {
      e.stopImmediatePropagation();
    }
  },
  { capture: true, passive: true }
);

function goToPreset(name) {
  const p = getPreset(name);
  if (!p) return;

  // Compute exact end FOV from focalLength when provided (without mutating camera yet)
  let endFov = p.fov ?? 34;
  if (typeof p.focalLength === 'number') {
    const prevFov = camera.fov;
    camera.filmGauge = 35;
    camera.setFocalLength(p.focalLength);
    endFov = camera.fov;
    camera.fov = prevFov;
    camera.updateProjectionMatrix();
  }

  camTransition = {
    startTime: performance.now(),
    startPos: camera.position.clone(),
    startTarget: controls.target.clone(),
    startFov: camera.fov,
    endPos: new THREE.Vector3(...p.pos),
    endTarget: new THREE.Vector3(...p.target),
    endFov,
  };
  controls.enableDamping = false;

  document.querySelectorAll('.icon-chip[data-view]').forEach((c) => {
    c.classList.toggle('active', c.dataset.view === name);
  });
}

// --- Raycast Mesh Inspector ---
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
const inspectToast = document.getElementById('inspect-toast');
const inspectName = document.getElementById('inspect-name');
const inspectMat = document.getElementById('inspect-mat');

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (!state.inspectMode || !carRoot) return;
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(clickableMeshes, false);
  if (hits.length > 0) {
    const mesh = hits[0].object;
    state.selectedMesh = mesh;
    inspectName.textContent = mesh.name || '(unnamed)';
    inspectMat.textContent = `Original material: ${mesh.userData.originalMatName}`;
  }
});

// --- UI Bindings (3-Tab Scandinavian App: Overview / Status / Controls) ---
const metaTheme = document.querySelector('meta[name="theme-color"]');
const relockBadge = document.getElementById('relock-badge');
const relockTimer = document.getElementById('relock-timer');
const slideLabel = document.getElementById('slide-label');
const slideTrack = document.getElementById('slide-track');
const slideThumb = document.getElementById('slide-thumb');
const statusLockVal = document.getElementById('status-lock-val');
const statusLockSvg = document.getElementById('status-lock-svg');
const deckLockBtn = document.getElementById('btn-deck-lock');
const deckLockLabel = document.getElementById('deck-lock-label');
const deckLockSvg = document.getElementById('deck-lock-svg');
const btnHomeSafe = document.getElementById('btn-home-safe');
const btnHazards = document.getElementById('btn-hazards');
const btnLocate = document.getElementById('btn-locate');
const climateVal = document.getElementById('climate-val');
const statusCabinVal = document.getElementById('status-cabin-val');
const viewportShell = document.getElementById('viewport-shell');

let flashUntil = 0;
let locateUntil = 0;
let locateStart = 0;

function lockSvgMarkup(locked) {
  return locked
    ? '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'
    : '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.8-1.2"/>';
}

function syncLockUI() {
  const locked = state.locked;
  if (slideLabel) slideLabel.textContent = locked ? 'SLIDE TO UNLOCK' : 'SLIDE TO LOCK';
  if (statusLockVal) statusLockVal.textContent = locked ? 'Locked' : 'Unlocked';
  if (statusLockSvg) statusLockSvg.innerHTML = lockSvgMarkup(locked);
  if (deckLockBtn) deckLockBtn.dataset.active = String(locked);
  if (deckLockLabel) deckLockLabel.textContent = locked ? 'Locked' : 'Unlocked';
  if (deckLockSvg) deckLockSvg.innerHTML = lockSvgMarkup(locked);
  if (relockBadge) relockBadge.classList.toggle('hidden', locked);
}

function setLocked(locked) {
  if (state.locked === locked) return;
  state.locked = locked;
  state.relockRemaining = locked ? 0 : 120;
  flashUntil = performance.now() + 450;
  syncLockUI();
}

syncLockUI();

// 3-tab bottom navigation -> drives matching 3D camera preset
function setActiveTab(tab) {
  state.tab = tab;
  document.body.dataset.tab = tab;
  if (metaTheme) {
    metaTheme.setAttribute('content', tab === 'controls' ? '#000000' : '#ECECE8');
  }
  document.querySelectorAll('.nav-pill[data-nav]').forEach((btn) => {
    const active = btn.dataset.nav === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  if (tab !== 'overview' && state.inspectMode) {
    state.inspectMode = false;
    document.getElementById('btn-inspect')?.classList.remove('active');
    inspectToast?.classList.add('hidden');
  }
  if (tab === 'overview') goToPreset('hero');
  if (tab === 'status') goToPreset('top');
  if (tab === 'controls') goToPreset('side');
}

document.querySelectorAll('.nav-pill[data-nav]').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTab(btn.dataset.nav));
});

// Overview Top Bar: Reset & Inspect
document.getElementById('btn-reset-cam')?.addEventListener('click', () => {
  goToPreset('hero');
  scene.environmentRotation.y = 2.3;
  scene.environmentIntensity = 0.88;
});

document.getElementById('btn-inspect')?.addEventListener('click', (e) => {
  state.inspectMode = !state.inspectMode;
  e.currentTarget.classList.toggle('active', state.inspectMode);
  inspectToast?.classList.toggle('hidden', !state.inspectMode);
});

document.getElementById('btn-mark-mirror')?.addEventListener('click', () => {
  if (state.selectedMesh) state.selectedMesh.material = mats.silver;
});
document.getElementById('btn-mark-red')?.addEventListener('click', () => {
  if (state.selectedMesh) state.selectedMesh.material = mats.paint;
});

// TAB 1: Tactile draggable SLIDE TO UNLOCK / LOCK thumb
if (slideTrack && slideThumb) {
  let dragging = false;
  let startX = 0;
  let maxDrag = 0;
  let currentX = 0;

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (maxDrag > 0 && currentX / maxDrag >= 0.8) {
      setLocked(!state.locked);
    }
    slideThumb.classList.add('springing');
    slideThumb.style.transform = 'translateX(0px)';
    if (slideLabel) slideLabel.style.opacity = '1';
    currentX = 0;
  };

  slideThumb.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = e.clientX;
    maxDrag = Math.max(0, slideTrack.clientWidth - slideThumb.offsetWidth - 10);
    slideThumb.classList.remove('springing');
    slideThumb.setPointerCapture(e.pointerId);
  });

  slideThumb.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    currentX = Math.max(0, Math.min(maxDrag, e.clientX - startX));
    slideThumb.style.transform = `translateX(${currentX}px)`;
    if (slideLabel && maxDrag > 0) {
      slideLabel.style.opacity = String(Math.max(0.1, 1 - (currentX / maxDrag) * 1.1));
    }
  });

  slideThumb.addEventListener('pointerup', finishDrag);
  slideThumb.addEventListener('pointercancel', finishDrag);
}

// TAB 3: Controls Deck
btnHomeSafe?.addEventListener('click', () => {
  state.headlights = !state.headlights;
  state.taillights = state.headlights;
  btnHomeSafe.dataset.active = String(state.headlights);
});

btnHazards?.addEventListener('click', () => {
  state.hazards = !state.hazards;
  btnHazards.dataset.active = String(state.hazards);
});

// Locate: momentary 3-flash sequence on headlights + hazards/mirror signals
btnLocate?.addEventListener('click', () => {
  locateStart = performance.now();
  locateUntil = locateStart + 1800; // 3 flashes @ 600ms cycle
  btnLocate.dataset.active = 'true';
  setTimeout(() => {
    if (performance.now() >= locateUntil - 20) {
      btnLocate.dataset.active = 'false';
    }
  }, 1820);
});

// Windows 3-way segmented control: Closed | Vent | Open
document.querySelectorAll('.seg-opt[data-window]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.windowMode = btn.dataset.window;
    document.querySelectorAll('.seg-opt[data-window]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
  });
});

// Climate stepper
function syncClimateUI() {
  if (climateVal) climateVal.textContent = `${state.climateTemp}°F`;
  if (statusCabinVal) statusCabinVal.textContent = `${state.climateTemp}°F`;
}
document.getElementById('btn-temp-down')?.addEventListener('click', () => {
  state.climateTemp = Math.max(58, state.climateTemp - 1);
  syncClimateUI();
});
document.getElementById('btn-temp-up')?.addEventListener('click', () => {
  state.climateTemp = Math.min(82, state.climateTemp + 1);
  syncClimateUI();
});

// Controls Deck Lock / Unlock tile (synced with Overview slider & Status tab)
deckLockBtn?.addEventListener('click', () => setLocked(!state.locked));

// --- Countdown timer (1s) ---
setInterval(() => {
  if (!state.locked && state.relockRemaining > 0) {
    state.relockRemaining -= 1;
    const mm = String(Math.floor(state.relockRemaining / 60)).padStart(2, '0');
    const ss = String(state.relockRemaining % 60).padStart(2, '0');
    if (relockTimer) relockTimer.textContent = `${mm}:${ss}`;
    if (state.relockRemaining === 0) setLocked(true);
  }
}, 1000);

// --- Debounced Window Resize (WebGL stays locked at full viewport during tab switches!) ---
let resizeTimer = null;
function resizeRenderer() {
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const newDpr = getTargetDpr();
  renderer.setPixelRatio(newDpr);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  composer.setPixelRatio(newDpr);
  composer.setSize(w, h);
  gtaoPass.setSize(w, h);
  bloomPass.setSize(Math.floor(w * 0.5), Math.floor(h * 0.5));
  smaaPass.setSize(w * newDpr, h * newDpr);
}
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(resizeRenderer, 120);
});

// --- Animation Loop ---
let lastTime = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min((now - lastTime) / 1000, 0.05);
  lastTime = now;

  if (camTransition) {
    const rawT = Math.min(1, (now - camTransition.startTime) / CAM_TRANSITION_MS);
    const t = rawT < 0.5
      ? 4 * rawT * rawT * rawT
      : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

    camera.position.lerpVectors(camTransition.startPos, camTransition.endPos, t);
    controls.target.lerpVectors(camTransition.startTarget, camTransition.endTarget, t);
    camera.fov = THREE.MathUtils.lerp(camTransition.startFov, camTransition.endFov, t);
    camera.updateProjectionMatrix();
    camera.up.set(0, 1, 0);
    camera.lookAt(controls.target);

    if (rawT >= 1) {
      camera.position.copy(camTransition.endPos);
      controls.target.copy(camTransition.endTarget);
      camera.fov = camTransition.endFov;
      camera.updateProjectionMatrix();
      camera.up.set(0, 1, 0);
      camera.lookAt(controls.target);
      camTransition = null;
      controls.update(); // sync OrbitControls internal spherical state once
      controls.enableDamping = true;
    }
  }

  const ease = Math.min(1, dt * 8);
  const flashBoost = now < flashUntil ? 1.0 : 0.0;
  // Locate triggers a crisp 3-flash pulse across 1800ms
  const locatePulse = now < locateUntil && Math.floor((now - locateStart) / 300) % 2 === 0;
  const frontOn = (state.headlights || locatePulse) ? 1.0 : flashBoost * 0.7;
  const rearOn = (state.taillights || locatePulse) ? 1.0 : state.headlights ? 0.65 : flashBoost * 0.7;

  // Forward SpotLight throw
  headlightBeams.forEach((spot) => {
    if (spot.isSpotLight) {
      spot.intensity += ((frontOn * 6.0) - spot.intensity) * ease;
      spot.visible = spot.intensity > 0.02;
    }
  });

  // Volumetric headlight beam cones (subtle peak opacity ~0.055, fully hidden when off)
  beamCones.forEach((coneMat, idx) => {
    coneMat.uniforms.uOpacity.value += ((frontOn * 0.055) - coneMat.uniforms.uOpacity.value) * ease;
    if (beamConeMeshes[idx]) {
      beamConeMeshes[idx].visible = coneMat.uniforms.uOpacity.value > 0.002;
    }
  });

  // Inner HDR xenon/LED projector core (fully hidden & zeroed when off)
  mats.headlightCore.emissiveIntensity += ((frontOn * 5.0) - mats.headlightCore.emissiveIntensity) * ease;
  const showCores = mats.headlightCore.emissiveIntensity > 0.04;
  headlightCores.forEach((c) => { c.visible = showCores; });

  // Local short-range headlight spill onto front grille/bumper
  headlightSpills.forEach((pt) => {
    pt.intensity += ((frontOn * 0.9) - pt.intensity) * ease;
    pt.visible = pt.intensity > 0.02;
  });

  // Tight rear-facing crimson taillight band (zero-green (1.0, 0.0, 0.02), intensity 2.2)
  const tailTarget = state.taillights ? 2.2 : state.headlights ? 1.6 : flashBoost ? 1.9 : 0.0;
  tailMaskUniforms.uTailEmissiveIntensity.value += (tailTarget - tailMaskUniforms.uTailEmissiveIntensity.value) * ease;
  mats.redEmitter.emissiveIntensity = 0;

  // Subtle tight deep-red edge glint (0.15-0.35 intensity, 0.55 distance)
  taillightSpills.forEach((pt) => {
    pt.intensity += ((rearOn * 0.28) - pt.intensity) * ease;
    pt.visible = pt.intensity > 0.01;
  });

  // Hazards / lock-unlock / locate amber blinkers incl. side-mirror repeaters (HDR #ff6a00)
  const blinkOn = (state.hazards && Math.floor(now / 420) % 2 === 0) || locatePulse || now < flashUntil;
  mats.orangeEmitter.emissiveIntensity = blinkOn ? 4.0 : 0.0;

  // Windows: Closed (0) | Vent (-0.045) | Open (-0.14)
  const winOffset = state.windowMode === 'open' ? -0.14 : state.windowMode === 'vent' ? -0.045 : 0;
  windowMeshes.forEach((mesh) => {
    const base = windowBaseY.get(mesh.uuid) ?? 0;
    const goal = base + winOffset;
    mesh.position.y += (goal - mesh.position.y) * Math.min(1, dt * 5);
  });

  if (!camTransition) {
    controls.update();
  }
  composer.render();
}
requestAnimationFrame(animate);
