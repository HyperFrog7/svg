import{r as S,j as Le}from"./utilities-nBtiVdQ9.js";const V="drift.os.windows.v1",Ve="drift:reset-windows";function Ke(t){if(t!==null)try{t.removeItem(V)}catch{}}const Pe="window:browser",ye=40;function je(t,n){return n?Pe:t}function R(t){return typeof t=="number"&&Number.isFinite(t)}function Se(t){return typeof t=="object"&&t!==null&&!Array.isArray(t)}function Me(t){if(!Se(t))return null;const{x:n,y:o,w:a,h:l,maximized:i,minimized:r,z:e}=t;return!R(n)||!R(o)||!R(a)||!R(l)||a<=0||l<=0?null:{x:n,y:o,w:a,h:l,maximized:i===!0,minimized:r===!0,z:R(e)?e:0}}function qe(t){if(t===null)return{};let n=null;try{n=t.getItem(V)}catch{return{}}if(n===null||n==="")return{};let o=null;try{o=JSON.parse(n)}catch{return{}}if(!Se(o))return{};const a={};for(const[l,i]of Object.entries(o)){const r=Me(i);r!==null&&(a[l]=r)}return a}function $e(t,n){if(t===null)return;const o=Object.keys(n),a=o.length>ye?o.slice(o.length-ye):o,l={};for(const i of a){const r=n[i];r!==void 0&&(l[i]=r)}try{t.setItem(V,JSON.stringify(l))}catch{}}function Qe(t,n,o,a){if(o.width<2||o.height<2)return t;const l=Math.min(Math.max(t.w,a.minWidth),o.width),i=Math.min(Math.max(t.h,a.minHeight),o.height),r=o.left+Math.max(0,o.width-l),e=o.top+Math.max(0,o.height-i);return{x:Math.min(Math.max(t.x,o.left),r),y:Math.min(Math.max(t.y,o.top),e),w:l,h:i,maximized:t.maximized,minimized:t.minimized,z:n.z}}function Je(t,n){return t[n]?.z??0}let A=null,G=!1;const X=new Set;function H(){for(const t of X)t()}function _e(t){return X.add(t),()=>{X.delete(t)}}function Ne(){return typeof window>"u"?!1:window.navigator.standalone===!0||window.matchMedia("(display-mode: standalone)").matches}typeof window<"u"&&(G=Ne(),window.addEventListener("beforeinstallprompt",t=>{t.preventDefault(),A=t,H()}),window.addEventListener("appinstalled",()=>{A=null,G=!0,H()}));function Ze(){const t=S.useSyncExternalStore(_e,()=>A!==null,()=>!1),n=S.useSyncExternalStore(_e,()=>G,()=>!1),o=S.useCallback(()=>{const a=A;a!==null&&(A=null,H(),a.prompt().catch(()=>{}))},[]);return{canInstall:t,installed:n,install:o}}const Te=6,Oe=1280,Ie=.34,Be=.5,ze=/swiftshader|llvmpipe|softpipe|software|basic render/i;let x=null;const z="drift:aurora-release",We=`
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`,Y=`
precision highp float;

uniform vec2 u_res;
uniform float u_time;
uniform vec3 u_body;
uniform vec3 u_crest;
/** 1 on a two-tone theme, 0 otherwise; keeps the single-accent path exact. */
uniform float u_dual;
uniform sampler2D u_rockCache;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Three octaves carry all the detail a soft band can show; a fourth was
// invisible and cost a quarter of the fragment budget.
float fbm(vec2 p) {
  float value = 0.0;
  float amp = 0.55;
#ifdef SOFT_PASS
  // The finest octave is gone under a 22px blur; skip it where it cannot show.
  for (int i = 0; i < 2; i++) {
#else
  for (int i = 0; i < 3; i++) {
#endif
    value += amp * vnoise(p);
    p = p * 2.03 + vec2(9.2, 4.7);
    amp *= 0.5;
  }
  return value;
}

float shoreWaterline(vec2 uv) {
  return 0.170
    + 0.004 * (vnoise(vec2(uv.x * 3.0, 11.0)) - 0.5)
    + 0.003 * sin(uv.x * 6.0 + 1.2);
}

// The mountain's lit rock and its haze blend are static for a given size and
// accent. The wallpaper caches this function into a texture; the fallback
// path still calls it per pixel if the framebuffer is unavailable.
vec3 rockColor(vec2 uv, vec3 violet, float waterline) {
  vec2 tScale = vec2(6.0, 9.0);
  float terrain = fbm(vec2(uv.x * tScale.x, uv.y * tScale.y));
  float terrainX = fbm(vec2((uv.x + 0.004) * tScale.x, uv.y * tScale.y));
  float terrainY = fbm(vec2(uv.x * tScale.x, (uv.y + 0.004) * tScale.y));
  vec2 slope = vec2(terrainX - terrain, terrainY - terrain) * 250.0;

  float lit = clamp(0.50 - slope.x * 0.055 - slope.y * 0.035, 0.0, 1.0);
  float altitude = smoothstep(waterline, 0.40, uv.y);
  float strata = smoothstep(0.35, 0.65, vnoise(vec2(uv.x * 9.0, uv.y * 36.0)));

  vec3 rock = mix(vec3(0.010, 0.012, 0.022), vec3(0.085, 0.095, 0.145), lit);
  rock = mix(rock, violet * 0.22, 0.40);
  rock = mix(rock, vec3(0.050, 0.056, 0.095), strata * 0.18);
  rock *= mix(0.55, 1.0, altitude);

  vec3 haze = mix(vec3(0.035, 0.060, 0.120), violet * 0.32, 0.55);
  return mix(rock, haze * 0.8, (1.0 - smoothstep(waterline, waterline + 0.09, uv.y)) * 0.32);
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res;

  float aspect = u_res.x / max(u_res.y, 1.0);
  vec2 p = vec2((uv.x - 0.5) * aspect * 1.7, uv.y);
  float t = u_time * 0.12;
  float flow = u_time * 0.15;

  // Advect the noise along the current so detail drifts through the frame
  // instead of breathing in place.
  vec2 drift = vec2(-flow * 1.6, sin(u_time * 0.11) * 0.05);
  // One warp pass is enough now that the swell train carries the silhouette;
  // the second pass cost more than it showed.
  vec2 q = vec2(
    fbm(p * 1.15 + drift + vec2(t * 0.9, -t * 0.7)),
    fbm(p * 1.15 + drift + vec2(3.7, 1.9) - vec2(t * 0.6, t * 0.9))
  );
  float field = fbm(p * 1.3 + q * 1.9 + drift * 0.5);

  // The centreline is a travelling swell train, not fog: four harmonics at
  // different speeds reinforce into packets that roll across the frame.
  float swell = 0.075 * sin(p.x * 1.9 - flow * 6.4)
              + 0.045 * sin(p.x * 3.3 + flow * 4.6 + 1.3)
              + 0.028 * sin(p.x * 5.7 - flow * 8.8 + 2.6)
              + 0.016 * sin(p.x * 9.1 + flow * 6.4 + 0.4);
  float wander = 0.06 * sin(u_time * 0.15) + 0.035 * sin(u_time * 0.06 + 2.1);
  float ridge = swell + (field - 0.5) * 0.20;

  // Sit slightly above centre: 0.40 left the top third empty, and 0.55 keeps
  // the ribbon clear of the bottom chrome while filling the upper frame.
  float yc = 0.55 + wander + ridge;
  float d = uv.y - yc;

  // The same train pinches and swells the band, so the ribbon feels pulled by
  // the current rather than drawn with a fixed brush.
  float swellNorm = swell / 0.164;
  float wide = 0.13 + 0.055 * swellNorm + 0.05 * field;
  float body = exp(-(d * d) / (wide * wide));
  float crestD = d + 0.02 - swell * 0.35;
  float crest = exp(-(crestD * crestD) / (wide * wide * 0.14));
  float underD = d + wide * 1.9;
  float under = exp(-(underD * underD) / (wide * wide * 2.89)) * 0.4;

  // A dimmer companion glow drifts against the main band for depth.
  float echoD = d + 0.24 * sin(u_time * 0.10 + 1.4);
  float echo = exp(-(echoD * echoD) / (wide * wide * 3.2));

  // Foam rides the peaks of the swell rather than the band's average height.
  float foamD = d - wide * 1.15 + swell * 0.22;
  float foam = exp(-(foamD * foamD) / (wide * wide * 0.10)) * 0.10;

  // Drift's mark is two waves. A thin companion ribbon trails the main crest,
  // so the still reads as a signature rather than a generic aurora sheet.
  float twinD = d + 0.105 - swell * 0.55 + 0.012 * sin(p.x * 2.3 + 0.8);
  float twinWide = wide * 0.55;
  float twin = exp(-(twinD * twinD) / (twinWide * twinWide));

  // Two ribbon hues with a fixed separation: the body and crest follow the
  // accent's hue, so changing the accent recolors the aurora without
  // collapsing it into a single colour. The landscape below keeps those base
  // hues; on a two-tone theme only the sky divides into stripes.
  vec3 violet = u_body;
  vec3 cyan = u_crest;
  // A two-tone theme paints the sky in alternating stripes of its two accents,
  // green then red then green, following the ribbon's slope so they read as a
  // candy stripe rather than as columns of light. The 2% edge is there to stop
  // the boundary aliasing; the hues themselves never blend into each other.
  float swirl = uv.x
    + 0.14 * sin(uv.y * 4.2 + u_time * 0.06)
    + 0.07 * sin(uv.x * 3.1 - u_time * 0.04);
  float stripe = smoothstep(0.49, 0.51, fract(swirl * 3.0)) * u_dual;
  // Each stripe is a deep field that only reaches its accent where the ribbon is
  // dense, so the sky reads as dark green and dark red with bright streaks
  // instead of two flat washes of colour.
  float density = max(body, crest);
  float lift = mix(1.0, mix(0.30, 1.0, smoothstep(0.10, 0.85, density)), u_dual);
  vec3 stripeBody = mix(u_body, u_crest, stripe) * lift;
  vec3 stripeCrest = mix(u_crest, u_body, stripe) * lift;
  vec3 base = vec3(0.012, 0.010, 0.035);

  float veins = 0.55 + 0.7 * smoothstep(0.15, 0.85, field);
  vec3 color = base;
  color += stripeBody * body * veins * 0.9;
  color += stripeBody * under * 0.5;
  color += stripeCrest * crest * 0.7;
  color += stripeCrest * body * 0.08;
  color += stripeBody * echo * 0.16;
  color += stripeCrest * foam;
  color += stripeCrest * twin * 0.26;
  color += stripeBody * twin * 0.07;

#ifdef SHORE_SCENE
  // The whole shore lives below this line (the summit reaches ~0.45).
  // Skipping the upper half keeps 50% of the pixels out of the landscape's
  // noise work, and the contribution there is exactly zero.
  if (uv.y < 0.48) {
  // Home's landscape: a short rocky peak on the left, a low far shore, and a
  // lake across the bottom that mirrors the peak and the aurora.
  float waterline = shoreWaterline(uv);

  // A real summit: the massif rises from the waterline, peaks toward the left
  // and falls away to the right, with noise breaking the crest and flanks.
  float shoulder = clamp(1.0 - uv.x / 0.82, 0.0, 1.0);
  float mainRidge = waterline
    + 0.225 * pow(shoulder, 1.4)
    + 0.095 * exp(-pow((uv.x - 0.17) / 0.12, 2.0));
  mainRidge += 0.030 * (fbm(vec2(uv.x * 2.8, 4.1)) - 0.5) * shoulder;
  mainRidge += 0.012 * (vnoise(vec2(uv.x * 17.0, 7.3)) - 0.5) * shoulder;

  // The far shore is a thin, hazy bank that carries the lake to the right.
  float farShore = 0.195
    + 0.010 * (vnoise(vec2(uv.x * 5.0, 2.0)) - 0.5)
    + 0.005 * sin(uv.x * 19.0 + 0.4);
  farShore = max(farShore, waterline + 0.012);

  float coast = max(mainRidge, farShore);
  float inLand = smoothstep(waterline - 0.002, waterline + 0.002, uv.y);

  // Air over the water, then a broken bank of low cloud.
  vec3 haze = mix(vec3(0.035, 0.060, 0.120), violet * 0.32, 0.55);
  float hazeD = (uv.y - waterline - 0.045) / 0.05;
  color = mix(color, haze, exp(-hazeD * hazeD) * 0.30);

  // Above this strip the cloud mask is below one 8-bit step, so the fBm is
  // pure cost; the haze itself is cheap and stays for the mountain base.
  if (uv.y < waterline + 0.20) {
    float cloudField = fbm(vec2(uv.x * 3.0 + u_time * 0.004, 5.0));
    float cloudD = (uv.y - waterline - 0.095) / 0.04;
    float cloudBand = smoothstep(0.50, 0.72, cloudField) * exp(-cloudD * cloudD);
    color = mix(color, vec3(0.020, 0.026, 0.048), cloudBand * 0.45);
  }

  vec3 farRock = mix(vec3(0.022, 0.030, 0.058), violet * 0.20, 0.50);

  // Far shore first, then the mountain in front of it.
  float farLand = (1.0 - smoothstep(farShore - 0.003, farShore + 0.003, uv.y)) * inLand;
  color = mix(color, farRock, farLand * 0.85);

  // Only pixels below the coast need the expensive rock/water shading. The
  // haze, cloud bank and far shore above it stay as they are.
  if (uv.y < coast + 0.02) {
  // The mountain's lit rock is cached at the current canvas size; the
  // fallback keeps the original per-pixel shading when the cache is absent.
#ifdef ROCK_CACHE
  vec3 rock = texture2D(u_rockCache, uv).rgb;
#else
  vec3 rock = rockColor(uv, violet, waterline);
#endif

  float nearLand = (1.0 - smoothstep(coast - 0.003, coast + 0.003, uv.y)) * inLand;
  color = mix(color, rock, nearLand * 0.97);

  // The lake: vertical aurora streaks and the peak mirrored with vertical
  // compression so the whole summit fits. Land pixels skip all of it; the wet
  // mask is already zero above the line.
  if (uv.y < waterline + 0.01) {
  float wet = 1.0 - smoothstep(waterline - 0.003, waterline + 0.003, uv.y);
  float depth = max(waterline - uv.y, 0.0);
  vec3 water = mix(vec3(0.004, 0.006, 0.014), violet * 0.18, 0.55);

  float streak = vnoise(vec2(uv.x * 24.0, 2.0));
  water += mix(violet, cyan, 0.35) * exp(-depth * 4.2) * (0.12 + 0.20 * streak);
  water *= mix(0.60, 1.0, exp(-depth * 2.5));

  float reflectedTop = waterline - (coast - waterline) * 0.45;
  float wobble = 0.003 * sin(uv.x * 34.0 + u_time * 0.25);
  float reflection = smoothstep(reflectedTop + wobble - 0.007, reflectedTop + wobble + 0.007, uv.y) * wet;
  water = mix(water, rock * 0.50, reflection * 0.60);

  // Two ripple trains: fine near the horizon, wider toward the viewer.
  float ripple = (sin(uv.y * 380.0 + p.x * 7.0 + u_time * 0.16) * 0.5 + 0.5)
               * (sin(uv.y * 95.0 + p.x * 3.0 - u_time * 0.07) * 0.5 + 0.5);
  ripple *= smoothstep(0.0, 0.012, depth) * (0.4 + 0.6 * exp(-depth * 4.0));
  water += mix(violet, cyan, 0.40) * ripple * 0.020;

  // The two-wave mark, set quietly into the lake. It is static, so the composed
  // wallpaper frame carries the brand even though nothing is moving.
  float markSpan =
    smoothstep(0.34, 0.41, uv.x) * (1.0 - smoothstep(0.59, 0.66, uv.x));
  float markPhase = clamp((uv.x - 0.34) / 0.32, 0.0, 1.0);
  float markRise = 0.0055 * sin(markPhase * 6.28318);
  float markA = (uv.y - (waterline - 0.042 + markRise)) / 0.0032;
  float markB = (uv.y - (waterline - 0.086 + markRise)) / 0.0032;
  water += mix(cyan, vec3(0.82, 0.90, 1.0), 0.4)
    * (exp(-markA * markA) + exp(-markB * markB)) * markSpan * 0.05;

  color = mix(color, water, wet * 0.98);
  }
  }
  }
#endif

  float edge = smoothstep(0.0, 0.14, uv.x) * smoothstep(1.0, 0.86, uv.x);
  color *= mix(0.6, 1.0, edge);
  color = clamp(color, 0.0, 1.0);

  // A whisper of grain keeps eight-bit gradients from banding; the blurred
  // wash never shows it, so skip the per-pixel hash there.
#ifndef SOFT_PASS
  float grain = hash21(gl_FragCoord.xy + fract(u_time) * 31.0) - 0.5;
  color += grain * 0.008;
#endif

  gl_FragColor = vec4(color, 1.0);
}
`,Ge=`${Y.slice(0,Y.indexOf("void main()"))}
void main() {
  vec2 uv = gl_FragCoord.xy / u_res;
  float waterline = shoreWaterline(uv);
  gl_FragColor = vec4(rockColor(uv, u_body, waterline), 1.0);
}
`;function k(t,n){const o=getComputedStyle(t).getPropertyValue(n).trim(),a=/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(o);if(a!==null){const i=a[1]??"",r=i.length===3?i.split("").map(e=>e+e).join(""):i;if(r.length===6)return[Number.parseInt(r.slice(0,2),16)/255,Number.parseInt(r.slice(2,4),16)/255,Number.parseInt(r.slice(4,6),16)/255]}const l=/rgba?\(([^)]+)\)/i.exec(o);if(l!==null){const i=(l[1]??"").split(/[,\s/]+/).map(Number);if(i.length>=3&&i.slice(0,3).every(r=>Number.isFinite(r)))return[(i[0]??0)/255,(i[1]??0)/255,(i[2]??0)/255]}return null}function v(t,n){const o=getComputedStyle(t).getPropertyValue(n).trim();if(o==="")return null;const a=Number(o);return Number.isFinite(a)?Math.max(0,Math.min(1,a)):null}function Xe(t){return k(t,"--accent")??[.67,.78,1]}function He(t){const n=Math.max(t[0],t[1],t[2]),o=Math.min(t[0],t[1],t[2]),a=n-o;if(a<.06)return{body:[.36,.24,.95],crest:[.3,.8,1]};const[l,i,r]=t;let e;return n===l?e=(i-r)/a%6:n===i?e=(r-l)/a+2:e=(l-i)/a+4,e=(e*60+360)%360,{body:ke(e+30.5,.877,.595),crest:ke(e-22.5,1,.65)}}function Re(t){const n=Xe(t),o=k(t,"--aurora-body"),a=k(t,"--aurora-crest"),l=k(t,"--aurora-crown"),i=k(t,"--aurora-skirt");if(o!==null&&a!==null)return{body:o,crest:a,crown:l??o,skirt:i??a};const r=He(n);return{...r,crown:r.body,skirt:r.crest}}function ke(t,n,o){const a=(t%360+360)%360/60,l=(1-Math.abs(2*o-1))*n,i=l*(1-Math.abs(a%2-1));let r;a<1?r=[l,i,0]:a<2?r=[i,l,0]:a<3?r=[0,l,i]:a<4?r=[0,i,l]:a<5?r=[i,0,l]:r=[l,0,i];const e=o-l/2;return[r[0]+e,r[1]+e,r[2]+e]}function W(t,n,o){const a=t.createShader(n);return a===null?null:(t.shaderSource(a,o),t.compileShader(a),t.getShaderParameter(a,t.COMPILE_STATUS)!==!0?(t.deleteShader(a),null):a)}function et({active:t,staticMode:n,soft:o=!1,shore:a=!1,onFrame:l}){const i=S.useRef(null);return S.useEffect(()=>{const r=i.current;if(r===null)return;if(!t)return r.dataset.aurora="off",()=>{delete r.dataset.aurora};const e=r.getContext("webgl",{alpha:!1,antialias:!1,depth:!1,stencil:!1,powerPreference:"low-power"});if(e===null)return;const K=e.getExtension("WEBGL_debug_renderer_info"),Ae=K===null?"":String(e.getParameter(K.UNMASKED_RENDERER_WEBGL)),j=ze.test(Ae),q=(j?Ie:1)*(o?Be:1),w=[],E=W(e,e.VERTEX_SHADER,We);E!==null&&w.push(E);let b=null,d=null,h=null,F=-1,U=null,C=null,$=0,Q=0,p=!1;if(a&&E!==null){const s=W(e,e.FRAGMENT_SHADER,Ge);if(s!==null){w.push(s);const u=e.createProgram();u!==null&&(e.attachShader(u,E),e.attachShader(u,s),e.linkProgram(u),e.getProgramParameter(u,e.LINK_STATUS)===!0?(b=u,F=e.getAttribLocation(u,"a_position"),U=e.getUniformLocation(u,"u_res"),C=e.getUniformLocation(u,"u_body"),d=e.createTexture(),h=e.createFramebuffer(),d!==null&&h!==null&&(e.bindTexture(e.TEXTURE_2D,d),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_S,e.CLAMP_TO_EDGE),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE),e.texImage2D(e.TEXTURE_2D,0,e.RGBA,1,1,0,e.RGBA,e.UNSIGNED_BYTE,null),e.bindFramebuffer(e.FRAMEBUFFER,h),e.framebufferTexture2D(e.FRAMEBUFFER,e.COLOR_ATTACHMENT0,e.TEXTURE_2D,d,0),p=e.checkFramebufferStatus(e.FRAMEBUFFER)===e.FRAMEBUFFER_COMPLETE,e.bindFramebuffer(e.FRAMEBUFFER,null)),p||(d!==null&&(e.deleteTexture(d),d=null),h!==null&&(e.deleteFramebuffer(h),h=null),e.deleteProgram(u),b=null)):e.deleteProgram(u))}}const _=()=>{d!==null&&e.deleteTexture(d),h!==null&&e.deleteFramebuffer(h),b!==null&&e.deleteProgram(b),d=null,h=null,b=null,p=!1},Fe=`${o?`#define SOFT_PASS
`:""}${a?`#define SHORE_SCENE
`:""}${p?`#define ROCK_CACHE
`:""}`,D=W(e,e.FRAGMENT_SHADER,Fe+Y);if(D!==null&&w.push(D),E===null||D===null){_(),w.forEach(s=>e.deleteShader(s));return}const c=e.createProgram();if(c===null){_(),w.forEach(s=>e.deleteShader(s));return}if(e.attachShader(c,E),e.attachShader(c,D),e.linkProgram(c),e.getProgramParameter(c,e.LINK_STATUS)!==!0){e.deleteProgram(c),_(),w.forEach(s=>e.deleteShader(s));return}e.useProgram(c);const T=e.createBuffer();if(T===null){e.deleteProgram(c),_(),w.forEach(s=>e.deleteShader(s));return}e.bindBuffer(e.ARRAY_BUFFER,T),e.bufferData(e.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),e.STATIC_DRAW);const g=e.getAttribLocation(c,"a_position");g>=0&&(e.enableVertexAttribArray(g),e.vertexAttribPointer(g,2,e.FLOAT,!1,0,0));const J=e.getUniformLocation(c,"u_res"),Z=e.getUniformLocation(c,"u_time"),ee=e.getUniformLocation(c,"u_body"),te=e.getUniformLocation(c,"u_crest"),re=e.getUniformLocation(c,"u_crown"),ae=e.getUniformLocation(c,"u_crown_gain"),oe=e.getUniformLocation(c,"u_skirt"),ne=e.getUniformLocation(c,"u_skirt_gain"),ie=e.getUniformLocation(c,"u_crest_isolation"),le=e.getUniformLocation(c,"u_crest_gain"),se=e.getUniformLocation(c,"u_rockCache");se!==null&&e.uniform1i(se,0);let f=Re(r),ce=v(r,"--aurora-crest-isolation")??0,ue=v(r,"--aurora-crest-gain")??1,fe=v(r,"--aurora-crown-gain")??0,de=v(r,"--aurora-skirt-gain")??0;const L=window.matchMedia("(prefers-reduced-motion: reduce)"),De=performance.now();let m=0;const P=()=>{if(!p||b===null||d===null||h===null)return;const s=r.width,u=r.height;e.activeTexture(e.TEXTURE0),(s!==$||u!==Q)&&(e.bindTexture(e.TEXTURE_2D,d),e.texImage2D(e.TEXTURE_2D,0,e.RGBA,s,u,0,e.RGBA,e.UNSIGNED_BYTE,null),$=s,Q=u),e.bindTexture(e.TEXTURE_2D,null),e.bindFramebuffer(e.FRAMEBUFFER,h),e.viewport(0,0,s,u),e.useProgram(b),U!==null&&e.uniform2f(U,s,u),C!==null&&e.uniform3f(C,f.body[0],f.body[1],f.body[2]),F>=0&&(e.bindBuffer(e.ARRAY_BUFFER,T),e.enableVertexAttribArray(F),e.vertexAttribPointer(F,2,e.FLOAT,!1,0,0)),e.drawArrays(e.TRIANGLE_STRIP,0,4),e.bindFramebuffer(e.FRAMEBUFFER,null),e.viewport(0,0,s,u),e.useProgram(c),g>=0&&(e.bindBuffer(e.ARRAY_BUFFER,T),e.enableVertexAttribArray(g),e.vertexAttribPointer(g,2,e.FLOAT,!1,0,0)),e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,d)},he=()=>{const s=r.clientWidth,u=r.clientHeight,ge=Math.min(1,Oe/Math.max(s,1))*q,I=Math.max(1,Math.round(s*ge)),B=Math.max(1,Math.round(u*ge));return I===r.width&&B===r.height?!1:(r.width=I,r.height=B,e.viewport(0,0,I,B),!0)},M=s=>{p&&d!==null&&(e.activeTexture(e.TEXTURE0),e.bindTexture(e.TEXTURE_2D,d)),J!==null&&e.uniform2f(J,r.width,r.height),Z!==null&&e.uniform1f(Z,s),ee!==null&&e.uniform3f(ee,f.body[0],f.body[1],f.body[2]),te!==null&&e.uniform3f(te,f.crest[0],f.crest[1],f.crest[2]),re!==null&&e.uniform3f(re,f.crown[0],f.crown[1],f.crown[2]),ae!==null&&e.uniform1f(ae,fe),oe!==null&&e.uniform3f(oe,f.skirt[0],f.skirt[1],f.skirt[2]),ne!==null&&e.uniform1f(ne,de),ie!==null&&e.uniform1f(ie,ce),le!==null&&e.uniform1f(le,ue),e.drawArrays(e.TRIANGLE_STRIP,0,4),l?.()},N=()=>n,Ue=()=>L.matches?.55:1,me=()=>t&&document.visibilityState!=="hidden",Ce=1e3/30;let pe=Number.NEGATIVE_INFINITY;const we=s=>{m=0,me()&&(s-pe>=Ce-1&&(pe=s,M((s-De)/1e3*Ue())),N()||(m=window.requestAnimationFrame(we)))},O={pause:()=>{m!==0&&window.cancelAnimationFrame(m),m=0}},y=()=>{if(m!==0&&window.cancelAnimationFrame(m),m=0,!!me()){if(x!==null&&x!==O&&x.pause(),x=O,N()){M(Te);return}m=window.requestAnimationFrame(we)}},ve=()=>{he()&&p&&P(),y()},be=()=>{y()},xe=()=>{f=Re(r),ce=v(r,"--aurora-crest-isolation")??0,ue=v(r,"--aurora-crest-gain")??1,fe=v(r,"--aurora-crown-gain")??0,de=v(r,"--aurora-skirt-gain")??0,p&&P(),N()&&M(Te)},Ee=()=>{x===null&&y()};return he(),p&&P(),r.dataset.aurora="on",r.dataset.auroraStatic=n?"on":"off",r.dataset.auroraRockCache=p?"on":"off",r.dataset.auroraQuality=q.toFixed(2),j&&(document.documentElement.dataset.auroraSoft="true"),y(),window.addEventListener("resize",ve),document.addEventListener("visibilitychange",be),window.addEventListener("drift:appearance",xe),window.addEventListener(z,Ee),L.addEventListener("change",y),()=>{m!==0&&window.cancelAnimationFrame(m),window.removeEventListener("resize",ve),document.removeEventListener("visibilitychange",be),window.removeEventListener("drift:appearance",xe),window.removeEventListener(z,Ee),L.removeEventListener("change",y),e.deleteBuffer(T),e.deleteProgram(c),_(),w.forEach(u=>e.deleteShader(u));const s=x===O;s&&(x=null),delete r.dataset.aurora,delete r.dataset.auroraStatic,delete r.dataset.auroraRockCache,delete document.documentElement.dataset.auroraSoft,s&&window.dispatchEvent(new Event(z))}},[t,n,o,a,l]),Le.jsx("canvas",{ref:i,className:"aurora-canvas","aria-hidden":!0})}export{et as A,Ve as O,Ke as c,Qe as f,je as o,qe as r,Je as s,Ze as u,$e as w};
